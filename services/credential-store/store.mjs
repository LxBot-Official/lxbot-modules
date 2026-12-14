import { createCipheriv, createDecipheriv, createSecretKey, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';

const LIMIT = 2 * 1024 * 1024;
const MAGIC = Buffer.from('LXCV0001');

function failure() {
  return new Error('Private store is unavailable or invalid');
}

function id(value) {
  if (typeof value !== 'string' || !/^[a-f0-9]{32}$/.test(value)) throw failure();
}

function version(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw failure();
}

function exact(value, names) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== names.length ||
    names.some((name) => !Object.hasOwn(value, name))
  )
    throw failure();
}

function validate(value) {
  exact(value, ['generation', 'records']);
  version(value.generation);
  if (!Array.isArray(value.records) || value.records.length > 64) throw failure();
  const seen = new Set();
  const intakes = new Set();
  for (const entry of value.records) {
    exact(entry, [
      'id',
      'version',
      'status',
      'value',
      ...(Object.hasOwn(entry, 'intake') ? ['intake'] : []),
    ]);
    id(entry.id);
    version(entry.version);
    if (seen.has(entry.id) || intakes.has(entry.id)) throw failure();
    seen.add(entry.id);
    if (Object.hasOwn(entry, 'intake')) {
      if (!entry.intake || typeof entry.intake !== 'object' || Array.isArray(entry.intake))
        throw failure();
      const hasIntakeId = Object.hasOwn(entry.intake, 'id');
      exact(entry.intake, [...(hasIntakeId ? ['id'] : []), 'context', 'digest']);
      if (hasIntakeId) {
        id(entry.intake.id);
        if (
          entry.intake.id === entry.id ||
          seen.has(entry.intake.id) ||
          intakes.has(entry.intake.id)
        )
          throw failure();
        intakes.add(entry.intake.id);
      }
      for (const field of ['context', 'digest'])
        if (typeof entry.intake[field] !== 'string' || !/^[a-f0-9]{64}$/.test(entry.intake[field]))
          throw failure();
    }
    if (entry.status === 'revoked') {
      if (entry.value !== null) throw failure();
    } else if (entry.status === 'active') {
      if (typeof entry.value !== 'string') throw failure();
      const bytes = Buffer.from(entry.value, 'base64');
      const valid =
        bytes.length > 0 && bytes.length <= 16384 && bytes.toString('base64') === entry.value;
      bytes.fill(0);
      if (!valid) throw failure();
    } else throw failure();
  }
  return value;
}

async function readBounded(path, max) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > max) throw failure();
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

// This library runs only inside an independently admitted consumer. It is not a model tool.
export class PrivateStore {
  #root;
  #scope;
  #key;
  #state;
  #queue = Promise.resolve();
  #closed = false;
  #closing = false;

  constructor(root, scope, key) {
    if (
      typeof scope !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,192}$/.test(scope) ||
      !Buffer.isBuffer(key) ||
      key.length !== 32
    )
      throw failure();
    this.#root = root;
    this.#scope = scope;
    this.#key = createSecretKey(key);
  }

  static async open(root, scope, keyFile) {
    let key;
    let store;
    try {
      const directory = await lstat(root);
      if (
        !directory.isDirectory() ||
        (process.platform !== 'win32' && (directory.mode & 0o077) !== 0)
      )
        throw failure();
      key = await readBounded(keyFile, 32);
      store = new PrivateStore(root, scope, key);
      try {
        store.#state = store.#decode(await readBounded(join(root, 'records.bin'), LIMIT));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        // Missing data stays uninitialized. A trusted intake must explicitly initialize it.
      }
      return store;
    } catch {
      if (store) await store.close();
      throw failure();
    } finally {
      key?.fill(0);
    }
  }

  #decode(bytes) {
    let plaintext;
    try {
      if (bytes.length < 36 || !bytes.subarray(0, 8).equals(MAGIC)) throw failure();
      const decipher = createDecipheriv('aes-256-gcm', this.#key, bytes.subarray(8, 20), {
        authTagLength: 16,
      });
      decipher.setAAD(Buffer.from(`lxbot-credential-store-v1\0${this.#scope}`));
      decipher.setAuthTag(bytes.subarray(20, 36));
      plaintext = Buffer.concat([decipher.update(bytes.subarray(36)), decipher.final()]);
      return validate(JSON.parse(plaintext.toString('utf8')));
    } catch {
      throw failure();
    } finally {
      plaintext?.fill(0);
    }
  }

  #run(action) {
    if (this.#closing) return Promise.reject(failure());
    const next = this.#queue.then(() => {
      if (this.#closed) throw failure();
      return action();
    });
    this.#queue = next.catch(() => {});
    return next;
  }

  async #save(state) {
    validate(state);
    const plaintext = Buffer.from(JSON.stringify(state));
    const temporary = join(this.#root, `write-${randomBytes(16).toString('hex')}`);
    let renamed = false;
    try {
      if (plaintext.length > LIMIT - 36) throw failure();
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', this.#key, nonce, { authTagLength: 16 });
      cipher.setAAD(Buffer.from(`lxbot-credential-store-v1\0${this.#scope}`));
      const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      const handle = await open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(Buffer.concat([MAGIC, nonce, cipher.getAuthTag(), encrypted]));
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, join(this.#root, 'records.bin'));
      renamed = true;
      if (process.platform !== 'win32') {
        const directory = await open(this.#root, 'r');
        try {
          await directory.sync();
        } finally {
          await directory.close();
        }
      }
      this.#state = state;
    } catch {
      // A failed fsync after rename has an uncertain outcome; do not overwrite from stale state.
      if (renamed) this.#closed = true;
      throw failure();
    } finally {
      plaintext.fill(0);
      if (!renamed)
        await unlink(temporary).catch((error) => {
          if (error.code !== 'ENOENT') throw failure();
        });
    }
  }

  status() {
    return this.#run(() => ({
      initialized: Boolean(this.#state),
      count: this.#state?.records.filter((entry) => entry.status === 'active').length ?? 0,
    }));
  }

  // Initialization and intake have no HTTP/model route. The future authenticated intake owns them.
  initialize() {
    return this.#run(async () => {
      if (this.#state) throw failure();
      await this.#save({ generation: 1, records: [] });
      return { initialized: true };
    });
  }

  importSecret(value, replacement) {
    if (!Buffer.isBuffer(value) || !value.length || value.length > 16384)
      return Promise.reject(failure());
    const copy = Buffer.from(value);
    return this.#run(async () => {
      if (!this.#state) throw failure();
      const state = structuredClone(this.#state);
      let entry;
      if (replacement) {
        exact(replacement, ['id', 'version']);
        id(replacement.id);
        version(replacement.version);
        entry = state.records.find((record) => record.id === replacement.id);
        if (!entry || entry.status !== 'active' || entry.version !== replacement.version)
          throw failure();
        entry.version++;
        entry.value = copy.toString('base64');
        delete entry.intake;
      } else {
        entry = {
          id: randomBytes(16).toString('hex'),
          version: 1,
          status: 'active',
          value: copy.toString('base64'),
        };
        state.records.push(entry);
      }
      state.generation++;
      await this.#save(state);
      return { id: entry.id, version: entry.version, status: entry.status };
    }).finally(() => copy.fill(0));
  }

  metadata(reference) {
    return this.#run(() => {
      id(reference);
      const entry = this.#state?.records.find((record) => record.id === reference);
      if (!entry) throw failure();
      return { id: entry.id, version: entry.version, status: entry.status };
    });
  }

  retrieveSecret(reference) {
    return this.#run(() => {
      id(reference);
      if (!this.#state) throw failure();
      const entry = this.#state.records.find((record) => record.id === reference);
      if (!entry || entry.status !== 'active') throw failure();
      return {
        id: entry.id,
        version: entry.version,
        status: entry.status,
        value: Buffer.from(entry.value, 'base64'),
      };
    });
  }

  intakeStatus(reference, context, replacement, requireActive = false) {
    return this.#run(() => {
      id(reference);
      if (typeof context !== 'string' || !/^[a-f0-9]{64}$/.test(context) || !this.#state)
        throw failure();
      if (!replacement) {
        const entry = this.#state.records.find((record) => record.id === reference);
        if (
          entry &&
          ((entry.intake?.id ?? entry.id) !== reference || entry.intake?.context !== context)
        )
          throw failure();
        if (!entry && this.#state.records.some((record) => record.intake?.id === reference))
          throw failure();
        return { status: entry ? 'stored' : 'pending' };
      }
      exact(replacement, ['id', 'version']);
      id(replacement.id);
      version(replacement.version);
      if (replacement.id === reference) throw failure();
      const entry = this.#state.records.find((record) => record.id === replacement.id);
      if (!entry) throw failure();
      if (entry.intake?.id === reference) {
        if (entry.intake.context !== context) throw failure();
        return { status: 'stored' };
      }
      if (
        this.#state.records.some(
          (record) => record.id === reference || record.intake?.id === reference,
        )
      )
        throw failure();
      if (requireActive && (entry.status !== 'active' || entry.version !== replacement.version))
        throw failure();
      return { status: 'pending' };
    });
  }

  // The receipt is committed with the value; a lost HTTP response cannot create a second record or double-increment version.
  acceptSealed(value, reference, context, digest, replacement) {
    if (!Buffer.isBuffer(value) || !value.length || value.length > 16384)
      return Promise.reject(failure());
    const copy = Buffer.from(value);
    return this.#run(async () => {
      id(reference);
      for (const item of [context, digest])
        if (typeof item !== 'string' || !/^[a-f0-9]{64}$/.test(item)) throw failure();
      if (!this.#state) throw failure();
      if (!replacement) {
        const existing = this.#state.records.find((entry) => entry.id === reference);
        if (existing) {
          if (
            (existing.intake?.id ?? existing.id) !== reference ||
            existing.intake?.context !== context ||
            existing.intake.digest !== digest
          )
            throw failure();
          return { status: 'stored' };
        }
        if (this.#state.records.some((entry) => entry.intake?.id === reference)) throw failure();
        const state = structuredClone(this.#state);
        state.records.push({
          id: reference,
          version: 1,
          status: 'active',
          value: copy.toString('base64'),
          intake: { context, digest },
        });
        state.generation++;
        await this.#save(state);
        return { status: 'stored' };
      }
      exact(replacement, ['id', 'version']);
      id(replacement.id);
      version(replacement.version);
      if (replacement.id === reference) throw failure();
      const existing = this.#state.records.find((entry) => entry.id === replacement.id);
      if (!existing) throw failure();
      if (existing.intake?.id === reference) {
        if (existing.intake.context !== context || existing.intake.digest !== digest)
          throw failure();
        return { status: 'stored' };
      }
      if (
        this.#state.records.some(
          (entry) => entry.id === reference || entry.intake?.id === reference,
        ) ||
        existing.status !== 'active' ||
        existing.version !== replacement.version
      )
        throw failure();
      const state = structuredClone(this.#state);
      const target = state.records.find((entry) => entry.id === replacement.id);
      target.version++;
      target.value = copy.toString('base64');
      target.intake = { id: reference, context, digest };
      state.generation++;
      await this.#save(state);
      return { status: 'stored' };
    }).finally(() => copy.fill(0));
  }

  intakeReceipt(reference, context, digest, replacement) {
    return this.#run(() => {
      id(reference);
      if (!this.#state) throw failure();
      if (!replacement) {
        const entry = this.#state.records.find((record) => record.id === reference);
        if (!entry) {
          if (this.#state.records.some((record) => record.intake?.id === reference))
            throw failure();
          return { status: 'pending' };
        }
        if (
          (entry.intake?.id ?? entry.id) !== reference ||
          entry.intake?.context !== context ||
          entry.intake.digest !== digest
        )
          throw failure();
        return { status: 'stored' };
      }
      exact(replacement, ['id', 'version']);
      id(replacement.id);
      version(replacement.version);
      if (replacement.id === reference) throw failure();
      const entry = this.#state.records.find((record) => record.id === replacement.id);
      if (!entry) throw failure();
      if (entry.intake?.id === reference) {
        if (entry.intake.context !== context || entry.intake.digest !== digest) throw failure();
        return { status: 'stored' };
      }
      if (
        this.#state.records.some(
          (record) => record.id === reference || record.intake?.id === reference,
        )
      )
        throw failure();
      return { status: 'pending' };
    });
  }

  revoke(reference, expectedVersion) {
    return this.#run(async () => {
      id(reference);
      version(expectedVersion);
      if (!this.#state) throw failure();
      const state = structuredClone(this.#state);
      const entry = state.records.find((record) => record.id === reference);
      if (!entry || entry.version !== expectedVersion || entry.status !== 'active') throw failure();
      entry.version++;
      entry.status = 'revoked';
      entry.value = null;
      state.generation++;
      await this.#save(state);
      return { id: entry.id, version: entry.version, status: entry.status };
    });
  }

  async close() {
    this.#closing = true;
    await this.#queue;
    this.#closed = true;
    this.#state = undefined;
    this.#key = undefined;
  }
}
