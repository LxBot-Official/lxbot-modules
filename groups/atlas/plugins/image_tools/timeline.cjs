'use strict';
// Port of NoharaYH/Hanari_Tsumugi_Ver0 a674806f, features/image/{bounce,twitch,flight,playback}.
// Times are in ms. Keep the same order of operations as the source at rounding boundaries.
const DURATIONS = [30,40,30,30,40,30,30,40,30,30,40,30,30];
const REFERENCE = [
  [1,1], [.966254,1.024189], [.960667,1.028182], [.960454,1.028250],
  [.963592,1.026498], [.982430,1.014879], [1.148260,.911409], [1.337727,.799183],
  [1.347633,.789239], [1.357539,.779295], [1.357149,.779026], [1.356759,.778757], [1.319439,.809115],
];
const MAX_FRAMES = 4096;
class ImageError extends Error {}
function round(n) {
  const lo = Math.floor(n);
  return n - lo === .5 ? lo + (lo & 1) : Math.round(n);
}
const snap = ms => round(ms / 10) * 10;
const sum = a => a.reduce((x,y) => x+y, 0);
function bounds(delays) {
  const b = [0];
  for (const d of delays) b.push(b.at(-1) + d);
  return b;
}
// Return the index of the last point <= time, including an exact boundary.
function at(points, time) {
  let low = 0, high = points.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (time >= points[mid]) low = mid + 1;
    else high = mid;
  }
  return Math.max(0, low - 1);
}
const STARTS = bounds(DURATIONS).slice(0, -1);
const SPLIT = STARTS.flatMap((t,i) => DURATIONS[i] === 40 ? [t,t+20] : [t]);
function bounceBox(w,h,strength,state) {
  const scale = ratio => Math.max(.01, 1 + strength * (ratio - 1));
  const width = Math.max(1,w*scale(REFERENCE[state][0]));
  const height = Math.max(1,h*scale(REFERENCE[state][1]));
  return { width,height,left:(w-width)/2,top:h-height };
}
function compact(points, span) {
  const kept = [0];
  for (const t of points) if (t-kept.at(-1) >= 20 && span-t >= 20) kept.push(t);
  kept.push(span);
  return kept;
}
function merge(mandatory, optional, gap) {
  const out = [];
  let k = 0;
  for (const end of mandatory) {
    while (k < optional.length && optional[k] <= end) {
      const t = optional[k++];
      if (end-t >= gap && t-out.at(-1) >= gap) out.push(t);
    }
    out.push(end);
  }
  return out;
}
function periodic(delays, twitch = false) {
  const starts = twitch ? [0,60,120,180,240,300,360] : STARTS;
  const cycle = twitch ? 420 : 430;
  const source = bounds(delays), total = source.pop();
  if (delays.length === 1) return starts.map((t,state) => ({ ms:(starts[state+1] ?? cycle)-t, src:0, state }));
  let span = Math.max(1, round(total/cycle))*cycle;
  let loops = Math.max(1,round(span/total)), scale = span/(total*loops);
  const shortest = Math.min(...delays);
  if (twitch && shortest >= 20 && shortest*scale < 20) {
    span = Math.ceil(total/cycle)*cycle;
    loops = Math.max(1,Math.floor(span/total));
    scale = span/(total*loops);
  }
  // Limit the timeline before allocating even the candidate events of very long holds.
  if (span > (twitch ? 60*MAX_FRAMES : 600000)) throw new ImageError('动图时长过长，请先裁短或加速。');
  const repeat = offsets => Array.from({ length:span/cycle }, (_,i) => offsets.map(t => t+i*cycle)).flat();
  const events = new Map([[0,0]]);
  for (let i = 0; i < loops; i++) for (const [idx,t] of source.entries()) {
    const point = snap((i*total+t)*scale);
    if (point < span) events.set(point,idx);
  }
  const points = Array.from(events.keys());
  const original = t => events.get(points[at(points,t)]);
  const steps = (times, lookup) => times.map((t,i) => ({
    ms:(times[i+1] ?? span)-t, src:lookup(t), state:at(starts,t%cycle),
  }));
  for (const pattern of twitch ? [starts] : [starts,SPLIT]) {
    if (!twitch && span/cycle*pattern.length > 240) continue;
    const plan = steps(repeat(pattern), twitch ? original : t => at(source,(t/scale)%total));
    if (new Set(plan.map(step => step.src)).size === delays.length) return plan;
  }
  const required = compact(points,span);
  // Bounce intentionally omits the zero-offset point of each cycle in its fallback.
  const extras = repeat(twitch ? starts : starts.slice(1));
  let timeline = required;
  for (const gap of twitch ? [20] : [20,40,60,80,120,200,430]) {
    const merged = merge(required,extras,gap);
    if (twitch || merged.length-1 <= 240) { timeline = merged; break; }
  }
  if (timeline.length-1 > MAX_FRAMES) throw new ImageError(`动图超过 ${MAX_FRAMES} 帧，请裁短。`);
  return steps(timeline.slice(0,-1),twitch ? original : t => at(source,snap(t/scale)%total));
}
function flightSteps(delays, count) {
  const starts = bounds(delays), total = starts.pop();
  const cycles = Math.max(1,round(count*40/total));
  return Array.from({length:count}, (_,i) => ({ ms:40, state:i, src:at(starts,(i*total*cycles/count)%total) }));
}
function quantize(delays,rate) {
  let carry = 0;
  return delays.map(ms => {
    const exact = ms/rate+carry;
    const rounded = snap(exact);
    carry = exact-rounded;
    return rounded;
  });
}
// The original image processor's chain playback samples into buckets, while the
// group's standalone /倍速 retains its own lossless delay editor in gif.cjs.
function retime(delays,rate) {
  const n = delays.length;
  let keep, durations, limited = false;
  if (rate === 1) return {indices:delays.map((_,i) => i), delays, limited};
  for (let step=1; step<=n; step++) {
    keep = Math.min(n,Math.max(2,Math.ceil(n/step)));
    const buckets = Array(keep).fill(0);
    delays.forEach((d,i) => buckets[Math.floor(i*keep/n)] += d);
    durations = quantize(buckets, rate);
    if (Math.min(...durations) >= 20) break;
    if (keep <= 2 || rate <= 1) {
      durations = buckets.map(ms => Math.max(20,snap(ms/rate)));
      limited = true;
      break;
    }
  }
  if (Math.max(...durations) > 655350) throw new ImageError('单帧时长超过 GIF 上限，请减少慢放步骤。');
  const indices = durations.map((_,i) => i === keep-1 ? n-1 : Math.floor(i*n/keep));
  return { indices,delays:durations,limited };
}
module.exports = { round, sum, periodic, flightSteps, bounceBox, retime, MAX_FRAMES, ImageError, DURATIONS, REFERENCE };
