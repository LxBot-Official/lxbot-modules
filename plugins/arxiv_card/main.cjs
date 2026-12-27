'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const { h } = require('@lxbot/plugin-sdk');
const { render } = require('./render.cjs');

const ORIGIN = 'https://arxiv.org/abs/';
const MAX_BYTES = 1024 * 1024;
// New numeric IDs and pre-2007 archive/YYMMNNN IDs, with an optional explicit revision.
const ID = /^((?:\d{2}(?:0[1-9]|1[0-2])\.\d{4,5}|[a-z][a-z-]{0,23}\/\d{2}(?:0[1-9]|1[0-2])\d{3}))(v[1-9]\d{0,3})?$/;

function target(text) {
  if (!text || text.length > 8192 || text.startsWith('/')) return null;
  const links = /(?:^|[\s<([{（【「“‘：，。；！？、"'])(?:https?:\/\/)?(?:www\.)?arxiv\.org\/(?:abs|pdf)\/([^\s<>"'`\[\]{}，。；！？、）)】」”’]+)/gi;
  for (const match of text.matchAll(links)) {
    const raw = match[1].split(/[?#]/, 1)[0].replace(/[,.;!?:]+$/, '').replace(/\/$/, '').replace(/\.pdf$/i, '');
    if (ID.test(raw)) return raw;
  }
  return null;
}

async function requestPage(id, request = fetch) {
  if (!ID.test(id)) throw new Error('Invalid arXiv ID');
  const response = await request(ORIGIN + id, {
    redirect: 'error', signal: AbortSignal.timeout(4600),
    headers: { Accept: 'text/html', 'User-Agent': 'lxbot-arxiv-card/1.0 (+https://github.com/LxBot-Official/lxbot-modules)' }
  });
  if (response.status !== 200 || !/^text\/html(?:;|$)/i.test(response.headers.get('content-type')) ||
      Number(response.headers.get('content-length')) > MAX_BYTES) {
    await response.body?.cancel();
    throw new Error('Invalid arXiv response');
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > MAX_BYTES) throw new Error('Oversized arXiv page');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function parse(html, id) {
  const data = await new Promise((resolve, reject) => {
    const proc = execFile('python3', ['-I', path.join(__dirname, 'parse.py')],
      { timeout: 1100, maxBuffer: 65536 }, (err, out) => err ? reject(err) : resolve(out));
    proc.stdin.on('error', reject);
    proc.stdin.end(html);
  });
  const paper = JSON.parse(data);
  const requested = ID.exec(id);
  const canonical = paper.url?.startsWith(ORIGIN) ? ID.exec(paper.url.slice(ORIGIN.length)) : null;
  // Never substitute the latest paper for a requested historical revision.
  if (!requested || !canonical || canonical[1] !== requested[1] || paper.id !== requested[1] ||
      (requested[2] && canonical[2] !== requested[2]) || !paper.title || !paper.abstract || !paper.total) {
    throw new Error('Mismatched or incomplete arXiv metadata');
  }
  paper.id = canonical[0];
  paper.url = ORIGIN + paper.id;
  return paper;
}

async function generate(id, { request = fetch, outDir = '/workspace/out' } = {}) {
  const paper = await parse(await requestPage(id, request), id);
  const png = await render(paper);
  const key = createHash('sha256').update(paper.id).digest('hex').slice(0, 20);
  const file = path.join(outDir, `arxiv_card_${key}.png`);
  await fs.mkdir(outDir, { recursive: true });
  await fs.writeFile(file, png);
  return { paper, file };
}

function apply(ctx, config = {}) {
  const now = config.now || Date.now;
  const recent = new Map();
  let busy = false;
  let nextAllowed = 0;

  async function preview(id) {
    let timer;
    try {
      // Stay below the middleware decision deadline; only consume after the PNG exists.
      const result = await Promise.race([
        generate(id, config),
        new Promise(resolve => { timer = setTimeout(resolve, 7600); })
      ]);
      if (!result || recent.has(result.paper.id)) return;
      const expires = now() + 60000;
      recent.set(id, expires);
      recent.set(result.paper.id, expires);
      return [h.image(result.file), h.link('查看论文', result.paper.url)];
    } catch {
      // An unavailable paper, rate limit page, or render error is not a chat error.
    } finally {
      clearTimeout(timer);
      busy = false;
    }
  }

  ctx.middleware(async (session, next) => {
    if (session.replyTo) return next();
    const text = (session.content || '').trim();
    const id = target(text);
    if (!id) return next();
    const time = now();
    for (const [key, expires] of recent) if (expires <= time) recent.delete(key);
    if (busy || time < nextAllowed || recent.has(id)) return next();
    busy = true;
    nextAllowed = time + 3000;
    const standalone = /^<?(?:https?:\/\/)?(?:www\.)?arxiv\.org\/(?:abs|pdf)\/[a-z0-9.\/-]+(?:[?#][^\s<>，。；！？、）】」”’]*)?>?$/i.test(text) || session.nativeShare;
    if (!standalone || (session.scene === 'group' && session.mentionsSelf) || session.images?.length ||
        session.files?.length || session.mentions?.some(m => !m.self)) {
      session.background(() => preview(id));
      return next();
    }
    const message = await preview(id);
    if (!message) return next();
    session.consume();
    return message;
  });
}

module.exports = { name: 'arxiv_card', apply, target, requestPage, parse, generate };
