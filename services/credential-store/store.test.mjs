import assert from 'node:assert/strict';
import { createDecipheriv, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { chmod, mkdtemp, readFile, readdir, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PrivateStore } from './store.mjs';
import { handler } from './http.mjs';
import { SealedIntake } from './intake.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'private-store-'));
  await chmod(root, 0o700);
  const keyFile = join(root, 'test-key');
  const key = randomBytes(32);
  await writeFile(keyFile, key, { mode: 0o600 });
  let store = await PrivateStore.open(root, 'scope-a', keyFile);
  t.after(async () => {
    await store.close();
    key.fill(0);
    await rm(root, { recursive: true, force: true });
  });
  return {
    root,
    keyFile,
    key,
    get store() {
      return store;
    },
    async restart() {
      await store.close();
      store = await PrivateStore.open(root, 'scope-a', keyFile);
    },
  };
}

test('explicit initialization, authenticated encryption, metadata-only results and revocation persist', async (t) => {
  const f = await fixture(t);
  const secret = Buffer.from('TEST-ONLY-value-with-unicode-\u4e2d\u6587');
  assert.deepEqual(await f.store.status(), { initialized: false, count: 0 });
  await assert.rejects(f.store.importSecret(secret));
  await f.store.initialize();
  await assert.rejects(f.store.initialize());
  const ref = await f.store.importSecret(secret);
  assert.deepEqual(await f.store.metadata(ref.id), ref);
  const before = await readFile(join(f.root, 'records.bin'));
  assert.equal(before.includes(secret), false);
  assert.equal(before.includes(Buffer.from(ref.id)), false);
  // Independently decode in the test only, to verify the implemented AEAD wire format and value.
  const decode = createDecipheriv('aes-256-gcm', f.key, before.subarray(8, 20));
  decode.setAAD(Buffer.from('lxbot-credential-store-v1\0scope-a'));
  decode.setAuthTag(before.subarray(20, 36));
  const data = JSON.parse(
    Buffer.concat([decode.update(before.subarray(36)), decode.final()]).toString(),
  );
  assert.equal(data.records[0].value, secret.toString('base64'));
  await f.restart();
  assert.deepEqual(await f.store.metadata(ref.id), ref);
  const next = await f.store.importSecret(Buffer.from('TEST-ONLY-replacement'), {
    id: ref.id,
    version: ref.version,
  });
  assert.equal(next.version, 2);
  assert.notDeepEqual(
    (await readFile(join(f.root, 'records.bin'))).subarray(8, 20),
    before.subarray(8, 20),
  );
  await assert.rejects(f.store.importSecret(secret, { id: ref.id, version: 1 }));
  await assert.rejects(f.store.revoke(ref.id, 1));
  const revoked = await f.store.revoke(ref.id, 2);
  assert.equal(revoked.status, 'revoked');
  await f.restart();
  assert.deepEqual(await f.store.metadata(ref.id), revoked);
  await assert.rejects(f.store.importSecret(secret, { id: ref.id, version: 3 }));
  assert.deepEqual((await readdir(f.root)).sort(), ['records.bin', 'test-key']);
});

test('wrong or missing key, swapped scope and corrupted data fail closed without overwriting ciphertext', async (t) => {
  const f = await fixture(t);
  await f.store.initialize();
  await f.store.importSecret(Buffer.from('TEST-ONLY-protected'));
  await f.store.close();
  const path = join(f.root, 'records.bin');
  const original = await readFile(path);
  const invalid = [Buffer.alloc(0), Buffer.from('invalid'), Buffer.from(original)];
  invalid[2][invalid[2].length - 1] ^= 1;
  for (const bytes of invalid) {
    await writeFile(path, bytes);
    await assert.rejects(
      PrivateStore.open(f.root, 'scope-a', f.keyFile),
      /^Error: Private store is unavailable or invalid$/,
    );
    assert.deepEqual(await readFile(path), bytes);
  }
  await writeFile(path, original);
  await assert.rejects(PrivateStore.open(f.root, 'scope-b', f.keyFile));
  await writeFile(f.keyFile, randomBytes(32));
  await assert.rejects(PrivateStore.open(f.root, 'scope-a', f.keyFile));
  await assert.rejects(PrivateStore.open(f.root, 'scope-a', join(f.root, 'missing')));
  assert.deepEqual(await readFile(path), original);
  if (process.platform !== 'win32') {
    await symlink(path, join(f.root, 'link'));
    await assert.rejects(PrivateStore.open(f.root, 'scope-a', join(f.root, 'link')));
  }
});

test('concurrent mutations serialize and invalid inputs do not change the persisted state', async (t) => {
  const f = await fixture(t);
  await f.store.initialize();
  const refs = await Promise.all(
    Array.from({ length: 8 }, (_, i) => f.store.importSecret(Buffer.from(`TEST-${i}`))),
  );
  assert.equal(new Set(refs.map((ref) => ref.id)).size, 8);
  const before = await readFile(join(f.root, 'records.bin'));
  for (const value of [Buffer.alloc(0), Buffer.alloc(16385), 'not-a-buffer'])
    await assert.rejects(f.store.importSecret(value));
  await assert.rejects(f.store.metadata('../../test-key'));
  assert.deepEqual(await readFile(join(f.root, 'records.bin')), before);
  await f.restart();
  assert.equal((await f.store.status()).count, 8);
  await f.store.close();
  await assert.rejects(f.store.status());
  await assert.rejects(f.store.importSecret(Buffer.from('TEST-after-close')));
});

test('HTTP never offers plaintext intake, export, arbitrary file access or protocol error echo', async (t) => {
  const f = await fixture(t);
  await f.store.initialize();
  const ref = await f.store.importSecret(Buffer.from('TEST-ONLY-not-for-http'));
  const server = createServer(handler(f.store));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const path of [
    '/import',
    '/initialize',
    '/read',
    '/export',
    '/metadata?debug=1',
    '/../../test-key',
  ]) {
    const result = await fetch(base + path, { method: 'POST', body: 'TEST-ONLY-not-for-http' });
    assert.equal(result.status, 404);
    assert.equal((await result.text()).includes('TEST-ONLY'), false);
  }
  const call = (path, data) => fetch(base + path, { method: 'POST', body: JSON.stringify(data) });
  const metadata = await call('/metadata', { id: ref.id });
  assert.deepEqual(await metadata.json(), ref);
  assert.equal(metadata.headers.get('cache-control'), 'no-store');
  for (const data of [{ id: ref.id, secret: 'TEST-ONLY' }, { id: 'TEST-ONLY' }, null]) {
    const response = await call('/metadata', data);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'operation_rejected' });
  }
  assert.equal((await call('/metadata', { id: 'x'.repeat(300) })).status, 413);
  assert.equal(
    (await (await call('/revoke', { id: ref.id, version: 1 })).json()).status,
    'revoked',
  );
});

async function seal(scope, publicKey, value) {
  const aad = new TextEncoder().encode(
    JSON.stringify([
      'lxbot-sealed-input-v1',
      scope.id,
      scope.admission,
      scope.conversation,
      scope.service,
      scope.revision,
      scope.expiresAt,
      ...(scope.replace
        ? [
            'replace',
            scope.replace.consumer,
            scope.replace.consumerAdmission,
            scope.replace.consumerRevision,
            scope.replace.id,
            scope.replace.version,
          ]
        : []),
    ]),
  );
  const recipient = await crypto.subtle.importKey(
    'spki',
    Buffer.from(publicKey, 'base64'),
    { name: 'RSA-OAEP', hash: 'SHA-256' },
    false,
    ['encrypt'],
  );
  const raw = randomBytes(32);
  try {
    const aes = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
    const iv = randomBytes(12);
    const key = await crypto.subtle.encrypt({ name: 'RSA-OAEP', label: aad }, recipient, raw);
    const data = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 },
      aes,
      Buffer.from(value),
    );
    return {
      key: Buffer.from(key).toString('base64'),
      iv: iv.toString('base64'),
      data: Buffer.from(data).toString('base64'),
    };
  } finally {
    raw.fill(0);
  }
}

const intakeScope = () => ({
  id: randomBytes(16).toString('hex'),
  admission: '2'.repeat(32),
  conversation: 'qa_first0',
  service: 'credential-store',
  revision: '3'.repeat(64),
  expiresAt: Date.now() + 120000,
});

test('sealed intake records one durable receipt and survives lost responses, restart and later revocation', async (t) => {
  const f = await fixture(t);
  await f.store.initialize();
  let intake = new SealedIntake(f.store);
  const scope = intakeScope();
  const opened = await intake.request({ action: 'open', scope });
  assert.deepEqual(await intake.request({ action: 'open', scope }), opened);
  const input = {
    action: 'submit',
    scope,
    box: await seal(scope, opened.publicKey, 'SYNTHETIC-confidential-input'),
  };
  const bad = structuredClone(input);
  bad.box.data = Buffer.alloc(32).toString('base64');
  await assert.rejects(intake.request(bad), /^Error: Sealed input rejected$/);
  assert.deepEqual(await intake.request({ action: 'status', scope }), { status: 'pending' });
  assert.deepEqual(await Promise.all([intake.request(input), intake.request(input)]), [
    { status: 'stored' },
    { status: 'stored' },
  ]);
  assert.equal((await f.store.status()).count, 1);
  assert.equal(
    (await readFile(join(f.root, 'records.bin'))).includes(Buffer.from('SYNTHETIC')),
    false,
  );
  await f.restart();
  intake = new SealedIntake(f.store);
  assert.deepEqual(await intake.request(input), { status: 'stored' });
  assert.deepEqual(await intake.request({ action: 'status', scope }), { status: 'stored' });
  await f.store.revoke(scope.id, 1);
  assert.deepEqual(await intake.request(input), { status: 'stored' });
  assert.equal((await f.store.metadata(scope.id)).status, 'revoked');
  await assert.rejects(intake.request(bad));
  await assert.rejects(
    intake.request({ action: 'status', scope: { ...scope, conversation: 'qa_other0' } }),
  );
});

test('intake rejects plaintext, expired or swapped context and cannot reuse pre-restart ephemeral keys', async (t) => {
  const f = await fixture(t);
  let intake = new SealedIntake(f.store);
  const scope = intakeScope();
  await assert.rejects(intake.request({ action: 'open', scope }), 'no silent data initialization');
  await f.store.initialize();
  const { publicKey } = await intake.request({ action: 'open', scope });
  const box = await seal(scope, publicKey, 'SYNTHETIC-other');
  for (const input of [
    { action: 'submit', scope, value: 'SYNTHETIC' },
    { action: 'submit', scope, box: { ...box, value: 'SYNTHETIC' } },
    { action: 'open', scope: { ...scope, expiresAt: Date.now() - 1 } },
    { action: 'submit', scope: { ...scope, admission: '4'.repeat(32) }, box },
  ])
    await assert.rejects(intake.request(input));
  await f.restart();
  intake = new SealedIntake(f.store);
  await assert.rejects(intake.request({ action: 'submit', scope, box }));
  assert.deepEqual(await intake.request({ action: 'status', scope }), { status: 'pending' });
  const reopened = await intake.request({ action: 'open', scope });
  assert.notEqual(reopened.publicKey, publicKey);
  await assert.rejects(intake.request({ action: 'submit', scope, box }));
  assert.deepEqual(
    await intake.request({
      action: 'submit',
      scope,
      box: await seal(scope, reopened.publicKey, 'SYNTHETIC-new'),
    }),
    { status: 'stored' },
  );
});

test('retrieveSecret and /consume only expose active secrets to internal callers and reject mismatches', async (t) => {
  const f = await fixture(t);
  await f.store.initialize();
  const secret = Buffer.from('TEST-CONSUME-SECRET-VALUE');
  const ref = await f.store.importSecret(secret);

  const retrieved = await f.store.retrieveSecret(ref.id);
  assert.equal(retrieved.id, ref.id);
  assert.equal(retrieved.version, 1);
  assert.equal(retrieved.status, 'active');
  assert.deepEqual(retrieved.value, secret);

  await assert.rejects(f.store.retrieveSecret('invalid-id'));
  await assert.rejects(f.store.retrieveSecret('0'.repeat(32)));

  const server = createServer(handler(f.store));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (data) =>
    fetch(`${base}/consume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });

  const okRes = await call({ id: ref.id });
  assert.equal(okRes.status, 200);
  const okData = await okRes.json();
  assert.equal(okData.id, ref.id);
  assert.equal(okData.version, 1);
  assert.equal(okData.status, 'active');
  assert.equal(Buffer.from(okData.value, 'base64').toString(), 'TEST-CONSUME-SECRET-VALUE');

  const okVer = await call({ id: ref.id, expectedVersion: 1 });
  assert.equal(okVer.status, 200);
  assert.deepEqual(await okVer.json(), okData);

  const badVer = await call({ id: ref.id, expectedVersion: 2 });
  assert.equal(badVer.status, 400);

  assert.equal((await call({ id: ref.id, unknownField: true })).status, 400);
  assert.equal((await call({ id: '0'.repeat(32) })).status, 400);
  assert.equal((await call({})).status, 400);

  await f.store.revoke(ref.id, 1);
  await assert.rejects(f.store.retrieveSecret(ref.id));
  assert.equal((await call({ id: ref.id })).status, 400);
});

test('sealed rotation advances an active record version in place, preserves idempotency, and rejects stale, revoked or tampered scopes', async (t) => {
  const f = await fixture(t);
  await f.store.initialize();
  let intake = new SealedIntake(f.store);

  const initialScope = intakeScope();
  const initialOpen = await intake.request({ action: 'open', scope: initialScope });
  assert.deepEqual(
    await intake.request({
      action: 'submit',
      scope: initialScope,
      box: await seal(initialScope, initialOpen.publicKey, 'SYNTHETIC-v1-secret'),
    }),
    { status: 'stored' },
  );
  assert.equal(
    (await f.store.retrieveSecret(initialScope.id)).value.toString(),
    'SYNTHETIC-v1-secret',
  );

  const rotateScope = (version, idOverride = initialScope.id) => ({
    ...intakeScope(),
    replace: {
      consumer: 'consumer-svc',
      consumerAdmission: '7'.repeat(32),
      consumerRevision: '8'.repeat(64),
      id: idOverride,
      version,
    },
  });

  await assert.rejects(intake.request({ action: 'open', scope: rotateScope(2) }));
  await assert.rejects(intake.request({ action: 'open', scope: rotateScope(1, '0'.repeat(32)) }));

  const rot1 = rotateScope(1);
  const rot1Open = await intake.request({ action: 'open', scope: rot1 });
  const rot1Input = {
    action: 'submit',
    scope: rot1,
    box: await seal(rot1, rot1Open.publicKey, 'SYNTHETIC-v2-secret'),
  };

  await assert.rejects(
    intake.request({
      ...rot1Input,
      scope: { ...rot1, replace: { ...rot1.replace, consumer: 'other-svc' } },
    }),
  );

  assert.deepEqual(await Promise.all([intake.request(rot1Input), intake.request(rot1Input)]), [
    { status: 'stored' },
    { status: 'stored' },
  ]);
  assert.equal((await f.store.status()).count, 1);
  const v2 = await f.store.retrieveSecret(initialScope.id);
  assert.equal(v2.version, 2);
  assert.equal(v2.value.toString(), 'SYNTHETIC-v2-secret');

  await f.restart();
  intake = new SealedIntake(f.store);
  assert.deepEqual(await intake.request({ action: 'status', scope: rot1 }), { status: 'stored' });
  assert.deepEqual(await intake.request(rot1Input), { status: 'stored' });
  assert.equal((await f.store.metadata(initialScope.id)).version, 2);

  const rot2 = rotateScope(2);
  const rot2Open = await intake.request({ action: 'open', scope: rot2 });
  assert.deepEqual(
    await intake.request({
      action: 'submit',
      scope: rot2,
      box: await seal(rot2, rot2Open.publicKey, 'SYNTHETIC-v3-secret'),
    }),
    { status: 'stored' },
  );
  assert.equal((await f.store.retrieveSecret(initialScope.id)).version, 3);
  await assert.rejects(intake.request(rot1Input));

  await f.store.revoke(initialScope.id, 3);
  await assert.rejects(intake.request({ action: 'open', scope: rotateScope(4) }));
});
