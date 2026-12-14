import { rpc } from './rpc.mjs';

const publicApi = 'https://api.github.com/repos';
const gateway = process.env.LXBOT_SECRET_GATEWAY;

async function send(url, { method = 'GET', body, headers, responseType } = {}) {
  const outgoing = new Headers(headers);
  if (!outgoing.has('Accept')) outgoing.set('Accept', 'application/vnd.github+json');
  if (!outgoing.has('User-Agent')) outgoing.set('User-Agent', 'lxbot-github');
  if (body !== undefined && !outgoing.has('Content-Type'))
    outgoing.set('Content-Type', body instanceof Uint8Array ? 'application/octet-stream' : 'application/json');
  const json = outgoing.get('Content-Type')?.split(';')[0].trim().toLowerCase().endsWith('json');
  const response = await fetch(url, {
    method,
    headers: outgoing,
    body: json ? JSON.stringify(body) : body,
    redirect: url.startsWith(publicApi + '/') ? 'follow' : 'manual',
    signal: AbortSignal.timeout(method === 'GET' ? 15000 : 60000),
  });
  if (responseType === 'response') return response;
  if (!response.ok) {
    await response.body?.cancel();
    throw Object.assign(new Error(`GitHub HTTP ${response.status}`), { statusCode: response.status });
  }
  const text = await response.text();
  if (!text) return null;
  return response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text;
}

export function createClient(request = send, bridge = gateway) {
  async function bound() {
    if (!bridge) return false;
    const { grants } = await request(`${bridge}/_grants`);
    const grant = grants.find(entry => entry.name === 'github');
    if (grant && (grant.host !== 'api.github.com' || grant.port !== 443 ||
      grant.pathPrefix !== '/' || grant.scope !== 'global' || grant.injectKind !== 'header'))
      throw new Error('Unexpected GitHub grant');
    return Boolean(grant);
  }

  async function api(path, options) {
    if (!await bound()) throw new Error('GitHub account is not connected');
    return request(`${bridge}/g/github${path}`, options);
  }

  async function status() {
    if (!await bound()) return { authenticated: false };
    const { id, login } = await request(`${bridge}/g/github/user`);
    if (!Number.isSafeInteger(id) || !login) throw new Error('Invalid GitHub account response');
    return { authenticated: true, id, login };
  }

  const preview = rpc(
    (path, options) => request(`https://api.github.com${path}`, options),
    op => op.method === 'GET' && /^\/repos\/[^/?]+\/[^/?]+(?:[/?]|$)/.test(op.path),
  );
  return { ...rpc(api), status, public: preview };
}

export default {
  name: 'github_client',
  apply(ctx) {
    ctx.set('github', createClient());
  },
};
