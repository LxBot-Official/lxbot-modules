import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { serialize } from '../skills/module-manager/inventory.mjs';
import { scan } from './inventory.mjs';

const bytes = readFileSync('manifest.json');
const index = JSON.parse(bytes);

test('the manifest matches independently discovered modules and their file contents', () => {
  assert.deepEqual(serialize(scan(index)), bytes);
});

test('module declarations refer to included sources and deployment metadata is explicit', () => {
  for (const [path, { files, dependencies, release }] of Object.entries(index.modules)) {
    if (dependencies)
      assert.ok(
        Array.isArray(dependencies) &&
          dependencies.every((value) => typeof value === 'string' && value.trim()),
        path,
      );
    if (release) {
      assert.match(release.revision, /^[a-f0-9]{64}$/, path);
      assert.match(release.version, /^[a-f0-9]{64}$/, path);
      assert.ok(['home', 'standalone'].includes(release.source), path);
      if (release.source === 'standalone') assert.ok(path.includes('plugins/'), path);
      if (release.version === index.modules[path].version) {
        for (const file of release.separate ?? [])
          assert.ok(Object.hasOwn(files, file), `${path}/${file}`);
      }
    }
    const name = path.split('/').at(-1);
    const json = (file) => JSON.parse(readFileSync(`${path}/${file}`));
    if (files['plugin.json']) {
      const plugin = json('plugin.json');
      assert.equal(plugin.name, name);
      for (const file of [plugin.entry, plugin.test]) {
        if (file) assert.ok(Object.hasOwn(files, file), `${path}/${file}`);
      }
    }
    if (files['SKILL.md']) {
      const text = readFileSync(`${path}/SKILL.md`, 'utf8');
      assert.equal(text.match(/^name:\s*([\w-]+)\s*$/m)?.[1], name, path);
    }
    if (files['service.json']) {
      const service = json('service.json');
      assert.ok(Array.isArray(service.command) && service.command.length, path);
      for (const arg of [...service.command, ...(service.test ?? [])]) {
        if (/\.(?:m?js|cjs|sh)$/.test(arg))
          assert.ok(Object.hasOwn(files, arg.replace(/^\/service\//, '')), `${path}/${arg}`);
      }
    }
    if (files['mcp.json']) assert.ok(json('mcp.json').command, path);
  }
});
