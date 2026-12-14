'use strict';
// Rebuild with `node help.cjs` from the plugin directory using Noto Sans CJK SC.
// Only the bundled, pre-rendered PNG is needed when a help request comes in.
const path = require('node:path');
const { catalog } = require('./catalog.cjs');
const directions = '左 右 上 下 四向';
const units = {
  缩放:' 倍', 宽:' 倍', 高:' 倍', 倍速:' 倍', 旋转:'°', 万花筒:' 折', 嵌套:' 层',
  马赛克:' 像素', 半调:' 像素', 波浪:' 像素',
};
function rangeFor(name) {
  if (name === '对称' || name === '/镜像') return directions;
  if (name === '加速' || name === '减速') return '—';
  const { range } = catalog.get(name);
  if (!range) return '—';
  const [lo,hi,kind] = range;
  if (kind === 'abs') return `−${hi}～−${lo}\n${lo}～${hi}`;
  const unit = units[name] ?? '';
  const start = String(lo).replace('-', '−') + (unit === '°' ? unit : '');
  return `${start}～${hi}${unit}${kind === 'integer' ? ' 整数' : ''}`;
}
const sections = [
  ['单独使用', [
    ['对称', '默认四向各出一张'],
    ['/镜像', '同 /对称，默认四向'],
    ['镜像', '上下、左右各拼一张\n也可发 /镜像拼接'],
    ['翻转', '上下、左右各翻一张'],
    ['斜对称', '沿对角线生成四张图'],
    ['随机效果', '随机组合 2～36 步'],
  ]],
  ['对称指令', [
    ['左对称', '保留左半，映到右边'],
    ['右对称', '保留右半，映到左边'],
    ['上对称', '保留上半，映到下方'],
    ['下对称', '保留下半，映到上方'],
    ['左上对称', '右上三角映到左下'],
    ['右上对称', '右下三角映到左上'],
    ['左下对称', '左上三角映到右下'],
    ['右下对称', '左下三角映到右上'],
  ]],
  ['变形指令', [
    ['缩放', '宽高等比缩放'],
    ['宽', '只改宽度'],
    ['高', '只改高度'],
    ['旋转', '正数顺时针旋转'],
    ['液化', '正值让中心鼓起，负值让中心收缩'],
    ['反液化', '正值向外推四角，负值向内收拢'],
    ['螺旋', '扭转中心，1 为半圈'],
    ['引力', '将画面向中心挤压'],
    ['波浪', '沿水平方向波动'],
    ['果冻', '横纵交错拉伸'],
    ['万花筒', '扇形镜像拼出花纹'],
    ['嵌套', '逐层缩小、旋转叠放'],
  ]],
  ['画风指令', [
    ['故障', '色彩分离、横条错位'],
    ['马赛克', '方块打码，向下取整'],
    ['半调', '黑白网点，向下取整'],
    ['抖动', '用黑白散点表现明暗'],
    ['CRT', '老电视扫描线和暗角'],
  ]],
  ['动画指令', [
    ['乱飞', '随机飞动、缩放变形'],
    ['弹跳', '上下弹动，挤压回弹'],
    ['抽搐', '画面局部快速抖动'],
  ]],
  ['播放指令', [
    ['倒放', '从尾帧播到首帧'],
    ['乒乓', '先正放，再倒放'],
    ['倍速', '单发「/倍速 4」\n连招「弹跳 2倍速」'],
    ['加速', '以 2 倍速度播放'],
    ['减速', '以 0.5 倍速度播放'],
  ]],
].map(([title,rows])=>[title,rows.map(([name,desc])=>[name,rangeFor(name),desc])]);
const intro = [
  '引用图片或随图发送指令，如「弹跳2」或「/弹跳 2」',
  '数值默认 1，输入时省略单位。— 表示无参数。',
  '左对称 液化0.5 弹跳2 2倍速',
  '用空格分步，从左到右最多 36 步。可在开头加 /图片处理。',
];
const tips = [
  '「倍速4」「加速」「减速」单独发时仅支持 GIF。',
  '斜向可简写，如「左上斜」。/sym、/symmetry 同 /对称。',
];
module.exports={sections,intro,tips};
if (require.main === module) {
  require('./make-help.cjs')({sections,intro,tips},path.join(__dirname,'help.png'))
    .then(console.log).catch(err=>{console.error(err); process.exitCode=1;});
}
