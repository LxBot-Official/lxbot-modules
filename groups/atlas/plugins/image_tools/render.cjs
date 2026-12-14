'use strict';
const sharp = require('sharp');
const fs = require('node:fs/promises');
const { detectApngInfo,decodeAnimatedWithFfmpeg } = require('./symmetry.cjs');
const { inspect,retime:patchDelays,MAX_BYTES,GifError } = require('./gif.cjs');
const { multi,motionNames,playback,randomSteps,describe } = require('./catalog.cjs');
const { MAX_FRAMES,ImageError,retime,round } = require('./timeline.cjs');
const { planMotion,animate } = require('./motion.cjs');
const { resize,operation } = require('./styles.cjs');
const MAX_WORK=240000000;
const resizeNames=new Set(['宽','高','缩放']);
const OUTPUT_PIXELS=24000000;
function fit(w,h,area,edge=4096) {
  const ratio=Math.min(1,edge/Math.max(w,h),Math.sqrt(area/(w*h)));
  return [Math.max(1,Math.floor(w*ratio)),Math.max(1,Math.floor(h*ratio))];
}
function check(w,h,count) {
  if (w>4096 || h>4096 || w*h>8000000) throw new ImageError(`目标尺寸 ${w}×${h} 过大，请降低倍率或先缩小原图。`);
  if (count>MAX_FRAMES || w*h*count>OUTPUT_PIXELS) throw new ImageError('帧数或总像素过多，请减少乒乓、缩放或先裁短动图。');
}
async function decode(input,first,notes) {
  const stat=await fs.stat(input);
  if (!stat.isFile() || !stat.size || stat.size>30*1024*1024) throw new ImageError('请用不超过 30 MiB 的图片。');
  const meta=await sharp(input,{limitInputPixels:40000000}).metadata();
  if (!['jpeg','png','webp','gif','tiff','heif','avif'].includes(meta.format)) throw new ImageError('请发送 PNG、JPEG、GIF、WebP 等图片。');
  const apng=meta.format==='png' ? detectApngInfo(input) : null;
  const n=apng?.pages??(meta.format==='gif'||meta.format==='webp'?meta.pages??1:1);
  const W=meta.width, H=meta.height;
  if (Math.max(W,H)>16000 || W*H>40000000 || W*H*n>120000000 || n>MAX_FRAMES) throw new ImageError('图片尺寸、帧数或解码量过大，请压缩或裁短后重试。');
  const variants=multi.get(first)?.length??1;
  const cap=first==='镜像'?2:1;
  const [w,h]=fit(W,H,Math.min(8000000,Math.floor(OUTPUT_PIXELS/n/variants))/cap,4096/cap);
  check(w,h,n);
  if (w!==W||h!==H) notes.add('大图已等比缩小。');
  if (apng) {
    if (n>2000 || W*H>4096**2) throw new ImageError('APNG 过大，请缩小后重试。');
    const decoded=await decodeAnimatedWithFfmpeg(input,Math.max(w,h),n,{...meta,...apng});
    if (decoded.frames.length!==n) throw new ImageError('APNG 帧数不完整，请重发原图。');
    return {w:decoded.width,h:decoded.height,frames:decoded.frames,delays:decoded.delays,loop:decoded.loop};
  }
  const image=sharp(input,{animated:n>1,limitInputPixels:120000000,failOn:'error'}).timeout({seconds:20});
  if (n===1) image.autoOrient();
  if (w!==W || h!==H) {
    const swap=n===1 && meta.orientation>=5 && meta.orientation<=8;
    image.resize(swap?h:w,swap?w:h,{fit:'fill'});
  }
  const {data,info}=await image.toColourspace('srgb').ensureAlpha().raw().toBuffer({resolveWithObject:true});
  const width=info.width,height=info.pageHeight??info.height,bytes=width*height*4;
  if (data.length!==n*bytes || info.channels!==4) throw new ImageError('图像帧数据不完整，请重新发送原图。');
  const frames=Array.from({length:n},(_,i)=>data.subarray(i*bytes,(i+1)*bytes));
  const delays=frames.map((_,i)=>meta.delay?.[i]||100);
  return {frames,delays,w:width,h:height,loop:meta.loop??0};
}
async function resized(image,w,h) {
  if (image.w===w && image.h===h) return image;
  const frames=[];
  for (const frame of image.frames) frames.push(await resize(frame,image.w,image.h,w,h));
  return {...image,w,h,frames};
}
async function transform(image,name,value) {
  const apply=operation(image.w,image.h,name,value),frames=[];
  for (const [i,src] of image.frames.entries()) frames.push(await apply(src,i));
  return {...image,frames,w:image.w*(name==='向左镜像'?2:1),h:image.h*(name==='向上镜像'?2:1)};
}
function play(image,name,value,notes) {
  const {frames,delays}=image;
  if (frames.length<2) throw new ImageError(`「${name}」需要多帧动图，静图可先加弹跳等动画。`);
  if (name==='倒放') return {...image,frames:frames.slice().reverse(),delays:delays.slice().reverse()};
  if (name==='乒乓') {
    const pingpong=a=>a.concat(a.slice(0,-1).reverse());
    return {...image,frames:pingpong(frames),delays:pingpong(delays)};
  }
  const plan=retime(delays,value);
  if (plan.limited) notes.add('受 GIF 最短帧时长限制，已保留动画，实际速度可能较慢。');
  const kept=plan.indices.map(i=>frames[i]);
  if (kept.length<frames.length && kept.every(f=>f.equals(kept[0]))) {
    kept[kept.length-1]=frames.find(f=>!f.equals(kept[0]))??kept.at(-1);
  }
  return {...image,frames:kept,delays:plan.delays};
}
async function encode(image,notes) {
  const {delays,loop}=image,n=delays.length;
  const ticks=delays.map(ms=>Math.max(1,round(ms/10)));
  if (Math.max(...ticks)>65535) throw new ImageError('单帧时长超过 GIF 上限，请调高倍速。');
  for (let attempt=0;attempt<2;attempt++) {
    const {frames,w,h}=image;
    const raw={width:w,height:h*n,channels:4};
    if (n>1) raw.pageHeight=h;
    const encoder=sharp(n>1?Buffer.concat(frames):frames[0],{raw,limitInputPixels:OUTPUT_PIXELS}).timeout({seconds:30});
    const data=n===1 ? await encoder.png().toBuffer() : await encoder.gif({
      keepDuplicateFrames:true, delay:ticks.map(t=>Math.min(65530,t*10)),loop:Math.min(65535,loop),
      interFrameMaxError:0,interPaletteMaxError:0,colours:attempt?128:256,effort:3,dither:.5,
    }).toBuffer();
    if (data.length<=MAX_BYTES) {
      if (n===1) return data;
      const info=inspect(data,MAX_FRAMES);
      if (info.frames.length!==n) throw new ImageError('编码后帧数不一致，请缩小图片后重试。');
      // libvips limits a delay argument to 65535 ms. GIF itself supports 65535 ticks.
      return patchDelays(data,info.frames,ticks.map(delay=>({delay})));
    }
    if (!attempt) {
      const ratio=Math.min(.8,Math.sqrt(MAX_BYTES/data.length)*.9);
      image=await resized(image,Math.max(1,Math.floor(w*ratio)),Math.max(1,Math.floor(h*ratio)));
      notes.add('为控制文件大小，已降低输出分辨率。');
    }
  }
  throw new ImageError('成品超过 12 MiB，请缩小原图或裁短动图。');
}
// Resolve dimensions, timeline expansion and cumulative work before allocating
// any intermediate frames. Random recipes are screened by the same checks.
function plan(image,steps) {
  let {w,h,delays}=image,work=0;
  return steps.map(({name,value},i)=>{
    const label=`第 ${i+1} 步「${describe({name,value})}」`;
    try {
      const cost=w*h*delays.length;
      let motion,shrink=false;
      if (resizeNames.has(name)) {
        if (name!=='高') w=Math.max(1,Math.round(w*value));
        if (name!=='宽') h=Math.max(1,Math.round(h*value));
      } else if (motionNames.has(name)) {
        motion=planMotion(name,value,delays);
        delays=motion.steps.map(s=>s.ms);
        if (w*h>motion.maxArea) { [w,h]=fit(w,h,motion.maxArea); shrink=true; }
      } else if (playback.has(name)) {
        if (delays.length<2) throw new ImageError('需要多帧动图，静图可先加弹跳等动画。');
        if (name==='乒乓') delays=delays.concat(delays.slice(0,-1).reverse());
        if (name==='倒放') delays=delays.slice().reverse();
        if (name==='倍速') delays=retime(delays,value).delays;
      }
      check(w,h,delays.length);
      work+=Math.max(cost,w*h*delays.length)*(name==='嵌套'?value:1);
      if (work>MAX_WORK || (name==='嵌套' && value*delays.length>6000)) throw new ImageError('累计处理量过大，请减少步骤、层数或图片尺寸。');
      return {name,value,w,h,motion,shrink};
    } catch (e) {
      if (e instanceof ImageError) throw new ImageError(`${label} ${e.message}`);
      throw e;
    }
  });
}
async function render(input,steps) {
  const notes=new Set(),outputs=[];
  let image=await decode(input,steps[0].name,notes);
  const labels=multi.get(steps[0].name);
  const save=async (im,label)=>{
    const data=await encode(im,notes);
    outputs.push({data,label,ext:im.frames.length>1?'gif':'png'});
  };
  if (labels) {
    for (const label of labels) await save(await transform(image,label),label);
  } else {
    let recipe;
    if (steps[0].name==='随机效果') {
      for (let i=0;i<40;i++) {
        steps=randomSteps(image.frames.length>1);
        try { recipe=plan(image,steps); break; }
        catch (e) { if (!(e instanceof ImageError)) throw e; }
      }
      if (!recipe) throw new ImageError('随机连招处理量过大，请缩小原图后重试。');
      notes.add('本次随机连招　'+steps.map(describe).join(' '));
    } else recipe=plan(image,steps);
    for (const {name,value,w,h,motion,shrink} of recipe) {
      if (shrink) notes.add('为保留完整动画节奏，已降低分辨率。');
      if (shrink || resizeNames.has(name)) image=await resized(image,w,h);
      if (motion) image=animate(image,name,value,motion);
      else if (playback.has(name)) image=play(image,name,value,notes);
      else if (!resizeNames.has(name)) image=await transform(image,name,value);
    }
    await save(image,steps.map(describe).join(' '));
  }
  return { outputs,notes:[...notes] };
}
module.exports={render,decode,encode,plan,play};
if (require.main===module) {
  sharp.cache(false); sharp.concurrency(1);
  const [input,recipe,base]=process.argv.slice(2);
  (async()=>{
    const {outputs,notes}=await render(input,JSON.parse(recipe));
    const files=[];
    for (const [i,{data,ext,label}] of outputs.entries()) {
      const file=`${base}-${i}.${ext}`;
      await fs.writeFile(file,data,{flag:'wx'}); files.push({file,label});
    }
    process.stdout.write(JSON.stringify({files,notes}));
  })().catch(err=>{
    if (err instanceof ImageError || err instanceof GifError) process.stdout.write(JSON.stringify({error:err.message}));
    else {
      console.error(err.message);
      process.stdout.write(JSON.stringify({error:'图片解码或处理失败，请换一张较小的原图。'}));
    }
  });
}
