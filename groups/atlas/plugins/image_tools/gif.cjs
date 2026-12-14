'use strict';
const sharp = require('sharp');

const MAX_BYTES = 12 * 1024 * 1024;
const MAX_PIXELS = 48_000_000;
const MIN_TICKS = 2; // Units of 10 ms. Some players inflate a 0 or 1 tick delay to 100 ms.
const RANGE = '请用 0.1 到 10 之间的倍数，例如「倍速4」或「倍速0.5」。';
class GifError extends Error {}
const damaged = () => new GifError('GIF 数据损坏或不完整，请重新发送原图。');

function checkRate(rate) {
  if (!Number.isFinite(rate) || rate < 0.1 || rate > 10) throw new GifError(RANGE);
}

// Walk real block boundaries. A compressed image or a comment may itself contain
// bytes resembling a graphics control extension or a NETSCAPE loop marker.
function inspect(data, maxFrames = 500) {
  if (data.length > MAX_BYTES) throw new GifError('GIF 过大，请用不超过 12 MiB 的文件。');
  if (!/^GIF8[79]a$/.test(data.toString('latin1', 0, 6))) {
    throw new GifError('请附带或引用 GIF 动图。若 QQ 把图片转成了静态图，请用文件发送原 GIF。');
  }
  if (data.length < 13) throw damaged();
  const width = data.readUInt16LE(6), height = data.readUInt16LE(8);
  if (!width || !height) throw damaged();
  if (width > 4096 || height > 4096) throw new GifError('GIF 尺寸过大，请将每条边缩至 4096 像素以内。');
  const tableSize = flags => (flags & 128) ? 3 * (2 << (flags & 7)) : 0;
  const headerEnd = 13 + tableSize(data[10]);
  const frames = [];
  let cursor = headerEnd, control = null, loop = null;
  function skipBlocks() {
    while (cursor < data.length) {
      const n = data[cursor++];
      if (n === 0) return;
      cursor += n;
    }
    throw damaged();
  }
  while (cursor < data.length) {
    const start = cursor, tag = data[cursor++];
    if (tag === 0x3b) {
      if (!frames.length || control !== null) throw damaged();
      return { width, height, headerEnd, frames, loop };
    }
    if (tag === 0x21) {
      const kind = data[cursor++];
      if (kind === 0xf9) {
        if (control !== null || data[cursor] !== 4 || data[cursor + 5] !== 0) throw damaged();
        control = start;
        cursor += 6;
      } else {
        if (kind === 0x01) throw new GifError('暂不支持带纯文本渲染块的 GIF，请换一张。');
        const isLoop = kind === 0xff && data[cursor] === 11 &&
          ['NETSCAPE2.0', 'ANIMEXTS1.0'].includes(data.toString('latin1', cursor + 1, cursor + 12));
        skipBlocks();
        if (isLoop) {
          if (loop || cursor - start !== 19 || data[start + 14] !== 3 || data[start + 15] !== 1) throw damaged();
          loop = { start, end: cursor };
        }
      }
      continue;
    }
    if (tag !== 0x2c || cursor + 10 > data.length) throw damaged();
    const w = data.readUInt16LE(cursor + 4), h = data.readUInt16LE(cursor + 6);
    if (!w || !h || data.readUInt16LE(cursor) + w > width || data.readUInt16LE(cursor + 2) + h > height) throw damaged();
    const localTable = tableSize(data[cursor + 8]);
    if (!localTable && headerEnd === 13) throw damaged();
    cursor += 9 + localTable;
    const lzw = data[cursor++];
    if (!(lzw >= 2 && lzw <= 8) || !data[cursor]) throw damaged();
    skipBlocks();
    // Missing or zero delays have no portable playback time. Use 100 ms.
    const ticks = control === null ? 10 : data.readUInt16LE(control + 4) || 10;
    frames.push({ image: start, control, ticks });
    control = null;
    if (frames.length > maxFrames) throw new GifError(`GIF 超过 ${maxFrames} 帧，请裁短后重试。`);
    if (frames.length * width * height > MAX_PIXELS) throw new GifError('GIF 展开后超过 4800 万像素，请缩小尺寸或裁短动图。');
  }
  throw damaged();
}

// Round absolute boundaries so fractional ticks do not accumulate. Keep a short
// frame if it can borrow time from a longer neighbour, otherwise skip it.
function timeline(ticks, rate) {
  checkRate(rate);
  if (ticks.length < 2) throw new GifError('这张 GIF 只有一帧，请换一张多帧动图。');
  let total = 0;
  const ends = ticks.map(n => Math.round((total += n) / rate));
  const end = ends.at(-1);
  const selected = [{ index: 0, start: 0 }];
  for (let i = 1; i < ticks.length; i++) {
    const earliest = selected.at(-1).start + MIN_TICKS;
    if (earliest > end - MIN_TICKS) break;
    if (ends[i - 1] < earliest && ends[i] <= earliest) continue;
    const start = Math.min(end - MIN_TICKS, Math.max(earliest, ends[i - 1]));
    selected.push({ index: i, start });
  }
  // A target just below 40 ms can round up to four ticks. Use the full
  // motion range even in that case, or if sampling leaves only one frame.
  if (total / rate < 2 * MIN_TICKS || selected.length < 2) {
    return [{ index: 0, delay: MIN_TICKS }, { index: ticks.length - 1, delay: MIN_TICKS }];
  }
  return selected.map(({ index, start }, i) => {
    const delay = (selected[i + 1]?.start ?? end) - start;
    if (delay > 65535) throw new GifError('减速后的单帧时长超过 GIF 上限，请提高倍速。');
    return { index, delay };
  });
}

function retime(data, frames, plan) {
  const copy = Buffer.from(data), parts = [];
  let from = 0;
  for (const [i, frame] of frames.entries()) {
    if (frame.control === null) {
      const block = Buffer.from([0x21, 0xf9, 4, 0, 0, 0, 0, 0]);
      block.writeUInt16LE(plan[i].delay, 4);
      parts.push(copy.subarray(from, frame.image), block);
      from = frame.image;
    } else {
      copy.writeUInt16LE(plan[i].delay, frame.control + 4);
    }
  }
  if (!parts.length) return copy;
  copy.write('GIF89a', 0, 'ascii');
  return Buffer.concat([...parts, copy.subarray(from)]);
}

// Preserve the exact repeat count, including an absent extension (play once).
function restoreLoop(data, info, source, loop) {
  const at = info.loop?.start ?? info.headerEnd;
  return Buffer.concat([data.subarray(0, at),
    loop ? source.subarray(loop.start, loop.end) : Buffer.alloc(0),
    data.subarray(info.loop?.end ?? at)]);
}

async function transform(source, rate, signal) {
  checkRate(rate);
  const { width, height, frames, loop } = inspect(source);
  if (frames.length < 2) throw new GifError('这张 GIF 只有一帧，请换一张多帧动图。');
  const ticks = frames.map(f => f.ticks);
  const clamped = ticks.reduce((sum, n) => sum + n, 0) / rate < 2 * MIN_TICKS;
  const plan = rate === 1 && !clamped ? null : timeline(ticks, rate);
  signal?.throwIfAborted();
  const stride = width * height * 4;
  let rgba;
  try {
    // Decode even for a timing-only edit to reject corrupt LZW data. libnsgif
    // applies partial updates, transparency and restore-to-previous/background.
    rgba = await sharp(source, { animated: true, limitInputPixels: MAX_PIXELS, failOn: 'error' })
      .timeout({ seconds: 15 }).ensureAlpha().raw().toBuffer();
  } catch (error) {
    if (/timeout/i.test(error.message)) throw new GifError('解码超时，请换一张小些的 GIF。');
    throw damaged();
  }
  if (rgba.length !== stride * frames.length) throw damaged();
  signal?.throwIfAborted();
  if (!plan) return source;
  if (plan.length === frames.length) return retime(source, frames, plan);

  // A looping gesture may return to its initial pose. Prefer the last
  // distinct pose to two identical endpoints when clamping to two frames.
  if (clamped) {
    const first = rgba.subarray(0, stride);
    for (let i = frames.length - 1; i > 0; i--) {
      if (!first.equals(rgba.subarray(i * stride, (i + 1) * stride))) {
        plan[1].index = i;
        break;
      }
    }
  }

  // Compact the fully rendered frames in place. Discarding compressed delta
  // blocks directly would leave stale pixels or omit changes on later frames.
  for (const [i, { index }] of plan.entries()) {
    if (index !== i) rgba.copy(rgba, i * stride, index * stride, (index + 1) * stride);
  }
  const raw = { width, height: height * plan.length, channels: 4, pageHeight: height };
  let encoded;
  try {
    encoded = await sharp(rgba.subarray(0, stride * plan.length), { raw, limitInputPixels: MAX_PIXELS })
      .timeout({ seconds: 25 })
      .gif({ delay: plan.map(f => f.delay * 10), loop: 1, keepDuplicateFrames: true,
        dither: 0, interFrameMaxError: 0, interPaletteMaxError: 0 })
      .toBuffer();
  } catch {
    throw new GifError('重新编码失败或超时，请缩小 GIF 或调低倍速。');
  }
  signal?.throwIfAborted();
  const info = inspect(encoded);
  if (info.frames.length !== plan.length || info.width !== width || info.height !== height) {
    throw new GifError('无法保留动图帧，请调低倍速后重试。');
  }
  return restoreLoop(retime(encoded, info.frames, plan), info, source, loop);
}

module.exports = { MAX_BYTES, GifError, checkRate, inspect, timeline, transform, retime };
