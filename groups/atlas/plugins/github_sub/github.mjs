export const types = ['release', 'commit', 'pr', 'issue'];
const endpoints = { release: 'releases', commit: 'commits', pr: 'pulls', issue: 'issues' };
const labels = { release: 'Release', commit: 'Commit', pr: 'PR', issue: 'Issue' };
const pageSize = 30;

export class Notice extends Error {}
class Missing extends Notice {}
export function hint(error) {
  return error instanceof Notice ? error.message : 'GitHub 暂时无法访问，请稍后再试。';
}

export function parseRepo(value = '') {
  const match = /^(?:(?:https?:\/\/)?(?:www\.)?github\.com\/)?([a-z0-9][a-z0-9-]{0,38})\/([a-z0-9_.-]{1,104})\/?(?:[?#]\S*)?$/i.exec(value);
  const repo = match?.[2].replace(/\.git$/i, '');
  if (!repo || repo.length > 100 || /^\.{1,2}$/.test(repo)) {
    throw new Notice('请填写 owner/repo 或 GitHub 仓库网址。');
  }
  return `${match[1]}/${repo}`;
}

export function parseEvents(value = 'release,commit') {
  const text = value.toLowerCase();
  if (text === 'all') return [...types];
  const selected = new Set(text.split(/\s*[,，]\s*/));
  if ([...selected].some(key => !types.includes(key))) {
    throw new Notice('事件可选 release、commit、pr、issue，多项用逗号分隔，全部用 all。');
  }
  return types.filter(key => selected.has(key));
}

export function supportsWebhook(type) {
  return type === 'commit' || type === 'release';
}

// Webhooks are hints. Only the public API can supply notification content or advance a cursor.
export function webhookEvent(body) {
  const repo = body?.repository;
  if (repo?.private !== false || (repo.visibility && repo.visibility !== 'public')) return;
  if (typeof repo.full_name !== 'string') return;
  if (body.action === 'published' && body.release?.draft === false &&
      Number.isSafeInteger(body.release.id) && body.release.id > 0) {
    return { type: 'release', releaseId: body.release.id };
  }
  if (typeof repo.default_branch === 'string' && repo.default_branch && body.ref === `refs/heads/${repo.default_branch}` &&
      body.deleted === false && typeof body.after === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(body.after)) return { type: 'commit', after: body.after.toLowerCase() };
}

// Only public, anonymous GETs can supply data. Signed HEAD requests are
// conditional validators for already verified repositories. Their ETags are
// different from anonymous ones, but a 304 costs no primary quota on GitHub.
export function publicReader(ctx) {
  let blockedUntil = 0;
  let retryHeadAt = 0;
  return async function read(path, query = {}, etag) {
    if (Date.now() < blockedUntil) throw new Notice('GitHub 请求已限流，请稍后再试。');
    const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'lxbot-github-sub' };
    let validator = null;
    // Only pair a new authenticated validator with a fresh public response.
    // A public 304 can lag behind a changed HEAD during webhook delivery.
    if (query.page === 1 && ctx.github?.call && Date.now() >= retryHeadAt) {
      try {
        const probe = { ...headers };
        if (etag?.validator) probe['If-None-Match'] = etag.validator;
        const head = await ctx.github.call(`HEAD ${path}`, { headers: probe, query, responseType: 'response' });
        if (head.status === 304 && etag?.validator) return { unchanged: true };
        if (head.ok) validator = head.headers.get('etag');
        if ([401, 403, 429].includes(head.status)) {
          const wait = Number(head.headers.get('retry-after')) || 600;
          retryHeadAt = Date.now() + wait * 1000;
        }
      } catch { retryHeadAt = Date.now() + 600000; }
    }
    if (etag?.public) headers['If-None-Match'] = etag.public;
    const api = ctx.github?.public;
    const response = api
      ? await api.call(`GET ${path}`, { query, headers, responseType: 'response' })
      : await fetch(`https://api.github.com${path}?${new URLSearchParams(query)}`, {
          headers, signal: AbortSignal.timeout(15000), redirect: 'error',
        });
    const { status } = response;
    if (status === 304 && etag?.public) return { unchanged: true };
    if (status === 409 && path.endsWith('/commits')) {
      const error = await response.json();
      if (/empty/i.test(error?.message)) return { data: [], etag: null };
      throw new Notice('暂时无法读取该仓库的提交记录。');
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (status === 404) throw new Missing('未找到公开仓库或对应内容，请核对仓库名和可见性。');
      if (status === 403 || status === 429) {
        const seconds = Number(response.headers.get('retry-after'));
        const exhausted = response.headers.get('x-ratelimit-remaining') === '0';
        if (seconds || exhausted || status === 429) {
          const reset = exhausted ? Number(response.headers.get('x-ratelimit-reset')) * 1000 : 0;
          blockedUntil = Math.max(blockedUntil, reset || 0, Date.now() + (seconds || 60) * 1000);
          throw new Notice('GitHub 请求已限流，请稍后再试。');
        }
        throw new Notice('GitHub 拒绝访问，请确认仓库公开或稍后再试。');
      }
      throw new Notice(`GitHub 请求失败（HTTP ${status}），请稍后再试。`);
    }
    return {
      data: await response.json(), etag: { public: response.headers.get('etag'), validator },
      more: /rel="next"/.test(response.headers.get('link') || ''),
    };
  };
}

function short(value) {
  const line = String(value ?? '').split(/[\r\n]/, 1)[0]
    .replace(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/@/g, '＠').trim();
  const chars = Array.from(line);
  return chars.length > 70 ? chars.slice(0, 69).join('') + '…' : line;
}

function item(type, row) {
  if (type === 'commit' && /^[\da-f]{7,64}$/i.test(row.sha)) {
    return { id: row.sha, title: `${row.sha.slice(0, 7)} ${short(row.commit?.message)}`, path: `commit/${row.sha}` };
  }
  if (type === 'release' && row.id && row.tag_name) {
    const name = row.name && row.name !== row.tag_name ? ` ${row.name}` : '';
    return { id: row.id, title: short(row.tag_name + name), path: `releases/tag/${encodeURIComponent(row.tag_name)}`,
      time: Date.parse(row.published_at) || 0 };
  }
  if ((type === 'pr' || type === 'issue') && Number.isSafeInteger(row.number)) {
    return { id: row.number, title: `#${row.number} ${short(row.title)}`,
      skip: type === 'issue' && Boolean(row.pull_request), path: `${type === 'pr' ? 'pull' : 'issues'}/${row.number}` };
  }
  throw new Notice('GitHub 返回的动态格式异常，已保留原记录。');
}

const maxRechecks = 2;

// Exhausted IDs remain available for an explicit check. One unavailable
// release must not block other queued publications.
export function nextReleaseRetry(cursor) {
  return cursor.retry?.find(id => (cursor.attempts?.[id] ?? 0) < maxRechecks);
}

// The public API may lag a signed event. Carry retry state across feed
// replacements and only settle it after the chat delivery is known.
export function trackRecheck(type, before, cursor, webhook, error) {
  if (type === 'commit') {
    const after = webhook?.after ?? before.pendingPush?.after;
    if (!after) return;
    const remaining = webhook ? maxRechecks : before.pendingPush.remaining - 1;
    if (remaining && (error || !cursor.ids.includes(after))) cursor.pendingPush = { after, remaining };
    else delete cursor.pendingPush;
    return;
  }
  if (type !== 'release') return;
  if (webhook && error) {
    const retry = cursor.retry ??= [];
    if (!retry.includes(webhook.releaseId)) retry.push(webhook.releaseId);
  }
  const attempted = nextReleaseRetry(before);
  const attempts = {};
  for (const id of cursor.retry ?? []) {
    if (id === webhook?.releaseId) continue;
    const count = before.attempts?.[id] ?? 0;
    if (!webhook && id === attempted && error) attempts[id] = count + 1;
    else if (count) attempts[id] = count;
  }
  if (Object.keys(attempts).length) cursor.attempts = attempts;
  else delete cursor.attempts;
}

export async function scan(read, name, type, cursor, etag, deadline, releaseId) {
  if (parseRepo(name) !== name || !types.includes(type)) throw new Notice('请检查订阅记录。');
  const path = `/repos/${name}/${endpoints[type]}`;
  const feed = releaseId ? null : await scanFeed(read, path, type, cursor, etag, deadline);
  if (type !== 'release' || !cursor) return feed;

  // A draft can be published far behind page one. Retry one failed delivery
  // per check even if the feed returned 304, independently of its watermark.
  const retry = cursor.retry ?? [];
  const id = releaseId ?? nextReleaseRetry(cursor) ?? retry[0];
  if (id === undefined) return feed;
  const next = { ...(feed?.cursor ?? cursor) };
  const updates = feed?.updates ?? [];
  // Seeing a row on page one does not mean it passed the publication watermark.
  const notified = next.notified ?? cursor.ids;
  const known = new Set([...notified, ...updates.map(row => row.id)]);
  const remaining = retry.filter(value => value !== id && !known.has(value));
  let error;
  if (!known.has(id)) {
    try {
      if (!Number.isSafeInteger(id) || id <= 0) throw new Notice('请检查订阅记录。');
      const { data } = await read(`${path}/${id}`);
      if (data?.id !== id || data.draft !== false)
        throw new Notice('暂时无法核实公开发布记录。');
      const row = item('release', data);
      if (!row.time) throw new Notice('暂时无法核实发布时间。');
      next.since = cursor.since ?? cursor.published;
      if (row.time >= next.since) {
        updates.push(row);
        updates.sort((a, b) => b.time - a.time);
        next.notified = [...notified, id].slice(-pageSize);
      }
    } catch (cause) {
      if (releaseId) throw cause;
      // Rotate failed lookups behind other releases, dropping unavailable public records.
      if (!(cause instanceof Missing)) remaining.push(id);
      error = '补发时未能核实发布记录。' + hint(cause);
    }
  }
  if (remaining.length) next.retry = remaining;
  else delete next.retry;
  return { ...feed, cursor: next, etag: feed ? feed.etag : etag, updates, error };
}

// Keep the first page of IDs so deleting a release or reverting a branch does
// not turn old entries into updates. Only page one owns a conditional header.
async function scanFeed(read, path, type, cursor, etag, deadline) {
  const query = { per_page: pageSize };
  if (type === 'issue' || type === 'pr') Object.assign(query, { state: 'all', sort: 'created', direction: 'desc' });
  const known = new Set(cursor?.ids);
  const fresh = new Map();
  let head, next, tag, truncated = false;
  for (let page = 1; ; page++) {
    if (Date.now() > deadline) throw new Notice('此次检查超时，将在下次继续。');
    const response = await read(path, { ...query, page }, page === 1 ? etag : undefined);
    if (response.unchanged) return null;
    if (!Array.isArray(response.data)) throw new Notice('GitHub 暂时无法提供动态。');
    const rows = response.data.filter(row => !row.draft || type !== 'release').map(row => item(type, row));
    if (page === 1) {
      head = rows[0];
      tag = response.etag;
      next = { ids: rows.map(row => row.id) };
      if (type === 'release') {
        // The API can list an older draft at its original creation position.
        head = rows.reduce((latest, row) => row.time > latest.time ? row : latest, head);
        next.published = Math.max(cursor?.published || 0, head?.time || 0);
        next.since = cursor?.since ?? cursor?.published ?? next.published;
        next.notified = cursor?.notified ?? cursor?.ids ?? next.ids;
      }
      if (type === 'issue' || type === 'pr') next.number = Math.max(cursor?.number || 0, ...next.ids);
      if (!cursor) break;
    }
    let found = false;
    for (const row of rows) {
      if (known.has(row.id) || (cursor.number != null && row.id <= cursor.number)) {
        found = true;
        if (type === 'commit') break;
        continue;
      }
      if (type === 'release' && (row.time ? row.time < cursor.published : found)) continue;
      if (cursor.notified?.includes(row.id)) continue;
      // /issues includes pull requests. They still advance the issue watermark.
      if (!row.skip) fresh.set(row.id, row);
    }
    if (found || !response.more) break;
    if (Date.now() >= deadline - 15000) {
      truncated = true;
      break;
    }
  }
  const updates = [...fresh.values()];
  if (type === 'release') {
    updates.sort((a, b) => b.time - a.time);
    next.notified = [...next.notified, ...updates.map(row => row.id)].slice(-pageSize);
  }
  return { cursor: next, etag: tag, head, updates, truncated };
}

export async function subscribe(read, state, input, events, deadline) {
  const { data } = await read(`/repos/${input}`);
  if (data?.private !== false || (data.visibility && data.visibility !== 'public')) {
    throw new Notice('仅支持 GitHub 公开仓库。');
  }
  const name = parseRepo(data.full_name);
  const key = name.toLowerCase();
  const old = state.repos[key];
  const repo = { name, id: data.id, ownerId: data.owner?.id, events, cursors: {}, etags: {}, lastCheckedAt: old?.lastCheckedAt ?? new Date().toISOString() };
  if (state.installations?.[key] && state.installations[key].repoId !== data.id) delete state.installations[key];
  const summary = {};
  await Promise.all([...new Set(['release', 'commit', ...events])].map(async type => {
    const retained = events.includes(type) && old?.events.includes(type);
    if (!retained || type === 'release' || type === 'commit') {
      try {
        const result = await scan(read, name, type, null, null, deadline);
        summary[type] = result.head?.title || '暂无';
        if (!retained && events.includes(type)) {
          repo.cursors[type] = result.cursor;
          repo.etags[type] = result.etag;
        }
      } catch (error) {
        if (!retained && events.includes(type)) throw error;
        summary[type] = '暂时无法获取';
      }
    }
    // Changing the event set must not silently acknowledge a pending update.
    if (retained) {
      repo.cursors[type] = old.cursors[type];
      repo.etags[type] = old.etags[type];
    }
  }));
  if (!old) state.lastCheckedAt = repo.lastCheckedAt = new Date().toISOString();
  state.repos[key] = repo;
  const reply = `${old ? '已更新订阅' : '已订阅'} ${name}（${events.join(', ')}）\n最新 Release  ${summary.release}\n最新 Commit  ${summary.commit}`;
  return { key, reply };
}

export function render(name, changes) {
  const lines = [`GitHub · ${name}`];
  for (const [type, { updates, truncated }] of changes) {
    if (!updates.length) continue;
    lines.push(labels[type]);
    for (const row of updates.slice(0, 5)) lines.push(`• ${row.title}\nhttps://github.com/${name}/${row.path}`);
    if (truncated) lines.push(`至少 ${updates.length} 条，检查超时，未统计全部。`);
    else if (updates.length > 5) lines.push(`等共 ${updates.length} 条`);
  }
  return lines.length > 1 ? lines.join('\n') : '';
}
