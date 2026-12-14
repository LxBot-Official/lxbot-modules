'use strict';
// Hanari_Tsumugi_Ver0 a674806f: closed flight, reference squash and soft regional twitch.
const { randomBytes } = require('node:crypto');
const { clamp, fillMap, bilinear, project, premultiply } = require('./geometry.cjs');
const { round, periodic, flightSteps, bounceBox } = require('./timeline.cjs');
function random(seed = randomBytes(4).readUInt32LE()) {
  return () => {
    let z = seed = (seed+0x6D2B79F5) | 0;
    z = Math.imul(z^(z>>>15),z|1);
    z ^= z+Math.imul(z^(z>>>7),z|61);
    return ((z^(z>>>14))>>>0)/4294967296;
  };
}
function signal(rng,count,amplitude) {
  const key = () => (rng()*2-1)*amplitude;
  const first=key(), values=[];
  let from=first;
  while (values.length<count) {
    const length=Math.min(1+Math.floor(rng()*8),count-values.length);
    const to=values.length+length===count?first:key(),smooth=rng()<.5;
    for (let i=0;i<length;i++) {
      const t=i/length;
      values.push(from+(to-from)*(smooth?t*t*(3-2*t):t));
    }
    from=to;
  }
  const offset=Math.floor(rng()*count);
  return values.slice(offset).concat(values.slice(0,offset));
}
function closePath(points,length) {
  const begin=points.length-length;
  for (let axis=0;axis<2;axis++) {
    const p0=points[begin][axis],p1=points[0][axis];
    const v0=(p0-points[begin-1][axis])*length,v1=(points[1][axis]-p1)*length;
    for (let i=0;i<length;i++) {
      const t=i/length,t2=t*t,t3=t2*t;
      points[begin+i][axis]=(2*t3-3*t2+1)*p0+(t3-2*t2+t)*v0+(-2*t3+3*t2)*p1+(t3-t2)*v1;
    }
  }
}
function motion(strength,seed) {
  const base=random(seed),count=25+Math.floor(base()*51),power=(strength/10)**.65;
  const streams=Array.from({length:8},()=>random(base()*4294967296|0));
  const channels=streams.slice(0,7).map((rng,i) => {
    const keys=signal(rng,count,.15+(i<3?1.15:.95)*power);
    return i<3?keys.map(Math.exp):keys;
  });
  const rng=streams[7], integer=(lo,hi)=>lo+Math.floor(rng()*(hi+1-lo));
  const uniform=(lo,hi)=>lo+(hi-lo)*rng();
  const reflect = pos => 1.35-Math.abs(((pos+.35)%3.4+3.4)%3.4-1.7);
  let x=.5,y=.5,angle=uniform(-Math.PI,Math.PI);
  const segments=[],points=[];
  for (let i=0;i<count;) {
    const length=integer(2,8);
    segments.push({length,curved:rng()<.5}); i+=length;
  }
  if (segments.every(s=>s.curved===segments[0].curved)) segments[integer(1,segments.length-1)].curved=!segments[0].curved;
  for (const {length,curved} of segments) {
    angle+=uniform(-Math.PI,Math.PI);
    const turn=uniform(-20,20)*(.3+power);
    for (let i=0;i<length && points.length<count;i++) {
      if (curved) angle+=turn*.04+uniform(-.4,.4)*power;
      const step=uniform(.02,3.8)*(.1+power)*1.5*(strength>10?3:1)*.04;
      x=reflect(x+Math.cos(angle)*step); y=reflect(y+Math.sin(angle)*step);
      points.push([x,y]);
    }
  }
  closePath(points,integer(6,Math.min(12,Math.floor(count/3))));
  return points.map(([x,y],i)=>[x,y,...channels.map(c=>c[i])]);
}
function flightMatrix(w,h,pose,fit) {
  const [x,y,wide,tall,scale,sx,sy,nx,ny]=pose;
  let X=w*x,Y=h*y,A=w*wide*scale*.5,B=h*tall*scale*.5;
  if (fit) {
    let minX=Infinity,maxX=-Infinity,minY=Infinity,maxY=-Infinity;
    for (const u of [-.5,.5]) for (const v of [-.5,.5]) {
      const z=1+nx*u+ny*v,px=X+A*(u+sx*v)/z,py=Y+B*(v+sy*u)/z;
      minX=Math.min(minX,px); maxX=Math.max(maxX,px);
      minY=Math.min(minY,py); maxY=Math.max(maxY,py);
    }
    const mx=Math.min(1,(w-1)/2),my=Math.min(1,(h-1)/2),dx=maxX-minX,dy=maxY-minY;
    const scale=Math.min(1,(w-2*mx)/Math.max(dx,1e-12),(h-2*my)/Math.max(dy,1e-12));
    X=(X-minX)*scale+Math.max(mx,Math.min(minX*scale,w-mx-dx*scale));
    Y=(Y-minY)*scale+Math.max(my,Math.min(minY*scale,h-my-dy*scale));
    A*=scale; B*=scale;
  }
  // Invert placement, perspective and normalisation analytically. Homogeneous
  // co-ordinates allow us to use the adjugate and skip dividing by det.
  const g=(sy*ny-nx)/A,j=(sx*nx-ny)/B,k=1-sx*sy-g*X-j*Y;
  return [w*(1/A+.5*g),w*(-sx/B+.5*j),w*(-X/A+sx*Y/B+.5*k),
    h*(-sy/A+.5*g),h*(1/B+.5*j),h*(sy*X/A-Y/B+.5*k),g,j,k];
}
function fields(w,h,strength,seed) {
  const rng=random(seed),normal=()=>Math.sqrt(-2*Math.log(1-rng()))*Math.cos(2*Math.PI*rng());
  const r=Math.min(1,192/Math.max(w,h)),gw=Math.max(1,round(w*r)),gh=Math.max(1,round(h*r));
  const radius=Math.sqrt(w*h/85), cells=[];
  for (let j=0;j<85;j++) {
    const params=Array.from({length:7},()=>[normal()*.13*radius,normal()*.13*radius,normal()*.16,normal()*.08,normal()*.08]);
    const means=params[0].map((_,k)=>params.reduce((a,b)=>a+b[k],0)/7);
    const transforms=params.map(p=>{
      const [u,v,a,sx,sy]=p.map((z,i)=>(z-means[i])*strength),c=Math.cos(a),s=Math.sin(a);
      return [u,v,c*(1+sx)-1,s,c*(1+sy)-1];
    });
    cells.push({ x:rng()*(w-1),y:rng()*(h-1),transforms });
  }
  const maps=Array.from({length:7},()=>new Float32Array(2*gw*gh)), distances=new Float64Array(85);
  for (let j=0,index=0;j<gh;j++) for (let i=0;i<gw;i++,index+=2) {
    const x=i*(w-1)/Math.max(1,gw-1),y=j*(h-1)/Math.max(1,gh-1);
    const px=x+radius*.17*Math.sin(y/radius*2+Math.sin(x/radius));
    const py=y+radius*.17*Math.sin(x/radius*2+Math.cos(y/radius));
    let nearest=Infinity, total=0;
    for (let k=0;k<85;k++) {
      const {x:cx,y:cy}=cells[k];
      distances[k]=(px-cx)**2+(py-cy)**2;
      nearest=Math.min(nearest,distances[k]);
    }
    for (let k=0;k<85;k++) {
      const weight=Math.exp((nearest-distances[k])/(radius*radius*.20));
      if (weight<1e-15) continue;
      const cell=cells[k], dx=x-cell.x,dy=y-cell.y;
      total+=weight;
      for (let s=0;s<7;s++) {
        const [u,v,cx,sin,cy]=cell.transforms[s];
        maps[s][index]+=(cx*dx-sin*dy+u)*weight;
        maps[s][index+1]+=(sin*dx+cy*dy+v)*weight;
      }
    }
    for (const map of maps) { map[index]/=total; map[index+1]/=total; }
  }
  return { maps,gw,gh };
}
function twitchMap(w,h,grid,state) {
  const {maps,gw,gh}=grid, field=maps[state];
  return fillMap(w,h,(x,y,out)=>{
    const u=clamp((x+.5)*gw/w-.5,gw-1), v=clamp((y+.5)*gh/h-.5,gh-1);
    const x0=u|0,y0=v|0,dx=u-x0,dy=v-y0;
    const a=2*(x0+y0*gw),b=x0+1<gw?2:0,c=y0+1<gh?2*gw:0;
    for (let i=0;i<2;i++) {
      const p=a+i;
      out[i]=(i?y:x)+(1-dy)*((1-dx)*field[p]+dx*field[p+b])+dy*((1-dx)*field[p+c]+dx*field[p+b+c]);
    }
  });
}
function planMotion(name,value,delays,seed) {
  if (name==='乱飞') {
    const poses=motion(value,seed);
    return { poses,steps:flightSteps(delays,poses.length),maxArea:Math.floor(24000000/75) };
  }
  const steps=periodic(delays,name==='抽搐');
  return { steps,maxArea:Math.floor(12000000/steps.length) };
}
function animate({frames,w,h},name,value,{steps,poses}) {
  const output=new Array(steps.length);
  if (name==='抽搐') {
    const grid=fields(w,h,value);
    for (let s=0;s<7;s++) {
      const map=twitchMap(w,h,grid,s);
      steps.forEach(({state,src},i)=>{ if (state===s) output[i]=bilinear(frames[src],w,h,map); });
    }
  } else {
    const cache=new Map();
    steps.forEach(({src,state},i)=>{
      if (!cache.has(src)) cache.set(src,premultiply(frames[src]));
      let matrix;
      if (poses) matrix=flightMatrix(w,h,poses[state],value===1);
      else {
        const {width,height,left,top}=bounceBox(w,h,value,state);
        matrix=[w/width,0,-left*w/width,0,h/height,-top*h/height];
      }
      output[i]=project(cache.get(src),w,h,matrix);
    });
  }
  return { w,h,frames:output,delays:steps.map(step=>step.ms),loop:0 };
}
module.exports = { random,signal,closePath,motion,flightMatrix,fields,planMotion,animate };
