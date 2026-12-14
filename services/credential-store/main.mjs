import { createServer } from 'node:http';
import { PrivateStore } from './store.mjs';
import { handler } from './http.mjs';
import { lstat } from 'node:fs/promises';

let store;
try {
  if (process.env.LXBOT_SERVICE_VERIFY === '1') {
    if (process.env.SERVICE_KEY_FILE || process.env.SERVICE_PRIVATE_SCOPE) throw new Error();
    const keyMount = await lstat('/run/lxbot-private/key').catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (keyMount) throw new Error();
  } else {
    if (!process.env.SERVICE_KEY_FILE || !process.env.SERVICE_PRIVATE_SCOPE) throw new Error();
    store = await PrivateStore.open(
      '/state',
      process.env.SERVICE_PRIVATE_SCOPE,
      process.env.SERVICE_KEY_FILE,
    );
    if (!(await store.status()).initialized) {
      await store.initialize();
    }
    if (!(await store.status()).initialized) {
      await store.initialize();
    }
  }
} catch {
  process.stderr.write('Private store startup failed\n');
  process.exit(1);
}

const server = createServer(
  { requestTimeout: 5000, headersTimeout: 5000, maxHeaderSize: 4096 },
  handler(store),
);
server.listen(Number(process.env.PORT), '127.0.0.1');
const close = () => {
  server.closeAllConnections();
  server.close(() => {
    void (store ? store.close() : Promise.resolve()).then(
      () => process.exit(0),
      () => process.exit(1),
    );
  });
};
process.on('SIGTERM', close);
process.on('SIGINT', close);
