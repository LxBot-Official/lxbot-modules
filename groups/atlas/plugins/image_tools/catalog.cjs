'use strict';
const { ImageError } = require('./timeline.cjs');
const multi = new Map([
  ['对称',['左对称','右对称','上对称','下对称']], ['翻转',['上下翻转','左右翻转']],
  ['镜像',['向上镜像','向左镜像']], ['斜对称',['左上对称','右上对称','左下对称','右下对称']],
]);
const motionNames = new Set(['乱飞','弹跳','抽搐']);
const playback = new Set(['倍速','倒放','乒乓']);
const catalog = new Map();
function add(name, range, samples=[], weight=1.5, aliases=[]) {
  catalog.set(name,{ name,range,samples,weight,aliases });
}
for (const name of multi.keys()) add(name,null,[],0);
for (const name of multi.get('对称')) add(name,null,[],3);
for (const name of multi.get('斜对称')) add(name,null,[],3,[name.slice(0,2)+'斜']);
add('缩放',[.01,100],[.5,.75,1.25,1.5],10);
for (const n of ['宽','高']) add(n,[.01,100],[.75,1.25],5);
for (const n of ['液化','反液化']) add(n,[.1,100,'abs'],[-1,-.5,-.2,.2,.5,1],10);
add('旋转',[-360,360],[-180,-90,-45,30,45,90,180],10);
add('螺旋',[-10,10],[-2.5,-1,-.5,.5,1,2.5]);
add('万花筒',[1,24,'integer'],[3,4,6,8,12]);
add('引力',[1,100],[20,40,60,80]);
add('嵌套',[1,100,'integer'],[3,5,8,12]);
add('故障',[1,100],[20,40,60,80]);
add('波浪',[1,100],[15,30,50,80]);
add('果冻',[1,100],[15,30,50,70]);
add('乱飞',[1,100],[1,3,5,10],1);
for (const n of ['弹跳','抽搐']) add(n,[1,10],[1,2,3],1);
add('马赛克',[1,100],[8,16,24,40]);
add('半调',[1,16],[3,5,8,12]);
add('抖动'); add('CRT');
add('倍速',[.1,10],[.5,.75,1.5,2,3],8);
add('倒放',null,[],8); add('乒乓',null,[],8);
add('随机效果',null,[],0);
const aliases = new Map([['镜像拼接','镜像']]);
for (const def of catalog.values()) for (const alias of def.aliases) aliases.set(alias,def.name);
const NUMBER = '[+-]?(?:\\d+(?:\\.\\d+)?|\\.\\d+)';
const numeric = new RegExp(`^${NUMBER}$`);
const speed = new RegExp(`^(${NUMBER})倍速$`);
const token = new RegExp(`^([\\p{Script=Han}a-zA-Z]+)(${NUMBER})?$`,'u');
function parse(text) {
  if (!text || text.length>1024 || text.trim().startsWith('/')) return null;
  const words=text.normalize('NFKC').trim().split(/\s+/u),steps=[];
  for (let i=0;i<words.length;i++) {
    const word=words[i];
    const suffix=speed.exec(word), preset=word==='加速'?2:word==='减速'?.5:null;
    if (suffix || preset) { steps.push({name:'倍速',value:preset??Number(suffix[1])}); continue; }
    const match=token.exec(word);
    if (!match) return null;
    const literal=match[1].toUpperCase(),name=aliases.get(literal)??literal,def=catalog.get(name);
    if (!def || (!def.range && match[2])) return null;
    let raw=match[2];
    if (!raw && def.range && numeric.test(words[i+1])) raw=words[++i];
    steps.push({name,value:raw===undefined?1:Number(raw)});
  }
  if (steps.length>36) throw new ImageError('连招最多 36 步。');
  for (const {name,value} of steps) {
    if (steps.length>1 && (multi.has(name)||name==='随机效果')) throw new ImageError(`「${name}」只能单独使用，连招可用左对称、左上斜等单图指令。`);
    const range=catalog.get(name).range;
    if (!range) continue;
    const [lo,hi,kind]=range,v=kind==='abs'?Math.abs(value):value;
    if (!(v>=lo && v<=hi) || (kind==='integer' && !Number.isInteger(v))) {
      throw new ImageError(`「${name}」参数${kind==='abs'?'的绝对值':''}须在 ${lo}～${hi} 之间${kind==='integer'?'，请用整数':''}。`);
    }
  }
  return steps;
}
function randomSteps(animated,rng=Math.random) {
  const pool=[...catalog.values()].filter(d=>d.weight && (animated || !playback.has(d.name)));
  const sum=pool.reduce((s,d)=>s+d.weight,0);
  return Array.from({length:2+Math.floor(rng()*35)},()=>{
    let left=rng()*sum;
    const {name,samples}=pool.find(d=>(left-=d.weight)<0)??pool.at(-1);
    return { name,value:samples.length?samples[Math.floor(rng()*samples.length)]:1 };
  });
}
function describe({name,value}) { return name+(catalog.get(name)?.range?String(value):''); }
module.exports = { catalog,multi,motionNames,playback,parse,randomSteps,describe };
