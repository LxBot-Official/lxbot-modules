import { createHash } from 'node:crypto';

export const repository = { name: 'lxbot-modules', id: 1496240591 };
export const markers = {
  plugins: 'plugin.json',
  skills: 'SKILL.md',
  services: 'service.json',
  mcp: 'mcp.json',
  packages: 'package.json',
};
export const hash = (bytes) =>
  createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
export const validGroup = (alias) =>
  /^[a-z][a-z0-9-]{0,31}$/.test(alias ?? '') && !/^(?:[a-f0-9]{12,}|current-group)$/.test(alias);

export function checkPublicFile(path, bytes) {
  if (!moduleOf(path)) throw Error(`Not a module source: ${path}`);
  if (/\.(?:woff2|png|gif|webp|jpe?g)$/i.test(path)) return;
  const text = bytes.toString('utf8');
  if (
    text.includes('\0') ||
    !Buffer.from(text).equals(bytes) ||
    /-----BEGIN [\w ]*PRIVATE KEY-----|(?:github_pat_|gh[pousr]_)[\w]{20,}|(?:qq|discord):[\w-]+:(?:dm|group):[\w-]{12,}/i.test(
      text,
    ) ||
    /(?:cookie|api[_-]?key|password|access[_-]?token|refresh[_-]?token)["']?\s*[:=]\s*["'`][a-zA-Z0-9%_./;+=-]{18,}["'`]/i.test(
      text,
    )
  ) {
    throw Error(`Review sensitive or binary content: ${path}`);
  }
}

export function moduleOf(path) {
  if (typeof path !== 'string') return null;
  if (path === 'sandbox/packages.yaml') return 'sandbox';
  const parts = path.split('/');
  if (
    parts.some(
      (part) =>
        !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(part) ||
        /^(node_modules|__pycache__|workspace|memory|state|secrets)$/i.test(part) ||
        /(?:\.(?:key|pem|pfx|p12|sqlite\d*|db|log|har|cookie|env)|^(?:records|state|credentials|cookies|secrets)\.json)$/i.test(
          part,
        ),
    )
  )
    return null;
  const group = parts[0] === 'groups';
  if (group && !validGroup(parts[1])) return null;
  const [kind, name, file] = parts.slice(group ? 2 : 0);
  if (!Object.hasOwn(markers, kind) || !name || !file || !/^[\w-]+$/.test(name)) return null;
  if (group && !['plugins', 'skills', 'mcp'].includes(kind)) return null;
  if (kind === 'skills' && name === 'stickers' && file !== 'SKILL.md') return null;
  return parts.slice(0, group ? 4 : 2).join('/');
}

export function inventory(entries, previous = {}) {
  const grouped = new Map();
  for (const [path, oid] of [...entries].sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  )) {
    const name = moduleOf(path);
    if (!name) continue;
    if (!grouped.has(name)) grouped.set(name, []);
    grouped.get(name).push([path.slice(name.length + 1), oid]);
  }
  const modules = {};
  for (const [name, files] of grouped) {
    const marker = name === 'sandbox' ? 'packages.yaml' : markers[name.split('/').at(-2)];
    if (!entries.has(`${name}/${marker}`)) throw Error(`Missing ${name}/${marker}`);
    const version = createHash('sha256').update(JSON.stringify(files)).digest('hex');
    const old = previous.modules?.[name];
    modules[name] = {
      version,
      ...(old?.dependencies && { dependencies: old.dependencies }),
      ...(old?.release && { release: old.release }),
      files: Object.fromEntries(files),
    };
  }
  return { schema: 2, modules };
}

export const serialize = (index) => Buffer.from(JSON.stringify(index, null, 2) + '\n');
