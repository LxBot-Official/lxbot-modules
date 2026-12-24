'use strict';

const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const http = require('node:http');
const { createHash, randomUUID } = require('node:crypto');
const sharp = require('sharp');
sharp.concurrency(2);

const { extractFirstImageUrl, isAllowedImageOrigin } = require('./markdown.cjs');
const { h } = require('@lxbot/plugin-sdk');
const { renderCard: defaultRenderCard } = require('./render_card.js');

const ALLOWED_HOSTS = new Set(['github.com', 'www.github.com']);
const STANDALONE_URL_RE = /^<?https?:\/\/\S+>?$/i;
const DETAIL_BUTTON_LABEL = '查看详情';
const VALID_SLUG_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const VALID_NUMBER_RE = /^[1-9]\d{0,9}$/;
const VALID_SHA_RE = /^[0-9a-f]{7,40}$/i;

const RESERVED_OWNERS = new Set([
  'about', 'account', 'apps', 'blog', ' codespaces', 'codespaces', 'collections',
  'contact', 'copilot', 'customer-stories', 'dashboard', ' discussions', 'enterprise',
  'events', 'explore', 'features', 'gist', 'gists', 'github-copilot', 'issues',
  'join', 'login', 'logout', 'marketplace', 'new', 'nonprofit', 'notifications',
  'orgs', 'organizations', 'password_reset', 'pricing', 'pulls', 'readme',
  'search', 'security', 'session', 'settings', 'signup', 'site', 'sponsors',
  'stars', 'team', 'topics', 'trending', 'users', 'watching'
]);

function formatDateShort(dateStr) {
  if (!dateStr) return '';
  const d = new Date(dateStr);
  if (Number.isNaN(d.getTime())) return '';
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function fetchBuffer(url, { timeoutMs = 8000, maxBytes = 4 * 1024 * 1024, headers = {}, redirects = 4 } = {}) {
  return new Promise((resolve, reject) => {
    if (redirects < 0) return reject(new Error(`Too many redirects: ${url}`));
    let parsed;
    try {
      parsed = new URL(url);
    } catch (err) {
      return reject(err);
    }
    if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) {
      return reject(new Error(`Disallowed URL: ${url}`));
    }
    const client = parsed.protocol === 'https:' ? https : http;
    const req = client.get(url, {
      headers: {
        'User-Agent': 'lxbot-github-card/2.0',
        'Accept': '*/*',
        ...headers
      }
    }, res => {
      res.on('error', reject);
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const nextUrl = new URL(res.headers.location, url).toString();
        return resolve(fetchBuffer(nextUrl, { timeoutMs, maxBytes, headers, redirects: redirects - 1 }));
      }
      if (res.statusCode !== 200) {
        const chunks = [];
        res.on('data', c => { if (chunks.length < 4) chunks.push(c); });
        res.on('end', () => {
          const err = new Error(`HTTP ${res.statusCode} for ${url}`);
          err.statusCode = res.statusCode;
          err.bodySnippet = Buffer.concat(chunks).toString('utf8').slice(0, 300);
          reject(err);
        });
        return;
      }
      const chunks = [];
      let total = 0;
      res.on('data', chunk => {
        total += chunk.length;
        if (total > maxBytes) {
          res.destroy(new Error(`Response exceeds limit (${maxBytes} bytes): ${url}`));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Timeout after ${timeoutMs}ms: ${url}`));
    });
    req.on('error', reject);
  });
}

async function fetchGitHubJson(url, options = {}) {
  const buf = await fetchBuffer(url, {
    ...options,
    headers: {
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(options.headers || {})
    }
  });
  return JSON.parse(buf.toString('utf8'));
}

function extractGitHubUrl(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const findIn = str => {
    const re = /https?:\/\/[^\s<>"'`\]\[{}，。；！？、）)]+/gi;
    for (const m of str.matchAll(re)) {
      try {
        const cleaned = m[0].replace(/[),.;!?:]+$/, '');
        const u = new URL(cleaned);
        if (u.username || u.password || u.port) continue;
        if (!ALLOWED_HOSTS.has(u.hostname.toLowerCase())) continue;
        u.hostname = 'github.com';
        u.hash = '';
        return u.toString();
      } catch { /* ignore malformed */ }
    }
    return null;
  };

  const jump = text.match(/\bjump_url\s*[:=]\s*["']?(https?:\/\/[^\s<>"'\]\[{}，。]+)/i);
  return (jump && findIn(jump[1])) || findIn(text);
}

function parseGitHubTarget(rawUrl) {
  const normalized = extractGitHubUrl(rawUrl);
  if (!normalized) return null;
  const u = new URL(normalized);
  const segments = u.pathname.split('/').filter(Boolean).map(s => {
    try { return decodeURIComponent(s); } catch { return s; }
  });

  if (segments.length < 2) return null;
  const owner = segments[0];
  const repo = segments[1].replace(/\.git$/i, '');
  if (!owner || !repo) return null;
  if (RESERVED_OWNERS.has(owner.toLowerCase())) return null;
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(owner) || !/^[A-Za-z0-9_.-]{1,100}$/.test(repo)) {
    return null;
  }

  // Exact /:owner/:repo
  if (segments.length === 2) {
    return { type: 'repo', owner, repo, canonicalUrl: `https://github.com/${owner}/${repo}` };
  }

  const section = segments[2].toLowerCase();

  // /:owner/:repo/tree/:ref (branch root view -> repo card)
  if (section === 'tree' && segments.length === 4) {
    return { type: 'repo', owner, repo, canonicalUrl: `https://github.com/${owner}/${repo}` };
  }

  // Issue: /:owner/:repo/issues/:number
  if (section === 'issues' && segments[3] && /^[1-9]\d{0,9}$/.test(segments[3])) {
    const number = segments[3];
    return { type: 'issue', owner, repo, number, canonicalUrl: `https://github.com/${owner}/${repo}/issues/${number}` };
  }

  // Pull Request: /:owner/:repo/pull(s)/:number
  if ((section === 'pull' || section === 'pulls') && segments[3] && /^[1-9]\d{0,9}$/.test(segments[3])) {
    const number = segments[3];
    return { type: 'pr', owner, repo, number, canonicalUrl: `https://github.com/${owner}/${repo}/pull/${number}` };
  }

  // Release: /:owner/:repo/releases/tag/:tag or /releases/latest or /releases
  if (section === 'releases') {
    if (segments[3] === 'tag' && segments[4]) {
      const tag = segments.slice(4).join('/');
      return { type: 'release', owner, repo, tag, canonicalUrl: `https://github.com/${owner}/${repo}/releases/tag/${tag}` };
    }
    if (!segments[3] || segments[3] === 'latest') {
      return { type: 'release', owner, repo, tag: null, latest: true, canonicalUrl: `https://github.com/${owner}/${repo}/releases` };
    }
    return null;
  }

  // Commit: /:owner/:repo/commit(s)/:sha
  if ((section === 'commit' || section === 'commits') && segments[3] && /^[0-9a-f]{7,40}$/i.test(segments[3])) {
    const sha = segments[3].toLowerCase();
    return { type: 'commit', owner, repo, sha, canonicalUrl: `https://github.com/${owner}/${repo}/commit/${sha}` };
  }

  // Discussion: /:owner/:repo/discussions/:number
  if (section === 'discussions' && segments[3] && /^[1-9]\d{0,9}$/.test(segments[3])) {
    const number = segments[3];
    return { type: 'discussion', owner, repo, number, canonicalUrl: `https://github.com/${owner}/${repo}/discussions/${number}` };
  }

  return null;
}

function normalizeRepoPayload(data, languages = null) {
  const ownerObj = data.owner || {};
  const licenseId = data.license && data.license.spdx_id && data.license.spdx_id !== 'NOASSERTION'
    ? data.license.spdx_id
    : (data.license?.name && data.license.name !== 'Other' ? data.license.name : '');
  const [fallbackOwner = '', fallbackRepo = ''] = String(data.full_name || '').split('/');

  return {
    type: 'repo',
    owner: ownerObj.login || fallbackOwner,
    repo: data.name || fallbackRepo,
    isOrg: String(ownerObj.type || '').toLowerCase() === 'organization',
    avatarUrl: ownerObj.avatar_url || null,
    private: Boolean(data.private),
    archived: Boolean(data.archived),
    isTemplate: Boolean(data.is_template),
    fork: Boolean(data.fork),
    parentFullName: data.parent?.full_name || '',
    description: data.description || '',
    homepage: data.homepage || '',
    topics: Array.isArray(data.topics) ? data.topics : [],
    language: data.language || '',
    languages: languages && typeof languages === 'object' ? languages : null,
    stars: Number(data.stargazers_count) || 0,
    forks: Number(data.forks_count) || 0,
    openIssues: Number(data.open_issues_count) || 0,
    watchers: data.subscribers_count !== undefined ? Number(data.subscribers_count) : undefined,
    license: licenseId,
    updatedAt: formatDateShort(data.pushed_at || data.updated_at)
  };
}

function normalizeIssuePayload(data, owner, repo) {
  return {
    type: 'issue',
    owner,
    repo,
    number: String(data.number),
    title: data.title || 'Untitled Issue',
    state: String(data.state || 'open').toLowerCase(),
    stateReason: data.state_reason || null,
    author: data.user?.login || 'ghost',
    avatarUrl: data.user?.avatar_url || null,
    createdAt: formatDateShort(data.created_at),
    comments: Number(data.comments) || 0,
    labels: Array.isArray(data.labels) ? data.labels : [],
    milestone: data.milestone?.title || '',
    reactions: data.reactions || null,
    body: data.body || ''
  };
}

function normalizePrPayload(data, owner, repo) {
  const baseOwner = data.base?.repo?.owner?.login || owner;
  const headOwner = data.head?.repo?.owner?.login || data.user?.login || '';
  const baseRef = data.base?.ref || 'main';
  const rawHeadRef = data.head?.ref || 'head';
  const headRef = headOwner && headOwner.toLowerCase() !== baseOwner.toLowerCase()
    ? `${headOwner}:${rawHeadRef}`
    : rawHeadRef;

  const totalComments = (Number(data.comments) || 0) + (Number(data.review_comments) || 0);

  return {
    type: 'pr',
    owner,
    repo,
    number: String(data.number),
    title: data.title || 'Untitled Pull Request',
    state: String(data.state || 'open').toLowerCase(),
    draft: Boolean(data.draft),
    merged: Boolean(data.merged || data.merged_at),
    author: data.user?.login || 'ghost',
    avatarUrl: data.user?.avatar_url || null,
    createdAt: formatDateShort(data.merged_at || data.created_at),
    baseRef,
    headRef,
    commits: data.commits !== undefined ? Number(data.commits) : undefined,
    changedFiles: data.changed_files !== undefined ? Number(data.changed_files) : undefined,
    additions: data.additions !== undefined ? Number(data.additions) : undefined,
    deletions: data.deletions !== undefined ? Number(data.deletions) : undefined,
    comments: totalComments,
    labels: Array.isArray(data.labels) ? data.labels : [],
    body: data.body || ''
  };
}

function normalizeReleasePayload(data, owner, repo, { isLatest = false } = {}) {
  const assets = Array.isArray(data.assets) ? data.assets : [];
  const totalDownloads = assets.reduce((sum, a) => sum + (Number(a.download_count) || 0), 0);
  return {
    type: 'release',
    owner,
    repo,
    tagName: data.tag_name || '',
    title: data.name || data.tag_name || 'Release',
    prerelease: Boolean(data.prerelease),
    isLatest: Boolean(isLatest && !data.prerelease),
    author: data.author?.login || owner,
    avatarUrl: data.author?.avatar_url || null,
    publishedAt: formatDateShort(data.published_at || data.created_at),
    assetsCount: assets.length,
    totalDownloads,
    reactions: data.reactions || null,
    body: data.body || ''
  };
}

function normalizeCommitPayload(data, owner, repo) {
  const fullMsg = String(data.commit?.message || '').replace(/\r\n?/g, '\n').trim();
  const nlIdx = fullMsg.indexOf('\n');
  const title = nlIdx >= 0 ? fullMsg.slice(0, nlIdx).trim() : (fullMsg || 'Commit');
  const messageBody = nlIdx >= 0 ? fullMsg.slice(nlIdx + 1).trim() : '';
  const files = Array.isArray(data.files) ? data.files : [];

  return {
    type: 'commit',
    owner,
    repo,
    sha: data.sha || '',
    title,
    messageBody,
    author: data.author?.login || data.commit?.author?.name || 'Author',
    avatarUrl: data.author?.avatar_url || null,
    committedAt: formatDateShort(data.commit?.author?.date || data.commit?.committer?.date),
    verified: Boolean(data.commit?.verification?.verified),
    changedFiles: files.length,
    additions: Number(data.stats?.additions) || 0,
    deletions: Number(data.stats?.deletions) || 0,
    files: files.slice(0, 8).map(f => ({
      filename: f.filename,
      status: f.status,
      additions: Number(f.additions) || 0,
      deletions: Number(f.deletions) || 0
    }))
  };
}

function normalizeDiscussionPayload(data, owner, repo) {
  return {
    type: 'discussion',
    owner,
    repo,
    number: String(data.number),
    title: data.title || 'Discussion',
    category: data.category?.name || 'Discussion',
    answered: Boolean(data.answer_chosen_at),
    author: data.user?.login || 'ghost',
    avatarUrl: data.user?.avatar_url || null,
    createdAt: formatDateShort(data.created_at),
    upvotes: Number(data.upvote_count) || 0,
    comments: Number(data.comments) || 0,
    labels: Array.isArray(data.labels) ? data.labels : [],
    body: data.body || ''
  };
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseOpenGraphCard(html, target) {
  const getMeta = prop => {
    const re = new RegExp(`<meta[^>]+property=["']${prop}["'][^>]+content=["']([^"']*)["']`, 'i');
    const altRe = new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+property=["']${prop}["']`, 'i');
    const m = html.match(re) || html.match(altRe);
    return m ? decodeHtmlEntities(m[1]).trim() : '';
  };

  const ogTitle = getMeta('og:title');
  const ogDesc = getMeta('og:description');
  const avatarUrl = `https://github.com/${target.owner}.png?size=96`;

  if (target.type === 'issue' || target.type === 'pr' || target.type === 'discussion') {
    const cleanedTitle = ogTitle
      .replace(/\s*·\s*(?:Issue|Pull Request|Discussion)\s*#\d+.*$/i, '')
      .trim() || `${target.type.toUpperCase()} #${target.number}`;
    return {
      type: target.type,
      owner: target.owner,
      repo: target.repo,
      number: target.number,
      title: cleanedTitle,
      state: 'open',
      author: target.owner,
      avatarUrl,
      createdAt: '',
      comments: 0,
      labels: [],
      body: ogDesc
    };
  }

  if (target.type === 'commit') {
    const cleanedTitle = ogTitle.replace(/\s*·\s*[^·]+@[0-9a-f]+.*$/i, '').trim() || `Commit ${target.sha.slice(0, 7)}`;
    return {
      type: 'commit',
      owner: target.owner,
      repo: target.repo,
      sha: target.sha,
      title: cleanedTitle,
      messageBody: ogDesc,
      author: target.owner,
      avatarUrl,
      committedAt: '',
      verified: false,
      changedFiles: 0,
      additions: 0,
      deletions: 0,
      files: []
    };
  }

  const cleanRepoDesc = ogDesc.replace(new RegExp(`\\s*-\\s*${target.owner}/${target.repo}\\s*$`, 'i'), '').trim();
  return {
    type: 'repo',
    owner: target.owner,
    repo: target.repo,
    isOrg: false,
    avatarUrl,
    private: false,
    archived: false,
    isTemplate: false,
    fork: false,
    parentFullName: '',
    description: cleanRepoDesc || ogTitle,
    homepage: '',
    topics: [],
    language: '',
    languages: null,
    stars: 0,
    forks: 0,
    openIssues: 0,
    license: '',
    updatedAt: ''
  };
}

async function fetchCardData(target, { preview, requestJson = fetchGitHubJson, requestHtml = url => fetchBuffer(url).then(b => b.toString('utf8')) } = {}) {
  const base = `https://api.github.com/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}`;
  const read = (method, suffix, params) => preview
    ? preview.call(method, { owner: target.owner, repo: target.repo, ...params })
    : requestJson(base + suffix);
  const pull = () => read('pulls.get', `/pulls/${target.number}`, { pull_number: target.number });
  const latest = () => read('repos.get-latest-release', '/releases/latest');
  async function repository() {
    const [repoData, langData] = await Promise.all([
      read('repos.get', ''),
      read('repos.list-languages', '/languages').catch(() => null)
    ]);
    return normalizeRepoPayload(repoData, langData);
  }

  try {
    if (target.type === 'repo') return await repository();

    if (target.type === 'issue') {
      const issueData = await read('issues.get', `/issues/${target.number}`, { issue_number: target.number });
      if (issueData && issueData.pull_request) {
        const prData = await pull();
        return normalizePrPayload(prData, target.owner, target.repo);
      }
      return normalizeIssuePayload(issueData, target.owner, target.repo);
    }

    if (target.type === 'pr') {
      const prData = await pull();
      return normalizePrPayload(prData, target.owner, target.repo);
    }

    if (target.type === 'release') {
      if (target.tag) {
        const [relData, latestData] = await Promise.all([
          read('repos.get-release-by-tag', `/releases/tags/${encodeURIComponent(target.tag)}`, { tag: target.tag }),
          latest().catch(() => null)
        ]);
        const isLatest = Boolean(latestData && latestData.id && latestData.id === relData.id);
        return normalizeReleasePayload(relData, target.owner, target.repo, { isLatest });
      }
      try {
        const relData = await latest();
        return normalizeReleasePayload(relData, target.owner, target.repo, { isLatest: true });
      } catch (err) {
        if (err?.statusCode === 404) {
          return await repository();
        }
        throw err;
      }
    }

    if (target.type === 'commit') {
      const commitData = await read('repos.get-commit', `/commits/${target.sha}`, { ref: target.sha });
      return normalizeCommitPayload(commitData, target.owner, target.repo);
    }

    if (target.type === 'discussion') {
      const discData = await requestJson(`${base}/discussions/${target.number}`);
      return normalizeDiscussionPayload(discData, target.owner, target.repo);
    }
  } catch (err) {
    // Graceful OpenGraph HTML fallback on API rate-limit (403/429) or Discussions API unavailability
    if (err?.statusCode === 403 || err?.statusCode === 429 || (target.type === 'discussion' && err?.statusCode === 404)) {
      const html = await requestHtml(target.canonicalUrl);
      return parseOpenGraphCard(html, target);
    }
    throw err;
  }

  throw new Error(`Unsupported GitHub target type: ${target.type}`);
}

async function fetchImageDataUri(url, cacheDir, prefix, requestBuffer, { width = 96, height = 96, fit = 'cover' } = {}) {
  if (!url || !isAllowedImageOrigin(url)) return null;
  const hash = createHash('sha256').update(url).digest('hex').slice(0, 20);
  const cacheFile = path.join(cacheDir, `gh_${prefix}_${hash}.png`);

  try {
    if (fs.existsSync(cacheFile)) {
      const bytes = fs.readFileSync(cacheFile);
      return `data:image/png;base64,${bytes.toString('base64')}`;
    }
  } catch { /* ignore cache read error */ }

  try {
    const raw = await requestBuffer(url, { timeoutMs: 6000, maxBytes: 4 * 1024 * 1024 });
    const png = await sharp(raw, { limitInputPixels: 4096 * 4096 })
      .rotate()
      .resize({ width, height, fit, withoutEnlargement: true })
      .png()
      .toBuffer();
    try {
      fs.mkdirSync(cacheDir, { recursive: true });
      const tmp = `${cacheFile}.${randomUUID()}.tmp`;
      fs.writeFileSync(tmp, png);
      fs.renameSync(tmp, cacheFile);
    } catch { /* non-fatal if cache is read-only */ }
    return `data:image/png;base64,${png.toString('base64')}`;
  } catch {
    return null;
  }
}

async function hydrateCardAssets(card, { cacheDir = '/workspace/cache', requestBuffer = fetchBuffer } = {}) {
  const firstImageUrl = card.body ? extractFirstImageUrl(card.body) : null;
  const [avatarDataUri, firstImageDataUri] = await Promise.all([
    card.avatarUrl
      ? fetchImageDataUri(card.avatarUrl, cacheDir, 'avatar', requestBuffer, { width: 96, height: 96, fit: 'cover' })
      : Promise.resolve(null),
    firstImageUrl
      ? fetchImageDataUri(firstImageUrl, cacheDir, 'bodyimg', requestBuffer, { width: 960, height: 480, fit: 'inside' })
      : Promise.resolve(null)
  ]);

  card.avatarDataUri = avatarDataUri;
  card.firstImageUrl = firstImageUrl;
  card.firstImageDataUri = firstImageDataUri;
  return card;
}

function isValidSlug(value) {
  return typeof value === 'string' && value !== '.' && value !== '..' && VALID_SLUG_RE.test(value);
}

function encodeReleaseTagPath(tag) {
  if (typeof tag !== 'string') return '';
  const trimmed = tag.trim();
  if (!trimmed) return '';
  const segments = trimmed.split('/');
  if (!segments.length || segments.some(seg => !seg || seg === '.' || seg === '..')) {
    return '';
  }
  return segments.map(seg => encodeURIComponent(seg)).join('/');
}

function resolveCardUrl(card, target) {
  const owner = isValidSlug(card?.owner) ? card.owner : target.owner;
  const repo = isValidSlug(card?.repo) ? card.repo : target.repo;
  const repoUrl = `https://github.com/${owner}/${repo}`;

  switch (card?.type) {
    case 'repo': {
      if (target.type === 'release' && target.tag) {
        const encodedTag = encodeReleaseTagPath(target.tag);
        if (encodedTag) return `${repoUrl}/releases/tag/${encodedTag}`;
      }
      return repoUrl;
    }
    case 'issue': {
      const number = VALID_NUMBER_RE.test(String(card.number || '')) ? String(card.number) : target.number;
      return number ? `${repoUrl}/issues/${number}` : target.canonicalUrl;
    }
    case 'pr': {
      const number = VALID_NUMBER_RE.test(String(card.number || '')) ? String(card.number) : target.number;
      return number ? `${repoUrl}/pull/${number}` : target.canonicalUrl;
    }
    case 'release': {
      const tag = (typeof card.tagName === 'string' && card.tagName.trim()) ? card.tagName.trim() : target.tag;
      const encodedTag = encodeReleaseTagPath(tag);
      return encodedTag ? `${repoUrl}/releases/tag/${encodedTag}` : `${repoUrl}/releases`;
    }
    case 'commit': {
      const sha = VALID_SHA_RE.test(String(card.sha || '')) ? String(card.sha).toLowerCase() : target.sha;
      return sha ? `${repoUrl}/commit/${sha}` : target.canonicalUrl;
    }
    case 'discussion': {
      const number = VALID_NUMBER_RE.test(String(card.number || '')) ? String(card.number) : target.number;
      return number ? `${repoUrl}/discussions/${number}` : target.canonicalUrl;
    }
    default:
      return target.canonicalUrl;
  }
}

function buildCardMessage(result, fallbackUrl = '') {
  if (!result || result.type !== 'image' || !result.path) return undefined;
  const detailUrl = result.url || fallbackUrl;
  return detailUrl
    ? [h.image(result.path), h.link(DETAIL_BUTTON_LABEL, detailUrl)]
    : h.image(result.path);
}

async function generateCard(input, {
  preview,
  requestJson = fetchGitHubJson,
  requestBuffer = fetchBuffer,
  requestHtml,
  renderCard = defaultRenderCard,
  cacheDir = '/workspace/cache',
  outDir = '/workspace/out'
} = {}) {
  if (!input || (typeof input.url !== 'string' && typeof input.text !== 'string')) {
    throw new Error('Plugin input requires url or text');
  }

  const extracted = extractGitHubUrl(input.text) || extractGitHubUrl(input.url);
  if (!extracted) {
    throw new Error('Plugin input requires url or text containing a valid GitHub link');
  }

  const target = parseGitHubTarget(extracted);
  if (!target) {
    // Non-card GitHub navigation pages (e.g. /login, /trending, /settings) stay silent
    return { type: 'none' };
  }

  const htmlFetcher = requestHtml || (url => requestBuffer(url, { timeoutMs: 8000 }).then(b => b.toString('utf8')));
  const card = await fetchCardData(target, { preview, requestJson, requestHtml: htmlFetcher });
  await hydrateCardAssets(card, { cacheDir, requestBuffer });

  const { png, width, height } = await renderCard(card);
  fs.mkdirSync(outDir, { recursive: true });
  const keyHash = createHash('sha256').update(target.canonicalUrl).digest('hex').slice(0, 10);
  const outPath = path.join(outDir, `github_card_${card.type}_${keyHash}.png`);
  fs.writeFileSync(outPath, png);

  const url = resolveCardUrl(card, target);
  return { type: 'image', path: outPath, url, card, width, height };
}

function shouldPassthrough(session, text) {
  const isStandalone = STANDALONE_URL_RE.test(text) || Boolean(session.nativeShare);
  const hasExtraParts =
    (session.images && session.images.length > 0) ||
    (session.files && session.files.length > 0) ||
    (Array.isArray(session.mentions) && session.mentions.some(m => !m.self));
  return (session.scene === 'group' && Boolean(session.mentionsSelf)) || !isStandalone || hasExtraParts;
}

function apply(ctx, config = {}) {
  ctx.middleware(async (session, next) => {
    if (session.replyTo) return next();
    const text = (session.content || '').trim();
    if (!text || text.startsWith('/')) return next();

    const extracted = extractGitHubUrl(text);
    if (!extracted) return next();

    const target = parseGitHubTarget(extracted);
    if (!target) return next();

    const run = async () => {
      const result = await generateCard({ url: extracted }, { preview: ctx.github?.public, ...config });
      return buildCardMessage(result, target.canonicalUrl);
    };

    if (shouldPassthrough(session, text)) {
      session.background(() => run());
      return next();
    }

    session.consume();
    return run();
  });
}

module.exports = {
  name: 'github_card',
  inject: { github: { required: false } },
  apply,
  generateCard,
  resolveCardUrl,
  buildCardMessage,
  DETAIL_BUTTON_LABEL,
  shouldPassthrough,
  extractGitHubUrl,
  parseGitHubTarget,
  formatDateShort,
  normalizeRepoPayload,
  normalizeIssuePayload,
  normalizePrPayload,
  normalizeReleasePayload,
  normalizeCommitPayload,
  normalizeDiscussionPayload,
  parseOpenGraphCard,
  fetchCardData,
  hydrateCardAssets
};
