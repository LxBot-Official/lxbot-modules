'use strict';
const sharp=require('sharp');
const {round}=require('./timeline.cjs');
const {random}=require('./motion.cjs');
const {coordinateMap,bilinear,reflect,clamp}=require('./geometry.cjs');
function resize(frame,w,h,W,H) {
  if (w===W && h===H) return frame;
  return sharp(frame,{raw:{width:w,height:h,channels:4}})
    .resize(W,H,{fit:'fill',kernel:W>w || H>h?'cubic':'lanczos3'}).raw().toBuffer();
}
function monochrome(src,w,h,cell) {
  const out=Buffer.from(src),middle=(cell-1)/2;
  let row=new Float64Array(w+2);
  for (let y=0;y<h;y++) {
    const next=new Float64Array(w+2);
    for (let x=0;x<w;x++) {
      const p=(y*w+x)*4,lum=.299*src[p]+.587*src[p+1]+.114*src[p+2];
      let color;
      if (cell) {
        const radius=(1-lum/255)*cell*.575;
        const ink=cell===1? lum<127.5 : (x%cell-middle)**2+(y%cell-middle)**2<=radius*radius;
        color=ink?20:245;
      } else {
        const tone=clamp(Math.round(lum)+row[x+1],255);
        color=tone<128?0:255;
        const err=(tone-color)/16;
        row[x+2]+=err*7; next[x]+=err*3; next[x+1]+=err*5; next[x+2]+=err;
      }
      out[p]=out[p+1]=out[p+2]=color;
    }
    row=next;
  }
  return out;
}
function shifted(src,w,h,level,seed) {
  const rng=random(seed), rand=(a,b)=>a+Math.floor(rng()*(b-a));
  const dx=Math.max(1,level?round(w*.035*level):Math.floor(w/400));
  const offsets=new Int32Array(h),out=Buffer.allocUnsafe(w*h*4);
  if (level) for (let i=0;i<round(3+10*level);i++) {
    const y0=rand(0,Math.max(1,h-1)),height=rand(Math.max(2,h/40|0),Math.max(4,h/8|0));
    const delta=(w*.12*level|0)+1,shift=rand(-delta,delta);
    for (let j=y0;j<Math.min(y0+height,h);j++) offsets[j]+=shift;
  }
  for (let y=0,p=0;y<h;y++) {
    const Y=y*2/Math.max(1,h-1)-1;
    for (let x=0;x<w;x++,p+=4) {
      const X=x*2/Math.max(1,w-1)-1;
      const gain=level?1:(1-.275*(X*X+Y*Y))*(y%3===1?.72:1);
      const u=((x-offsets[y])%w+w)%w,base=y*w*4;
      out[p]=src[base+4*((u+dx)%w)]*gain;
      out[p+1]=src[base+4*u+1]*gain;
      out[p+2]=src[base+4*((u+w-dx)%w)+2]*gain;
      out[p+3]=src[base+4*u+3];
    }
  }
  if (level>.3) for (let b=0;b<round(4*level);b++) {
    const x0=rand(0,w),y0=rand(0,h),bw=rand((w/12|0)+1,(w/4|0)+2),bh=rand((h/24|0)+1,(h/8|0)+2);
    for (let y=y0;y<Math.min(h,y0+bh);y++) for (let x=x0;x<Math.min(w,x0+bw);x++) {
      const p=4*(y*w+x)+1; out[p]=Math.min(255,out[p]+70);
    }
  }
  return out;
}
function mosaic(src,w,h,n) {
  if (n<=1) return src;
  const out=Buffer.alloc(w*h*4),cols=Math.max(1,w/n|0),rows=Math.max(1,h/n|0);
  for (let row=0;row<rows;row++) for (let col=0;col<cols;col++) {
    const x0=Math.round(col*w/cols),x1=Math.round((col+1)*w/cols),y0=Math.round(row*h/rows),y1=Math.round((row+1)*h/rows);
    let R=0,G=0,B=0,A=0;
    for (let y=y0;y<y1;y++) for (let x=x0;x<x1;x++) {
      const p=4*(y*w+x),a=src[p+3];
      R+=src[p]*a; G+=src[p+1]*a; B+=src[p+2]*a; A+=a;
    }
    const color=(Math.round(R/(A||1))|(Math.round(G/(A||1))<<8)|(Math.round(B/(A||1))<<16)|(Math.round(A/((x1-x0)*(y1-y0)))<<24))>>>0;
    for (let y=y0;y<y1;y++) for (let x=x0;x<x1;x++) out.writeUInt32LE(color,4*(y*w+x));
  }
  return out;
}
async function nested(src,w,h,levels) {
  if (levels===1) return src;
  const out=Buffer.from(src),scale=Math.max(.72,.08**(1/(levels-1)));
  for (let i=1;i<levels;i++) {
    const W=Math.max(1,round(w*scale**i)),H=Math.max(1,round(h*scale**i));
    const layer=await resize(src,w,h,W,H);
    const data=bilinear(layer,W,H,coordinateMap(W,H,'旋转',-7*i));
    const left=Math.floor((w-W)/2),top=Math.floor((h-H)/2);
    for (let y=0,p=0;y<H;y++) for (let x=0;x<W;x++,p+=4) {
      const q=4*((y+top)*w+x+left),a=data[p+3]/255,b=(1-a)*out[q+3]/255;
      if (!a) continue;
      for (let j=0;j<3;j++) out[q+j]=Math.round((data[p+j]*a+out[q+j]*b)/(a+b));
      out[q+3]=Math.round(255*(a+b));
    }
  }
  return out;
}
function operation(w,h,name,value) {
  switch(name) {
    case '半调': return src=>monochrome(src,w,h,Math.floor(value));
    case '抖动': return src=>monochrome(src,w,h,0);
    case '故障': return (src,index)=>shifted(src,w,h,value/100,index);
    case 'CRT': return src=>shifted(src,w,h,0,0);
    case '马赛克': return src=>mosaic(src,w,h,Math.floor(value));
    case '嵌套': return src=>nested(src,w,h,value);
  }
  if (name.endsWith('对称')||name.endsWith('翻转')||name.endsWith('镜像')) return src=>reflect(src,w,h,name);
  const map=coordinateMap(w,h,name,value);
  return src=>bilinear(src,w,h,map);
}
module.exports={resize,operation};
