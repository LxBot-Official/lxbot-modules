const publicApi = 'https://api.github.com/repos';
const gateway = process.env.LXBOT_SECRET_GATEWAY;

function identifier(value) {
  if (typeof value !== 'string' || !/^[\w.-]+$/.test(value) || value === '.' || value === '..')
    throw new TypeError('Invalid GitHub repository or owner');
  return value;
}

function positive(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError('Expected a positive integer');
  return value;
}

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

  async function get(url) {
    const parsed = new URL(url);
    if (!url.startsWith(publicApi + '/') || parsed.href !== url || parsed.hash)
      throw new TypeError('Invalid GitHub repository URL');
    const [, , owner, repo, ...parts] = parsed.pathname.split('/');
    identifier(owner);
    identifier(repo);
    const resource = parts.join('/') + parsed.search;
    if (resource && resource !== 'languages' && resource !== 'releases/latest' &&
        !/^(issues|pulls)(\/\d+|\?page=\d+)$/.test(resource) &&
        !/^discussions\/\d+$/.test(resource) && !/^commits\/[a-f0-9]+$/i.test(resource) &&
        !/^releases\/tags\/[^/?#]+$/.test(resource))
      throw new TypeError('Invalid GitHub resource');
    return request(url);
  }
  const root = (owner, repo) => `${publicApi}/${identifier(owner)}/${identifier(repo)}`;
  return {
    status,
    api,
    get,
    repo: (owner, repo) => get(root(owner, repo)),
    issues: (owner, repo, page = 1) => get(`${root(owner, repo)}/issues?page=${positive(page)}`),
    pulls: (owner, repo, page = 1) => get(`${root(owner, repo)}/pulls?page=${positive(page)}`),
    issue: (owner, repo, number) => get(`${root(owner, repo)}/issues/${positive(number)}`),
    pull: (owner, repo, number) => get(`${root(owner, repo)}/pulls/${positive(number)}`),
    release(owner, repo, tag) {
      if (tag !== undefined && (typeof tag !== 'string' || !tag)) throw new TypeError('Expected a tag');
      return get(`${root(owner, repo)}/releases/${tag === undefined ? 'latest' : 'tags/' + encodeURIComponent(tag)}`);
    },
  };
}

export default {
  name: 'github_client',
  apply(ctx) {
    ctx.set('github', createClient());
  },
};
