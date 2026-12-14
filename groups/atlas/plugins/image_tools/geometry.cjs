'use strict';
// Inverse maps follow Hanari_Tsumugi_Ver0, features/image/geometry.py.
const clamp = (v,high) => Math.min(high, Math.max(0,v));
const PI = Math.PI;
// Invert the radial flow clock on a cosine grid. Linear lookup
// interpolates pixels on this nonuniform grid via a small binary search.
function pressure(duration,outside) {
  const clock = outside ? r => .25*(-1/r+1/(1-r)+2*(Math.log(r)-Math.log1p(-r))) :
    r => Math.log(r)-.5*Math.log(1-r*r)+.5/(1-r*r);
  const n=65536, grid=new Float64Array(n+1), flow=new Float64Array(n+1);
  grid[n] = flow[n] = 1;
  for (let i=1; i<n; i++) {
    grid[i] = (1-Math.cos(i*PI/n))/2;
    const target = clock(grid[i])-duration;
    let a=0,b=1;
    for (let j=0;j<56;j++) {
      const mid=(a+b)/2;
      if (clock(mid)<target) a=mid; else b=mid;
    }
    flow[i]=(a+b)/2;
  }
  return t => {
    let lo=0, hi=n;
    while (hi-lo>1) {
      const mid=(lo+hi)>>>1;
      if (grid[mid]<=t) lo=mid; else hi=mid;
    }
    return flow[lo]+(flow[hi]-flow[lo])*(t-grid[lo])/(grid[hi]-grid[lo]);
  };
}
function fillMap(w,h,position,transparent=false) {
  const map = new Float32Array(w*h*2);
  const point = [0,0];
  for (let y=0,i=0;y<h;y++) for (let x=0;x<w;x++,i+=2) {
    position(x,y,point);
    if (transparent && (point[0]<0 || point[0]>w-1 || point[1]<0 || point[1]>h-1)) { map[i]=-1; continue; }
    map[i]=clamp(point[0],w-1);
    map[i+1]=clamp(point[1],h-1);
  }
  return map;
}
function coordinateMap(w,h,name,value) {
  const cx=(w-1)/2,cy=(h-1)/2,radius=Math.hypot(cx,cy)||1;
  const angle=value*PI/180, sector=2*PI/value, exponent=1/(1+.03*value)-1;
  const exterior = name==='反液化';
  const flow = (name==='液化' || exterior) && cx && cy ? pressure(value,exterior) : null;
  return fillMap(w,h,(x,y,out) => {
    const dx=x-cx,dy=y-cy;
    let mx=x,my=y;
    switch(name) {
      case '液化': case '反液化': {
        if (!flow) break;
        const r=Math.hypot(dx/cx,dy/cy),box=Math.max(Math.abs(dx/cx),Math.abs(dy/cy));
        let delta=0;
        if (!exterior && r<1 && r>0) delta=flow(r)/r-1;
        if (exterior && r>1 && box<1) {
          const span=r/box-1,t=(r-1)/span;
          delta=(flow(t)-t)*span/r;
        }
        mx+=dx*delta; my+=dy*delta; break;
      }
      case '旋转': case '螺旋': {
        const a=name==='旋转'?angle:PI*value*(1-Math.hypot(dx,dy)/radius)**2;
        const cos=Math.cos(a),sin=Math.sin(a);
        mx=cx+dx*cos+dy*sin; my=cy+dy*cos-dx*sin;
        if (name==='旋转' && value%90===0) { mx=Math.floor(mx+.50000001); my=Math.floor(my+.50000001); }
        break;
      }
      case '引力': {
        const r=Math.max(Math.abs(dx)/Math.max(.5,cx),Math.abs(dy)/Math.max(.5,cy),1e-8);
        const k=r**exponent;
        mx=cx+dx*k; my=cy+dy*k; break;
      }
      case '万花筒': {
        const r=Math.hypot(dx,dy),theta=(Math.atan2(dy,dx)+2*PI)%(2*PI);
        const index=Math.floor(theta/sector),phi=theta-index*sector;
        const a=(index%2 ? sector-phi : phi)*PI/(2*sector);
        mx=cx+r*Math.cos(a); my=cy+r*Math.sin(a); break;
      }
      case '果冻':
        mx+=dx*value/200*Math.sin(2*PI*dy/Math.max(1,h/2));
        my+=dy*value/200*Math.sin(2*PI*dx/Math.max(1,w/2)); break;
      case '波浪': mx+=value*Math.sin(2*PI*dy/Math.max(1,h/6)); break;
      default: throw new Error('Unknown map');
    }
    out[0]=mx; out[1]=my;
  },name==='旋转');
}
function bilinear(src,w,h,map) {
  const dst=Buffer.alloc(w*h*4);
  for (let i=0;i<w*h;i++) {
    const x=map[2*i], y=map[2*i+1];
    if (x<0) continue;
    const x0=x|0,y0=y|0,u=x-x0,v=y-y0;
    const a=(y0*w+x0)*4,b=x0+1<w?4:0,c=y0+1<h?4*w:0;
    for (let j=0;j<4;j++) {
      const p=a+j;
      const top=src[p]+u*(src[p+b]-src[p]);
      const bot=src[p+c]+u*(src[p+b+c]-src[p+c]);
      dst[4*i+j]=top+(bot-top)*v+.5;
    }
  }
  return dst;
}
// Pillow's interpolating cubic (a = -1), applied to premultiplied RGBA.
function cubic(a,b,c,d,t) { return b+t*(c-a+t*(2*(a-b)+c-d+t*(b-a-c+d))); }
function premultiply(frame) {
  const out=Buffer.from(frame);
  for (let i=0;i<out.length;i+=4) {
    const a=out[i+3];
    if (a!==255) for (let k=i;k<i+3;k++) out[k]=Math.floor((out[k]*a+127)/255);
  }
  return out;
}
function row(src,p,x0,x1,x2,x3,u) { return cubic(src[p+x0],src[p+x1],src[p+x2],src[p+x3],u); }
// Matrix maps destination pixel centres to source edge coordinates. Render into
// the fixed canvas even when a high-strength transform stretches far outside it.
function project(src,w,h,matrix) {
  const [a,b,c,d,e,f,g=0,j=0,k=1]=matrix;
  const out=Buffer.alloc(w*h*4),stride=w*4;
  for (let y=0,p=0;y<h;y++) {
    const ay=b*(y+.5)+c, by=e*(y+.5)+f, cy=j*(y+.5)+k;
    for (let x=0;x<w;x++,p+=4) {
      const den=g*(x+.5)+cy;
      let sx=(a*(x+.5)+ay)/den,sy=(d*(x+.5)+by)/den;
      if (!(sx>=0 && sx<w && sy>=0 && sy<h)) continue;
      sx-=.5; sy-=.5;
      const ix=Math.floor(sx),iy=Math.floor(sy),u=sx-ix,v=sy-iy;
      const x0=clamp(ix-1,w-1)*4,x1=clamp(ix,w-1)*4,x2=clamp(ix+1,w-1)*4,x3=clamp(ix+2,w-1)*4;
      const y0=clamp(iy-1,h-1)*stride,y1=clamp(iy,h-1)*stride,y2=clamp(iy+1,h-1)*stride,y3=clamp(iy+2,h-1)*stride;
      for (let channel=3;channel>=0;channel--) {
        const value=clamp(cubic(row(src,y0+channel,x0,x1,x2,x3,u),row(src,y1+channel,x0,x1,x2,x3,u),
          row(src,y2+channel,x0,x1,x2,x3,u),row(src,y3+channel,x0,x1,x2,x3,u),v),255)|0;
        const alpha=out[p+3];
        out[p+channel]=channel===3 || alpha===255 || alpha===0 ? value : Math.min(255,value*255/alpha);
      }
    }
  }
  return out;
}
function reflect(src,w,h,label) {
  const W=label==='向左镜像'?2*w:w, H=label==='向上镜像'?2*h:h;
  const dst=Buffer.alloc(W*H*4),n=Math.max(w,h)-1;
  for (let y=0,i=0;y<H;y++) for (let x=0;x<W;x++,i+=4) {
    let col=x,r=y;
    switch(label) {
      case '上下翻转': r=h-y-1; break;
      case '左右翻转': col=w-x-1; break;
      case '向上镜像': r=y<h?h-y-1:y-h; break;
      case '向左镜像': col=x<w?w-x-1:x-w; break;
      case '左对称': col=Math.min(x,w-x-1); break;
      case '右对称': col=Math.max(x,w-x-1); break;
      case '上对称': r=Math.min(y,h-y-1); break;
      case '下对称': r=Math.max(y,h-y-1); break;
      case '左上对称': case '右下对称':
        if (label==='左上对称'? x<y : x>y) { col=y;r=x; } break;
      case '右上对称': case '左下对称':
        if (label==='右上对称'? x+y<n : x+y>=n) { col=n-y;r=n-x; } break;
      default: throw new Error('Unknown reflection');
    }
    if (col>=0 && col<w && r>=0 && r<h) dst.writeUInt32LE(src.readUInt32LE((r*w+col)*4),i);
  }
  return dst;
}
module.exports = { clamp,pressure,fillMap,coordinateMap,bilinear,premultiply,project,reflect };
