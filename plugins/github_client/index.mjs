import { rpc } from './rpc.mjs';

const publicApi = 'https://api.github.com/repos';
const gateway = process.env.LXBOT_SECRET_GATEWAY;

async function readJson(url, { method = 'GET', body } = {}) {
  const response = await fetch(url, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'lxbot-github',
      ...(body !== undefined && { 'Content-Type': 'application/json' }),
    },
    body: JSON.stringify(body),
    redirect: url.startsWith(publicApi + '/') ? 'follow' : 'manual',
    signal: AbortSignal.timeout(method === 'GET' ? 15000 : 60000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw Object.assign(new Error(`GitHub HTTP ${response.status}`), { statusCode: response.status });
  }
  if (response.status === 204) return null;
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > 4 * 1024 * 1024) throw new Error('GitHub response exceeds 4 MiB');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function createClient(request = readJson, bridge = gateway) {
  async function bound() {
    if (!bridge) return false;
    const { grants } = await request(`${bridge}/_grants`);
    const grant = grants.find(entry => entry.name === 'github');
    if (grant && (grant.host !== 'api.github.com' || grant.port !== 443 ||
      grant.pathPrefix !== '/' || grant.scope !== 'global' || grant.injectKind !== 'header'))
      throw new Error('Unexpected GitHub grant');
    return Boolean(grant);
  }

  async function api(path, { method = 'GET', body } = {}) {
    if (typeof path !== 'string' || !/^\/(?!\/)/.test(path) || /[\s\\#]/.test(path) ||
        new URL(path, publicApi).href !== `https://api.github.com${path}`)
      throw new TypeError('Expected a GitHub API path beginning with /');
    if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method) ||
        (method === 'GET' && body !== undefined))
      throw new TypeError('Invalid GitHub method or body');
    if (!await bound()) throw new Error('GitHub account is not connected');
    return request(`${bridge}/g/github${path}`, { method, body });
  }

  async function status() {
    if (!await bound()) return { authenticated: false };
    const { id, login } = await request(`${bridge}/g/github/user`);
    if (!Number.isSafeInteger(id) || !login) throw new Error('Invalid GitHub account response');
    return { authenticated: true, id, login };
  }

  const preview = rpc(
    path => request(`https://api.github.com${path}`),
    op => op.method === 'GET' && op.path.startsWith('/repos/{owner}/{repo}'),
  );
  return { ...rpc(api), status, public: preview };
}

export default {
  name: 'github_client',
  apply(ctx) {
    ctx.set('github', createClient());
  },
};
