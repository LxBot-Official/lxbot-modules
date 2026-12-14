import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  checkPublicFile,
  hash,
  inventory,
  serialize,
} from '../skills/module-manager/inventory.mjs';

export function scan(previous) {
  const entries = new Map();
  function walk(dir) {
    for (const item of readdirSync(dir || '.', { withFileTypes: true })) {
      const path = dir ? `${dir}/${item.name}` : item.name;
      if (path === '.git') continue;
      if (item.isSymbolicLink()) throw Error(`Unexpected link: ${path}`);
      if (item.isDirectory()) {
        if (item.name !== 'node_modules') walk(path);
        continue;
      }
      if (!item.isFile()) throw Error(`Unexpected file: ${path}`);
      if (['README.md', 'LICENSE', '.gitignore', '.gitattributes', 'manifest.json'].includes(path))
        continue;
      if (path.startsWith('tools/')) continue;
      const bytes = readFileSync(path);
      checkPublicFile(path, bytes);
      entries.set(path, hash(bytes));
    }
  }
  walk('');
  return inventory(entries, previous);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const previous = JSON.parse(readFileSync('manifest.json'));
  writeFileSync('manifest.json', serialize(scan(previous)));
}
