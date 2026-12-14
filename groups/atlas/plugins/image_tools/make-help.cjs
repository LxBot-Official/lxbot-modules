'use strict';
// Build-time renderer. Widths are measured from the actual CJK glyphs, including
// mixed Chinese / Latin ranges. Render each cell independently around its centre.
const sharp = require('sharp');
const width = 1080, pad = 46, gap = 32;
const ink='#152f42', detail='#2e4354', teal='#036963', rule='#dbe6e9';
const body = [43,41,42], line = 53;
const heights = { heading:77, row:80, top:390, bottom:164 };
const segmenter = new Intl.Segmenter('zh-Hans',{granularity:'word'});
const cache = new Map();
function label(text,size,bold,color) {
  const key=JSON.stringify([text,size,bold,color]);
  if (!cache.has(key)) {
    const escaped=text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
    const font=`Noto Sans CJK SC ${bold?'Bold ':''}${size}`;
    const render=sharp({text:{text:`<span foreground="${color}">${escaped}</span>`, font,dpi:72,rgba:true}});
    cache.set(key, render.png().toBuffer({resolveWithObject:true}).then(({data,info})=>({
      input:data, width:info.width, height:info.height,
    })));
  }
  return cache.get(key);
}
function chunks(text) {
  // Avoid splitting a quoted example, its units, or punctuation from its phrase.
  const tokens=[];
  for (const s of text.split(/(「[^」]+」|\/[\w\p{Script=Han}]+|[−+]?\d+(?:\.\d+)?(?:°?～−?\d+(?:\.\d+)?)?°?)/u)) {
    if (!s) continue;
    if (/^[「\/−+\d]/.test(s)) tokens.push(s);
    else for (const {segment} of segmenter.segment(s)) {
      if (/^[，。！？、\s]/.test(segment) && tokens.length) tokens[tokens.length-1]+=segment;
      else tokens.push(segment);
    }
  }
  return tokens;
}
async function wrap(text,maxWidth,...style) {
  const lines=[];
  for (const paragraph of text.split('\n')) {
    const full=await label(paragraph,...style);
    if (full.width<=maxWidth) { lines.push(full); continue; }
    const clauses=paragraph.split(/(?<=[，。])/);
    if (clauses.length===2 && (await Promise.all(clauses.map(s=>label(s,...style)))).every(l=>l.width<=maxWidth)) {
      for (const clause of clauses) lines.push(await label(clause,...style));
      continue;
    }
    const tokens=chunks(paragraph);
    let part='';
    for (const t of tokens) {
      const candidate=(part+t).trim();
      if (part && (await label(candidate,...style)).width>maxWidth) {
        lines.push(await label(part.trim(),...style));
        part=t.trimStart();
      } else part+=t;
    }
    if (part.trim()) lines.push(await label(part.trim(),...style));
  }
  if (lines.some(item=>item.width>maxWidth || item.height>line)) throw Error(`Cell overflow ${text}`);
  return lines;
}
module.exports = async function build({sections,intro,tips},output) {
  const rows=sections.flatMap(([,items])=>items);
  const columns=await Promise.all([0,1].map(async col=>{
    const widths=await Promise.all(rows.flatMap(r=>r[col].split('\n')).map(async s=>(await label(s,body[col],col===0,col===0?ink:teal)).width));
    return Math.min(Math.max(...widths),col===0?210:300);
  }));
  columns.push(width-2*pad-2*gap-columns[0]-columns[1]);
  const starts=[pad,pad+columns[0]+gap,width-pad-columns[2]];
  const layers=[],shapes=[];
  function box(x,y,w,h,color,r=0) { shapes.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${color}" rx="${r}"/>`); }
  function place(item,x,cy) { layers.push({input:item.input,left:x,top:Math.round(cy-item.height/2)}); }
  async function put(s,x,cy,size,bold,color,max=width-pad-x) {
    const item=await label(s,size,bold,color);
    if (item.width>max) throw Error(`${s} extends ${item.width-max}px beyond margin`);
    place(item,x,cy);
  }
  box(0,0,width,heights.top,'#fff');
  shapes.push(`<g transform="translate(46 33)"><rect x="0" y="0" width="80" height="76" rx="18" fill="#086c68"/>
      <circle cx="57" cy="21" r="9" fill="#ffda81"/><path fill="#fff" d="M9 57 L29 27 L52 57 Z"/>
      <path fill="#88ded0" d="M35 57 L54 36 L71 57 Z"/></g>`);
  await put('图片处理',151,70,70,true,ink);
  await put('指令速查',457,79,40,true,teal);
  await put(intro[0],pad,158,39,false,ink);
  await put(intro[1],pad,214,38,false,detail);
  box(pad,255,125,56,teal,12);
  await put('连招',68,283,39,true,'#fff');
  await put(intro[2],192,283,42,true,teal);
  await put(intro[3],pad,341,36,false,detail);
  let y=heights.top;
  for (const [title,items] of sections) {
    const heading=heights.heading;
    box(0,y,width,heading,'#e2f4f1');
    box(0,y,12,heading,teal);
    for (const [col,text] of [title,'参数范围','效果'].entries()) {
      await put(text,starts[col],y+heading/2,39,true,teal,columns[col]);
    }
    y+=heading;
    for (const [i,row] of items.entries()) {
      const cells=await Promise.all(row.map((s,col)=>wrap(s,columns[col],body[col],col===0,col===0?ink:col===1?teal:detail)));
      const count=Math.max(...cells.map(c=>c.length));
      const h=heights.row+(count-1)*line;
      if (i) box(pad,y-1,width-pad*2,2,rule);
      for (const [col,lines] of cells.entries()) {
        lines.forEach((item,j)=>place(item,starts[col],y+h/2+line*(j-(lines.length-1)/2)));
      }
      y+=h;
    }
  }
  box(0,y,width,heights.bottom,'#f1f6f8');
  await put(tips[0],pad,y+52,38,true,teal);
  await put(tips[1],pad,y+112,36,false,detail);
  const height=y+heights.bottom;
  const bg=Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="white"/>${shapes.join('')}</svg>`);
  return sharp(bg).composite(layers).png({palette:true,colours:192,dither:0,compressionLevel:9}).toFile(output);
};
