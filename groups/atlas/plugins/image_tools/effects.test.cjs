'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const test=require('node:test');
const assert=require('node:assert/strict');
const sharp=require('sharp');
const {createTestContext}=require('@lxbot/plugin-sdk');
const plugin=require('./main.cjs');
const {catalog,parse,describe,randomSteps,multi}=require('./catalog.cjs');
const {render,plan}=require('./render.cjs');
const {operation}=require('./styles.cjs');
const {coordinateMap,pressure}=require('./geometry.cjs');
const {random}=require('./motion.cjs');
async function setup(t) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'image-effects-'));
  const ctx=await createTestContext();
  t.after(async()=>{await ctx.dispose();await fs.rm(dir,{recursive:true,force:true});});
  const outDir=path.join(dir,'results');
  await ctx.load(plugin,{outDir});
  const w=40,h=30,raw={width:w,height:h,channels:4};
  const data=Buffer.alloc(w*h*4);
  for (let i=0;i<w*h;i++) data.writeUInt32BE(((i%w)*5<<24 | (i/w|0)*8<<16 | 191<<8 | (i%3?255:0))>>>0,4*i);
  const png={path:path.join(dir,'test.png')},gif={path:path.join(dir,'test.gif')};
  await sharp(data,{raw}).png().toFile(png.path);
  const frames=[data,Buffer.alloc(data.length,Buffer.from([255,200,20,255])),Buffer.alloc(data.length,Buffer.from([10,40,200,255]))];
  const animated=()=>sharp(Buffer.concat(frames),{raw:{...raw,height:h*3,pageHeight:h}});
  await animated().gif({delay:[60,110,140],loop:3}).toFile(gif.path);
  return {ctx,dir,outDir,gif,png,data,w,h,animated};
}
function images(res,n=1) {
  assert.ok(res.consumed);assert.equal(res.messages.length,1);
  const result=res.messages[0].elements.filter(el=>el.type==='image').map(el=>el.attrs);
  assert.equal(result.length,n,res.messages[0].text);return result;
}
test('bounded grammar, all ranges/defaults, signed decimals, aliases and weighted random round-trips',()=>{
  for (const def of catalog.values()) {
    assert.deepEqual(parse(def.name),[{name:def.name,value:1}]);
    if (def.range) {
      const [lo,hi]=def.range;
      for (const v of [lo,hi]) assert.equal(parse(def.name+v)[0].value,v);
      assert.throws(()=>parse(def.name+(hi+1)),/参数/);
    }
  }
  assert.deepEqual(parse('左上斜　液化 -.5 反液化+0.1 CrT ２倍速').map(describe),['左上对称','液化-0.5','反液化0.1','CRT','倍速2']);
  for (const x of ['弹跳0','抽搐11','倍速.09','缩放101','高0','液化0','反液化-101','万花筒1.5','嵌套1.2','旋转-361','螺旋11']) assert.throws(()=>parse(x),/参数/);
  for (const x of ['对称 波浪','镜像 波浪','翻转 高1','斜对称 左上斜','随机效果 倒放']) assert.throws(()=>parse(x),/单独使用/);
  assert.equal(parse('旋转90 '.repeat(36)).length,36);
  assert.throws(()=>parse('旋转90 '.repeat(37)),/36/);
  const rng=random(1);
  for (const active of [false,true]) {
    const lengths=new Set();
    for (let i=0;i<300;i++) {
      const steps=randomSteps(active,rng);lengths.add(steps.length);
      assert.deepEqual(parse(steps.map(describe).join(' ')),steps);
      if (!active) assert.ok(steps.every(s=>!['倒放','乒乓','倍速'].includes(s.name)));
    }
    assert.ok(lengths.has(2)&&lengths.has(36));
  }
});
test('SDK shortcuts require attachments, avoid shares, conversational text and excluded modes, and keep all helpers', async t=>{
  const {ctx,png,outDir}=await setup(t);
  const session={images:[png],replyTo:{text:'弹跳'}};
  for (const s of ['这图有点抽搐','弹跳效果','弹跳2行吗','倒放一下','镜像吗','波浪图','左对称 再液化','/弹跳 2','混合 正片叠底','自混合叠加','混合help','宽一点','高吗','旋转90度','抽搐@你','机厅几卡','被窝','哈哈','随机']) {
    const res=await ctx.message(s,session);assert.ok(res.passthrough,s);assert.equal(res.messages.length,0);
  }
  for (const s of ['弹跳','镜像','翻转','倒放','宽','高','4倍速','随机效果','左上斜']) {
    assert.ok((await ctx.message(s,{replyTo:{text:'[图片]'}})).passthrough,s);
    assert.ok((await ctx.message(s,{...session,nativeShare:true})).passthrough,s);
  }
  for (const s of ['图片help吗','图片help 左对称','帮我看图片help']) {
    assert.ok((await ctx.message(s,session)).passthrough,s);
  }
  assert.ok((await ctx.message('图片help',{...session,nativeShare:true})).passthrough);
  assert.match((await ctx.command('/弹跳')).messages[0].text,/引用/);
  assert.match((await ctx.command('/抽搐 11',session)).messages[0].text,/1～10/);
  assert.match((await ctx.message('对称 倍速4',session)).messages[0].text,/单独/);
  await assert.rejects(fs.stat(outDir),{code:'ENOENT'});
});
test('real worker via SDK processes direct, quoted and file images, one reply each, including existing aliases',async t=>{
  const {ctx,png,gif,w,h}=await setup(t);
  const input={images:[{...gif,quoted:true},png]},quoted={images:[{...gif,quoted:true}],replyTo:{text:'左对称'}};
  for (const [cmd,session,n,W,H,delay] of [
    ['弹跳',input,1,w,h,[30,40,30,30,40,30,30,40,30,30,40,30,30]],
    ['/倍速',quoted,1,w,h,[60,110,140]],
    ['/抽搐 2',input,1,w,h,Array(7).fill(60)],['/旋转 -90',quoted,1,w,h,[60,110,140]],
    ['倍速4 左对称',quoted,1,w,h,null],['4倍速',quoted,1,w,h,null],
    ['倒放',quoted,1,w,h,[140,110,60]],['乒乓',quoted,1,w,h,[60,110,140,110,60]],
    ['/弹跳 1.5 倒放 2倍速',input,1,w,h,null],['/左下斜',input,1,w,h,null],
    ['翻转',input,2,w,h,null],['斜对称',quoted,4,w,h,[60,110,140]],
    ['镜像',input,2,w,2*h,null],['/镜像拼接',quoted,2,w,2*h,[60,110,140]],
    ['/图片处理 宽0.5 高2 液化1 波浪3',input,1,w/2,h*2,null],
    ['/图片help 左对称 旋转90',input,1,w,h,null],
    ['@小 李\u2005果冻45',{...input,mentions:[{userId:'2',memberNickname:'小 李'}]},1,w,h,null],
    ['CRT',{files:[{...png,kind:'file',name:'sample.PNG',quoted:true}]},1,w,h,null],
    ['抽搐 倒放 2倍速',input,1,w,h,Array(7).fill(30)],
  ]) {
    const res=await ctx[cmd.startsWith('/')?'command':'message'](cmd,session);
    const files=images(res,n);
    for (const [index,item] of files.entries()) {
      const meta=await sharp(item.path).metadata();
      const horizontal=index===1 && cmd.includes('镜像');
      assert.equal(meta.width,horizontal?2*w:W,cmd);
      assert.equal(meta.height,horizontal?h:H,cmd);
      if (delay) assert.deepEqual(meta.delay,delay,cmd);
    }
  }
  const randomResult=await ctx.command('/随机效果',input);
  images(randomResult);
  assert.match(randomResult.messages[0].text,/本次随机连招/);
});
test('all non-random operations render GIFs with preserved frame timelines and valid outputs; animated WebP and odd dimensions',async t=>{
  const {gif,dir,animated}=await setup(t);
  for (const def of catalog.values()) {
    if (def.name==='随机效果') continue;
    const value=def.samples[1]??1;
    const {outputs}=await render(gif.path,[{name:def.name,value}]);
    assert.equal(outputs.length,multi.get(def.name)?.length??1);
    for (const out of outputs) {
      const meta=await sharp(out.data).metadata();
      assert.equal(meta.format,'gif');assert.ok(meta.pages>=2);
      if (!['弹跳','乱飞','抽搐','倍速','倒放','乒乓'].includes(def.name)) {
        assert.deepEqual(meta.delay,[60,110,140],def.name);assert.equal(meta.loop,3);
      }
    }
  }
  const webp=path.join(dir,'test.webp');
  await animated().webp({delay:[50,70,100],loop:2}).toFile(webp);
  const result=await render(webp,parse('倒放'));
  assert.deepEqual((await sharp(result.outputs[0].data).metadata()).delay,[100,70,50]);
  for (const name of ['弹跳10','抽搐10','乱飞100','液化1','左上斜','嵌套100']) {
    const file=path.join(dir,'tiny.png');
    await sharp({create:{width:1,height:7,channels:4,background:'#ff2020'}}).png().toFile(file);
    const out=await render(file,parse(name));const meta=await sharp(out.outputs[0].data).metadata();
    assert.equal(meta.width,1,name);assert.equal(meta.height,7,name);
  }
});
test('pixel-level geometry, region invariants, pinning edges, scaling and transparent styles',async()=>{
  const w=9,h=9,n=w*h,frame=Buffer.alloc(n*4);
  for (let i=0;i<n;i++) frame.writeUInt32BE((i<<24 | i<<16 | 0x7700 | (i%2?0:255))>>>0,i*4);
  const pixel=(buf,x,y,width=w)=>buf.readUInt32BE(4*(y*width+x));
  for (const [label,x,y,X,Y,W] of [['左右翻转',0,1,8,1],['上下翻转',2,2,2,6],['左上对称',1,7,7,1],['右上对称',0,2,6,8],['向上镜像',1,10,1,1],['向左镜像',10,3,1,3,18],['旋转',2,3,3,6]]) {
    const out=await operation(w,h,label,90)(frame);assert.equal(pixel(out,x,y,W),pixel(frame,X,Y),label);
  }
  for (const name of ['液化','反液化']) {
    const map=coordinateMap(49,49,name,1);
    let changed=false;
    for (let y=0;y<49;y++) for (let x=0;x<49;x++) {
      const p=(y*49+x)*2;
      const fixed=[0,48].includes(x)||[0,48].includes(y)||(name==='液化'?Math.hypot(x-24,y-24)>=24:Math.hypot(x-24,y-24)<=24);
      if (fixed) assert.deepEqual([map[p],map[p+1]],[x,y]);
      else if (x!==map[p]) changed=true;
    }
    assert.ok(changed);
  }
  const flow=pressure(.5,false),reverse=pressure(-.5,false),sum=pressure(1,false);
  for (let i=1;i<99;i++) {
    const r=i/100;
    assert.ok(flow(r)<r && flow(r)>flow(r-.01));
    assert.ok(Math.abs(reverse(flow(r))-r)<1e-7);assert.ok(Math.abs(flow(flow(r))-sum(r))<1e-7);
  }
  for (const name of ['半调','抖动','CRT']) {
    const result=operation(w,h,name,3)(frame);
    for (let i=3;i<result.length;i+=4) assert.equal(result[i],frame[i]);
  }
});
test('preflight rejects excessive expansion, cumulative work, invalid or static inputs before delivery',async t=>{
  const {ctx,png,dir,outDir}=await setup(t);
  const image={w:1000,h:1000,delays:[100,100,100]};
  assert.throws(()=>plan(image,parse('缩放100')),/尺寸/);
  assert.throws(()=>plan(image,parse('嵌套100')),/累计/);
  assert.throws(()=>plan(image,parse('乒乓 '.repeat(10))),/帧数/);
  assert.throws(()=>plan(image,parse('倍速0.1 '.repeat(5))),/上限/);
  const large=plan({w:1600,h:1200,delays:[100]},parse('弹跳'))[0];assert.ok(large.shrink && large.w*large.h*13<=12000000);
  const messages=await ctx.message('倒放',{images:[png]});assert.match(messages.messages[0].text,/多帧/);
  const bad=path.join(dir,'bad.png');await fs.writeFile(bad,Buffer.from('not a png'));
  const fail=await ctx.message('弹跳',{images:[{path:bad}]});assert.match(fail.messages[0].text,/失败/);
  await fs.truncate(bad,30*1024*1024+1);
  const huge=await ctx.message('弹跳',{images:[{path:bad}]});assert.match(huge.messages[0].text,/30 MiB/);
  assert.deepEqual(await fs.readdir(outDir),[]);
});
