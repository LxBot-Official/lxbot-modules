'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { h } = require('@lxbot/plugin-sdk');
const { MAX_BYTES, GifError, checkRate, transform } = require('./gif.cjs');

const USAGE = '请引用或附带 GIF 动图，发送「倍速4」「倍速 0.5」或「/倍速 4」。\n可用 0.1～10 倍。「加速」是 2 倍，「减速」是 0.5 倍。';
const RATE = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*(?:倍|[xX×])?$/u;
const OUTPUT = '/workspace/out/gif-speed';

function matchMessage(text) {
  if (typeof text !== 'string' || text.length > 96) return null;
  const s = text.trim().normalize('NFKC');
  if (s === '倍速') return 1;
  if (s === '加速') return 2;
  if (s === '减速') return 0.5;
  if (!s.startsWith('倍速')) return null;
  const match = RATE.exec(s.slice(2).trim());
  return match ? Number(match[1]) : null;
}

function isGif(item) {
  return item.mimeType?.split(';')[0].toLowerCase() === 'image/gif' ||
    /\.gif$/i.test(item.name ?? '') || /\.gif$/i.test(item.path ?? '');
}

function attachment(session) {
  // Quoted attachments are in the same arrays as direct ones. replyTo.text is
  // chat content and is never interpreted as a path or part of the command.
  const files = session.files.filter(f => (!f.kind || f.kind === 'file') && isGif(f));
  const items = [...session.images, ...files].filter(f => typeof f?.path === 'string' && f.path);
  return items.find(f => !f.quoted && isGif(f)) ?? items.find(isGif) ??
    items.find(f => !f.quoted) ?? items[0];
}

async function readAttachment(item, signal) {
  try {
    const stat = await fs.stat(item.path);
    if (!stat.isFile() || !stat.size) throw new GifError('无法读取这张图片，请重新发送 GIF 原图。');
    if (stat.size > MAX_BYTES) throw new GifError('GIF 过大，请用不超过 12 MiB 的文件。');
    return await fs.readFile(item.path, { signal });
  } catch (err) {
    if (err instanceof GifError || signal?.aborted) throw err;
    throw new GifError('找不到原图，可能已过期。请重新发送 GIF。');
  }
}

// Limit the storage used by this plugin without deleting a recent upload that
// the chat service may still be delivering. Only clean up our own filenames.
async function prune(dir) {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const names = (await fs.readdir(dir)).filter(n => /^speed-[a-f0-9-]{36}\.gif$/.test(n));
  for (const name of names) {
    const file = path.join(dir, name);
    if ((await fs.stat(file)).mtimeMs < cutoff) await fs.unlink(file);
  }
}

function registerSpeed(ctx, config = {}) {
  const outDir = config.outDir ?? OUTPUT;
  let working = false, nextPrune = 0;
  async function run(session, rate, item) {
    if (rate === null) return USAGE;
    try { checkRate(rate); } catch (err) { return err.message; }
    if (!item) return USAGE;
    if (working) return '上一张 GIF 还在处理，稍后再试。';
    working = true;
    let output;
    try {
      const input = await readAttachment(item, session.signal);
      const result = await transform(input, rate, session.signal);
      if (result.length > MAX_BYTES) throw new GifError('成品超过 12 MiB，请缩小或裁短 GIF 后重试。');
      await fs.mkdir(outDir, { recursive: true });
      if (Date.now() >= nextPrune) {
        nextPrune = Date.now() + 60 * 60 * 1000;
        await prune(outDir).catch(() => {});
      }
      output = path.join(outDir, `speed-${randomUUID()}.gif`);
      await fs.writeFile(output, result, { flag: 'wx', signal: session.signal });
      return h.image(output);
    } catch (err) {
      if (output && err.code !== 'EEXIST') await fs.unlink(output).catch(() => {});
      if (session.signal?.aborted) throw err;
      if (err instanceof GifError) return err.message;
      ctx.logger('gif_speed').error('GIF processing failed', err);
      return '动图处理失败，请稍后重试或换一张小些的 GIF。';
    } finally {
      working = false;
    }
  }

  ctx.command('倍速 [rate:text]', '调整 GIF 动图播放倍速', { permission: 'all' })
    .usage('/倍速 4')
    .action(({ session }, raw) => {
      const match = RATE.exec((raw ?? '').trim().normalize('NFKC'));
      return run(session, match ? Number(match[1]) : raw ? null : 1, attachment(session));
    });

  return function speedShortcut(session) {
    if (session.nativeShare) return null;
    const rate = matchMessage(session.content);
    if (rate === null) return null;
    const item = attachment(session);
    if (!item) return null;
    session.consume();
    return run(session, rate, item);
  };
}

module.exports = { registerSpeed };
