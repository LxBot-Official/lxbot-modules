import {
  constants,
  createDecipheriv,
  createHash,
  generateKeyPair,
  privateDecrypt,
} from 'node:crypto';
import { promisify } from 'node:util';

const generate = promisify(generateKeyPair);
const failure = () => new Error('Sealed input rejected');
const hash = (value) => createHash('sha256').update(value).digest('hex');

function exact(value, fields) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== fields.length ||
    fields.some((key) => !Object.hasOwn(value, key))
  )
    throw failure();
}
function bytes(value, min, max = min) {
  if (typeof value !== 'string' || value.length > Math.ceil(max / 3) * 4) throw failure();
  const buffer = Buffer.from(value, 'base64');
  if (buffer.length < min || buffer.length > max || buffer.toString('base64') !== value)
    throw failure();
  return buffer;
}
function scopeBytes(scope) {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) throw failure();
  const hasReplace = Object.hasOwn(scope, 'replace');
  exact(scope, [
    'id',
    'admission',
    'conversation',
    'service',
    'revision',
    'expiresAt',
    ...(hasReplace ? ['replace'] : []),
  ]);
  for (const name of ['id', 'admission'])
    if (typeof scope[name] !== 'string' || !/^[a-f0-9]{32}$/.test(scope[name])) throw failure();
  if (
    typeof scope.conversation !== 'string' ||
    !/^[a-zA-Z0-9_-]{8,32}$/.test(scope.conversation) ||
    typeof scope.service !== 'string' ||
    !/^[a-z][a-z0-9_-]{0,63}$/.test(scope.service) ||
    typeof scope.revision !== 'string' ||
    !/^[a-f0-9]{64}$/.test(scope.revision) ||
    !Number.isSafeInteger(scope.expiresAt) ||
    scope.expiresAt <= 0
  )
    throw failure();
  let replacement;
  if (hasReplace) {
    exact(scope.replace, ['consumer', 'consumerAdmission', 'consumerRevision', 'id', 'version']);
    if (
      typeof scope.replace.consumer !== 'string' ||
      !/^[a-z][a-z0-9_-]{0,63}$/.test(scope.replace.consumer) ||
      typeof scope.replace.consumerAdmission !== 'string' ||
      !/^[a-f0-9]{32}$/.test(scope.replace.consumerAdmission) ||
      typeof scope.replace.consumerRevision !== 'string' ||
      !/^[a-f0-9]{64}$/.test(scope.replace.consumerRevision) ||
      typeof scope.replace.id !== 'string' ||
      !/^[a-f0-9]{32}$/.test(scope.replace.id) ||
      scope.replace.id === scope.id ||
      !Number.isSafeInteger(scope.replace.version) ||
      scope.replace.version < 1
    )
      throw failure();
    replacement = { id: scope.replace.id, version: scope.replace.version };
  }
  return {
    aad: Buffer.from(
      JSON.stringify([
        'lxbot-sealed-input-v1',
        scope.id,
        scope.admission,
        scope.conversation,
        scope.service,
        scope.revision,
        scope.expiresAt,
        ...(hasReplace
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
    ),
    replacement,
  };
}

// Reachable only through the daemon's separately admitted protocol, never ordinary services.request.
export class SealedIntake {
  #store;
  #pending = new Map();
  #queue = Promise.resolve();
  constructor(store) {
    this.#store = store;
  }

  request(input) {
    const next = this.#queue.then(() => this.#handle(input));
    this.#queue = next.catch(() => {});
    return next;
  }

  async #handle(input) {
    if (!['open', 'submit', 'status'].includes(input?.action)) throw failure();
    exact(input, ['action', 'scope', ...(input.action === 'submit' ? ['box'] : [])]);
    const { action, scope } = input;
    const { aad, replacement } = scopeBytes(scope);
    const context = hash(aad);
    for (const [id, entry] of this.#pending)
      if (entry.expiresAt <= Date.now()) this.#pending.delete(id);
    if (action === 'status') return this.#store.intakeStatus(scope.id, context, replacement);
    if (scope.expiresAt <= Date.now()) throw failure();
    if (action === 'open') {
      if (scope.expiresAt > Date.now() + 600000) throw failure();
      const receipt = await this.#store.intakeStatus(scope.id, context, replacement, true);
      if (receipt.status === 'stored') return receipt;
      let entry = this.#pending.get(scope.id);
      if (entry && entry.context !== context) throw failure();
      if (!entry) {
        if (this.#pending.size >= 16) throw failure();
        const pair = await generate('rsa', { modulusLength: 2048, publicExponent: 65537 });
        entry = {
          context,
          expiresAt: scope.expiresAt,
          privateKey: pair.privateKey,
          publicKey: pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
        };
        this.#pending.set(scope.id, entry);
      }
      return { status: 'ready', publicKey: entry.publicKey };
    }
    exact(input.box, ['key', 'iv', 'data']);
    const wrapped = bytes(input.box.key, 256);
    const iv = bytes(input.box.iv, 12);
    const encrypted = bytes(input.box.data, 17, 16400);
    const digest = hash(Buffer.concat([aad, wrapped, iv, encrypted]));
    const receipt = await this.#store.intakeReceipt(scope.id, context, digest, replacement);
    if (receipt.status === 'stored') return receipt;
    const entry = this.#pending.get(scope.id);
    if (!entry || entry.context !== context) throw failure();
    let key;
    let plaintext;
    let partial;
    try {
      key = privateDecrypt(
        {
          key: entry.privateKey,
          padding: constants.RSA_PKCS1_OAEP_PADDING,
          oaepHash: 'sha256',
          oaepLabel: aad,
        },
        wrapped,
      );
      if (key.length !== 32) throw failure();
      const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
      decipher.setAAD(aad);
      decipher.setAuthTag(encrypted.subarray(-16));
      partial = decipher.update(encrypted.subarray(0, -16));
      plaintext = Buffer.concat([partial, decipher.final()]);
      if (scope.expiresAt <= Date.now()) throw failure();
      const result = await this.#store.acceptSealed(
        plaintext,
        scope.id,
        context,
        digest,
        replacement,
      );
      this.#pending.delete(scope.id);
      return result;
    } catch {
      throw failure();
    } finally {
      key?.fill(0);
      partial?.fill(0);
      plaintext?.fill(0);
    }
  }
}
