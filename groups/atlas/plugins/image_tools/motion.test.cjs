'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const sharp=require('sharp');
const {periodic,bounceBox,flightSteps,round,retime,DURATIONS}=require('./timeline.cjs');
const {closePath,planMotion,animate,fields,motion,flightMatrix}=require('./motion.cjs');
const {premultiply,project}=require('./geometry.cjs');
const {encode,play}=require('./render.cjs');
const golden=require('./motion.golden.json');
// SHA-256 of the full sequence of [duration, source frame, motion state]
// from an independent Python model of a674806f, including ties-to-even.
const digest=tuples=>createHash('sha256').update(JSON.stringify(tuples)).digest('hex');
const total=arr=>arr.reduce((a,b)=>a+b,0);
const solid=(w,h,i=0)=>Buffer.alloc(w*h*4,Buffer.from([8+(i%8)*32,8+((i>>3)%8)*32,8+(i>>6)*32,255]));
function input(delays,w=64,h=48) {
  return {w,h,delays,frames:delays.map((_,i)=>solid(w,h,i)),loop:3};
}
function bbox(src,w,h) {
  let l=w,r=0,t=h,b=0,count=0;
  for (let y=0;y<h;y++) for (let x=0;x<w;x++) if (src[(y*w+x)*4+3]) {
    l=Math.min(l,x); r=Math.max(r,x+1); t=Math.min(t,y); b=Math.max(b,y+1); count++;
  }
  assert.ok(count>0);
  return [l,t,r,b,count];
}
test('all reference bounce and twitch timecodes and source/state IDs match independent fixtures',()=>{
  assert.deepEqual([.5,1.5,2.5,3.5].map(round),[0,2,2,4]);
  for (const [id,delays,bounce,twitch] of golden) for (const isTwitch of [false,true]) {
    const [count,span,seen,hash]=isTwitch?twitch:bounce,plan=periodic(delays,isTwitch);
    assert.equal(plan.length,count,id);
    assert.equal(total(plan.map(s=>s.ms)),span,id);
    assert.ok(plan.every(s=>s.ms>=20 && s.ms%10===0),id);
    assert.equal(new Set(plan.map(s=>s.src)).size,seen,id);
    assert.equal(digest(plan.map(s=>[s.ms,s.src,s.state])),hash,id);
  }
});
test('13/17 and merged schedules, fallback over 240, seamless repeated frame table, twitch upward alignment',()=>{
  const regular=periodic(Array(32).fill(100));
  for (let i=0;i<7;i++) assert.deepEqual(regular.slice(i*13,i*13+13).map(x=>[x.ms,x.state]),DURATIONS.map((d,k)=>[d,k]));
  assert.deepEqual(periodic(Array(13).fill(30)).map(s=>s.ms),[30,20,20,30,30,20,20,30,30,20,20,30,30,20,20,30,30]);
  assert.equal(periodic(Array(20).fill(20)).length,20);
  assert.equal(periodic(Array(26).fill(20)).length,17);
  assert.equal(total(periodic(Array(26).fill(20),true).map(x=>x.ms)),840);
  assert.equal(periodic(Array(300).fill(100)).length,300);
  assert.equal(periodic(Array(300).fill(100),true).length,497);
  assert.throws(()=>periodic([655350,655350],true),/时长/);
});
test('Pillow affine bounds on all 13 states, exact curve, bottom lock and no seams under extreme amplitudes',()=>{
  const goldenScales=[[1,1],[.966254,1.024189],[.960667,1.028182],[.960454,1.02825],[.963592,1.026498],[.98243,1.014879],[1.14826,.911409],[1.337727,.799183],[1.347633,.789239],[1.357539,.779295],[1.357149,.779026],[1.356759,.778757],[1.319439,.809115]];
  const w=85,h=67,image=input([100],w,h);
  for (const strength of [1,1.5,2,3,4,5,6,7,8,9,10]) {
    const out=animate(image,'弹跳',strength,planMotion('弹跳',strength,image.delays));
    assert.deepEqual(out.frames[0],image.frames[0]);
    for (const [s,frame] of out.frames.entries()) {
      const [wide,tall]=goldenScales[s],box=bounceBox(w,h,strength,s);
      const W=Math.max(1,w*Math.max(.01,1+strength*(wide-1))), H=Math.max(1,h*Math.max(.01,1+strength*(tall-1)));
      assert.deepEqual(box,{width:W,height:H,left:(w-W)/2,top:h-H});
      const [l,t,r,b,count]=bbox(frame,w,h);
      assert.equal(b,h); assert.equal(r-l,w-2*l); assert.equal(count,(r-l)*(b-t));
      assert.equal(t,Math.max(0,Math.ceil(h-H-.5)));
      assert.equal(l,Math.max(0,Math.ceil((w-W)/2-.5)));
    }
  }
});
test('encoded GIFs preserve all delays, sample identities, loop flag and transparency, including dense source changes',async()=>{
  for (const [id,delays] of golden.filter(([name])=>['still','dense','dense2','fallback','long','vfr2','mixed','300frames'].includes(name))) {
    const image=input(delays,28,24);
    for (const name of ['弹跳','抽搐']) {
      const plan=planMotion(name,1,delays),rendered=animate(image,name,1,plan);
      const data=await encode(rendered,new Set()),meta=await sharp(data).metadata();
      assert.equal(meta.loop,0);assert.equal(meta.pages,plan.steps.length,id);
      assert.deepEqual(meta.delay,plan.steps.map(s=>s.ms));
      const rgba=await sharp(data,{animated:true}).ensureAlpha().raw().toBuffer();
      const stride=28*24*4,center=4*(12*28+14);
      for (const [i,step] of plan.steps.entries()) {
        // The source marker uses 32-value colour spacing for unambiguous GIF palette decoding.
        const idx=[0,1,2].reduce((a,c)=>a+(Math.round((rgba[i*stride+center+c]-8)/32)<<(3*c)),0);
        assert.equal(idx,step.src,id+' #'+i);
        if (name==='弹跳') assert.deepEqual(bbox(rgba.subarray(i*stride,(i+1)*stride),28,24),bbox(rendered.frames[i],28,24));
      }
    }
  }
});
test('flight has a Hermite return, independent channels, full image at strength 1, timed integer source loops',()=>{
  const p=Array.from({length:100},(_,i)=>i<40?[0,0]:[1,-1]);
  closePath(p,50); assert.ok(Math.hypot(...p.at(-1))<.002);assert.ok(Math.hypot(...p[50])>1);
  const steps=flightSteps([100,100,100],25);
  assert.deepEqual([0,3,6,9].map(i=>steps[i].src),[0,1,2,0]);
  const w=96,h=72,image=input([100],w,h);
  const matrix=flightMatrix(w,h,[.5,.5,1,1,1,0,0,0,0],false);
  assert.deepEqual(bbox(project(premultiply(image.frames[0]),w,h,matrix),w,h),[24,18,72,54,48*36]);
  for (const strength of [1,10,100]) {
    const poses=motion(strength,12);
    assert.deepEqual(poses,motion(strength,12)); assert.notDeepEqual(poses,motion(strength,13));
    assert.ok(poses.every(pose=>pose.every(Number.isFinite)));
    assert.ok(poses.length>=25 && poses.length<=75);
  }
  const result=animate(image,'乱飞',1,planMotion('乱飞',1,image.delays,12));
  assert.ok(result.delays.every(t=>t===40));
  for (const frame of result.frames) {
    const [l,t,r,b]=bbox(frame,w,h);assert.ok(l>=1 && t>=1 && r<w && b<h);
  }
  const diff=(a,b)=>a.reduce((sum,c,i)=>sum+Math.abs(c-b[i]),0);
  const adjacent=result.frames.slice(1).map((f,i)=>diff(f,result.frames[i]));
  assert.ok(diff(result.frames.at(-1),result.frames[0])<=Math.max(...adjacent));
});
test('twitch bounded seven-state fields, repeated states use matching coordinates',()=>{
  const grid=fields(4000,2000,1,23);assert.deepEqual([grid.gw,grid.gh,grid.maps.length],[192,96,7]);
  assert.ok(grid.maps.every(map=>map.every(Number.isFinite)));
  const data=input([420,420]);
  data.frames[0].forEach((_,i,frame)=>{if (i%4!==3) frame[i]=i%251;});
  data.frames[1]=data.frames[0];
  const out=animate(data,'抽搐',2,planMotion('抽搐',2,data.delays));
  assert.notDeepEqual(out.frames[0],out.frames[1]);
  for (let i=0;i<7;i++) assert.deepEqual(out.frames[i],out.frames[i+7]);
});
test('chain speed preserves a different sample in A-B-A, reverse, pingpong, GIF minimum and maximum delay',()=>{
  const image=input([20,20,20]);image.frames[2]=image.frames[0];
  const notes=new Set(),short=play(image,'倍速',10,notes);
  assert.deepEqual(short.delays,[20,20]);assert.equal(notes.size,1);assert.notDeepEqual(...short.frames);
  const other=input([30,40,50]);
  assert.deepEqual(play(other,'倒放',1,notes).delays,[50,40,30]);
  assert.deepEqual(play(other,'乒乓',1,notes).delays,[30,40,50,40,30]);
  assert.deepEqual(retime([60,60,60,60,60,60,60],2).delays,[30,30,30,30,30,30,30]);
  assert.throws(()=>retime([655350,20],.1),/上限/);
});
