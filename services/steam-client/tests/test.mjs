import { test } from 'node:test';
import { mkdtemp, copyFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const root = new URL('../', import.meta.url);

test('offline SteamKit2 login flags, roster, scoped Rich Presence lifecycle and localization RPC', async t => {
  // Use the production compiler and locked SDK in an isolated test executable.
  // Its only entry point feeds synthetic packets to the disconnected client.
  const dir = await mkdtemp(join(tmpdir(), 'steam-rp-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const file of ['Connection.cs', 'Friends.cs', 'Rpc.cs', 'RichPresence.cs',
    'service.json', 'start.sh', 'Client.runtimeconfig.json'])
    await copyFile(new URL(file, root), join(dir, file));
  await copyFile(new URL('./StateTests.cs', import.meta.url), join(dir, 'StateTests.cs'));
  await promisify(execFile)('bash', ['start.sh'], {
    cwd: dir, timeout: 20000,
    env: { PATH: process.env.PATH, TMPDIR: dir, HOME: dir, LXBOT_SERVICE_VERIFY: '1' },
  });
});
