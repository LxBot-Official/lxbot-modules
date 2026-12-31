'use strict';

const { h } = require('@lxbot/plugin-sdk');
const { mkdir, readdir, unlink } = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { snapshot } = require('./timeline.cjs');
const { render } = require('./card.cjs');

const dir = '/workspace/out/new_year';
async function cardPath() {
  await mkdir(dir, { recursive: true });
  const now = Date.now();
  // Leave recent files intact until the host has copied them for delivery.
  for (const name of await readdir(dir)) {
    const match = /^(\d+)-[a-f0-9-]{36}\.png$/.exec(name);
    if (match && now - Number(match[1]) > 86400000) await unlink(`${dir}/${name}`).catch(() => {});
  }
  return `${dir}/${now}-${randomUUID()}.png`;
}

exports.apply = ctx => {
  ctx.command('跨年', '全球跨年进度和下一站倒计时', { permission: 'all' })
    .action(async () => {
      const view = snapshot(ctx.wake.now());
      const path = await cardPath();
      await render(view, path);
      const { done, rows, year, next, left } = view;
      return h.image(path, `${done}/${rows.length} 站已到 ${year}。` + (next
        ? `下一站：${next.names}，北京时间 ${next.when}，还有 ${left}` : '新年快乐！'));
    });
};
