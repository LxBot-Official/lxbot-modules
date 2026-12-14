'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { h } = require('@lxbot/plugin-sdk');
const { registerSymmetry,findTargetImage,withoutMentions } = require('./symmetry.cjs');
const { registerSpeed } = require('./speed.cjs');
const { catalog,parse } = require('./catalog.cjs');
const { ImageError } = require('./timeline.cjs');
const execFileAsync = promisify(execFile);
const HELP_FILE = path.join(__dirname,'help.png');
const USAGE = '请引用图片或把图片和指令一起发，例如「弹跳2」或「/图片处理 旋转90 弹跳」。发 /图片处理 查看用法。';
const PROCESSOR = require.resolve('./render.cjs');
async function cleanup(dir) {
  const cutoff=Date.now()-86400000;
  for (const file of await fs.readdir(dir)) {
    if (!/^effect-[a-f0-9-]{36}-[0-3]\.(?:gif|png)$/.test(file)) continue;
    const target=path.join(dir,file);
    if ((await fs.stat(target)).mtimeMs<cutoff) await fs.unlink(target);
  }
}
function apply(ctx,config={}) {
  const outDir=config.outDir??'/workspace/out/image-tools';
  // The SDK serves media from the workspace. Refresh the bundled image atomically
  // so concurrent requests and plugin upgrades cannot send a partial or stale PNG.
  async function help() {
    const output=path.join(outDir,'图片处理帮助.png');
    const temp=path.join(outDir,`help-${randomUUID()}.tmp`);
    await fs.mkdir(outDir,{recursive:true});
    try {
      await fs.copyFile(HELP_FILE,temp,fs.constants.COPYFILE_EXCL);
      await fs.rename(temp,output);
    } catch (e) {
      await fs.unlink(temp).catch(()=>{});
      throw e;
    }
    return h.image(output,'图片处理帮助');
  }
  let busy=false,nextCleanup=0;
  async function execute(input,steps,session) {
    if (busy) return '上一张图片还在处理，请稍后重试。';
    busy=true;
    const base=path.join(outDir,`effect-${randomUUID()}`);
    let success=false;
    try {
      await fs.mkdir(outDir,{recursive:true});
      if (Date.now()>=nextCleanup) {
        nextCleanup=Date.now()+3600000;
        await cleanup(outDir).catch(()=>{});
      }
      // The CPU-heavy per-pixel loops run off the shared chat event loop. No shell.
      const {stdout,stderr}=await execFileAsync(process.execPath,[PROCESSOR,input,JSON.stringify(steps),base],{
        signal:session.signal, timeout:65000,killSignal:'SIGKILL',maxBuffer:128*1024,
      });
      const {files,notes,error}=JSON.parse(stdout);
      if (error) {
        if (stderr) ctx.logger('image_tools').warn(stderr.slice(0,240));
        return error;
      }
      const elements=files.map(({file,label})=>h.image(file,label));
      if (notes.length) elements.unshift(h.text(notes.join('\n')+'\n'));
      success=true;
      return elements;
    } catch(e) {
      if (session.signal?.aborted) throw e;
      ctx.logger('image_tools').error('Image worker failed',e.message);
      return e.killed?'图片处理超时，请减小尺寸或减少步骤。':'图片处理失败，请重发原图或换一张小些的图片。';
    } finally {
      if (!success) for (let i=0;i<4;i++) for (const ext of ['png','gif']) await fs.unlink(`${base}-${i}.${ext}`).catch(()=>{});
      busy=false;
    }
  }
  function request(session,text,shortcut=false) {
    let steps,error;
    try { steps=parse(text); }
    catch (e) {
      if (!(e instanceof ImageError)) throw e;
      error=e.message;
    }
    if (!steps && !error) return shortcut?null:'未识别图片指令，请发 /图片处理 查看用法。';
    const input=findTargetImage(session);
    if (!input && shortcut) return null;
    if (shortcut) session.consume();
    if (error) return error;
    return input ? execute(input,steps,session) : USAGE;
  }
  ctx.command('图片处理 [recipe:text]','查看图片处理用法或执行连招',{permission:'all'})
    .alias('图片help').action(({session},raw)=>{
      const text=withoutMentions(raw??'',session).trim();
      return !text || /^(help|帮助|\?)$/i.test(text)?help():request(session,text);
    });
  const symmetryShortcut=registerSymmetry(ctx,config);
  const speedShortcut=registerSpeed(ctx,config);
  for (const def of catalog.values()) {
    if (def.name==='对称' || def.name==='倍速') continue;
    const name=def.name==='镜像'?'镜像拼接':def.name==='CRT'?'crt':def.name;
    const cmd=ctx.command(`${name} [args:text]`, `图片处理·${name}`, {permission:'all'});
    if (def.aliases.length) cmd.alias(...def.aliases);
    cmd.action(({session},args)=>request(session,`${def.name} ${withoutMentions(args??'',session)}`));
  }
  ctx.middleware((session,next)=>{
    if (session.nativeShare || !session.content || session.content.length>1024) return next();
    const text=withoutMentions(session.content,session);
    if (/^图片help$/i.test(text.trim())) { session.consume(); return help(); }
    return symmetryShortcut(session) ?? speedShortcut(session) ?? request(session,text,true) ?? next();
  });
}
module.exports = {name:'image_tools',apply};
