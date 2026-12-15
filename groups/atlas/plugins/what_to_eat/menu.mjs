// Each item has one home. Broader filters include their subcategories without
// giving dishes that match multiple filters extra weight in the full menu.
const menu = {
  早餐: '豆浆油条 煎饼果子 鲜肉小笼包 鸡蛋灌饼 葱油饼 糯米烧麦 牛肉锅贴 鲜虾肠粉 胡辣汤配水煎包 紫米饭团 豆腐脑配烧饼 手抓饼加蛋 鸡蛋三明治 奶黄包 酸奶燕麦杯 生煎包',
  正餐: '鱼香肉丝 宫保鸡丁 小炒黄牛肉 西红柿炒鸡蛋 青椒肉丝 回锅肉 麻婆豆腐 糖醋里脊 酸菜鱼 黄豆焖猪蹄 口水鸡 土豆炖牛腩 梅菜扣肉 蒜蓉粉丝蒸虾 地三鲜 香菇滑鸡 红烧排骨 清蒸鲈鱼 红烧肉 酸辣土豆丝 醋溜白菜 家常豆腐 手撕包菜 尖椒炒鸡蛋',
  面: '兰州牛肉面 武汉热干面 重庆小面 油泼面 葱油拌面 番茄鸡蛋面 老北京炸酱面 红烧牛肉面 担担面 鸡蛋炒挂面 扁豆焖面 炸酱刀削面 泡面加蛋加火腿肠',
  粉: '柳州螺蛳粉 桂林米粉 酸辣粉 长沙牛肉粉 南昌拌粉 广州炒河粉 鸡蛋炒米粉 肠旺粉 榨菜肉丝粉',
  粥: '皮蛋瘦肉粥 鲜虾砂锅粥 香菇鸡丝粥 南瓜小米粥 牛肉生滚粥',
  快餐外卖: '黄焖鸡米饭 沙县鸭腿饭 隆江猪脚饭 香菇鸡肉蒸饺 台式卤肉饭 黑椒牛柳盖饭 广式烧鸭饭 脆皮鸡腿饭 蛋炒饭 麻辣烫 咖喱鸡肉饭 腊味煲仔饭 香辣鸡腿堡 照烧鸡排饭 麻辣香锅 木桶饭配辣椒炒肉 沙县拌面蒸饺 拼好饭随机盲盒 便利店关东煮+饭团 肉夹馍 土豆丝盖浇饭 番茄炒蛋盖饭 两荤一素盒饭 烧茄子盖饭 辣椒炒肉盖饭 卤蛋豆干饭 韭菜盒子',
  火锅: '重庆牛油火锅 潮汕牛肉火锅 番茄牛腩火锅 铜锅涮羊肉 猪肚鸡火锅 椰子鸡火锅 菌汤火锅 串串香火锅 贵州酸汤鱼火锅 羊蝎子火锅',
  烧烤: '炭烤羊肉串 烤鸡翅 蒜蓉烤生蚝 烤茄子 烤五花肉 烤鱿鱼须 烤牛肉串 烤鸡脆骨 烤扇贝 烤大虾',
  日料: '豚骨拉面 日式咖喱猪排饭 三文鱼寿司 牛肉寿喜锅 鸡肉亲子丼 叉烧乌冬面 鳗鱼饭 天妇罗盖饭',
  韩餐: '石锅拌饭 韩式炸鸡 泡菜豆腐汤 部队锅 韩式烤肉 辣炒年糕 芝士排骨 紫菜包饭',
  西餐: '番茄肉酱意面 黑椒牛排 玛格丽特披萨 芝士牛肉汉堡 奶油培根意面 夏威夷披萨 海鲜焗饭 蘑菇烩饭',
  轻食: '鸡胸肉沙拉 牛油果鸡蛋吐司 全麦鸡肉卷 金枪鱼三明治 虾仁藜麦碗 凯撒沙拉 烟熏三文鱼贝果 藜麦牛肉沙拉',
  夜宵: '锡纸花甲粉 烤冷面 臭豆腐 章鱼小丸子 萝卜牛杂 铁板鱿鱼 蒜蓉小龙虾 炸串 狼牙土豆 鸡蛋炒面 红油抄手 香辣鸭脖 炸鸡排 关东煮 酱香饼 鲜肉小馄饨',
  奶茶: '珍珠奶茶 芋泥波波奶茶 茉莉奶绿 烤奶 乌龙奶茶 港式奶茶',
  咖啡: '冰美式 生椰拿铁 燕麦拿铁 卡布奇诺 摩卡 馥芮白',
  饮品: '手打柠檬茶 葡萄冰沙 蜂蜜柚子茶',
  甜点: '葡式蛋挞 巴斯克芝士蛋糕 提拉米苏 芒果班戟 抹茶千层',
};

export const dishes = Object.entries(menu).flatMap(([category, names]) =>
  names.split(' ').map(name => ({ name, category })));

export const categories = ['早餐', '正餐', '面粉粥', '快餐外卖', '火锅烧烤', '日韩料理', '西餐轻食', '夜宵', '下午茶'];
const mains = ['正餐', '面粉粥', '快餐外卖', '火锅烧烤', '日韩料理', '西餐轻食'];
const includes = new Map([
  ['面粉粥', ['面', '粉', '粥']], ['火锅烧烤', ['火锅', '烧烤']],
  ['日韩料理', ['日料', '韩餐']], ['西餐轻食', ['西餐', '轻食']],
  ['饮品', ['咖啡', '奶茶']], ['下午茶', ['饮品', '甜点']],
  ['午餐', mains], ['晚餐', mains],
]);
const aliases = new Map([
  ['早饭', '早餐'], ['早点', '早餐'], ['午饭', '午餐'], ['晚饭', '晚餐'],
  ['中餐', '正餐'], ['通用', '正餐'], ['正餐/通用', '正餐'], ['正餐/中餐', '正餐'],
  ['面条', '面'], ['米粉', '粉'], ['快餐', '快餐外卖'], ['外卖', '快餐外卖'],
  ['日韩', '日韩料理'], ['韩料', '韩餐'], ['夜宵小吃', '夜宵'], ['小吃', '夜宵'], ['宵夜', '夜宵'],
  ['喝什么', '饮品'], ['饮料', '饮品'], ['下午茶/饮品', '下午茶'], ['下午茶/奶茶咖啡', '下午茶'],
  ['甜品', '甜点'], ['全池', '随便'], ['全部', '随便'],
]);

export const filters = new Set([...Object.keys(menu), ...includes.keys()]);
export function resolveFilter(input) {
  const key = aliases.get(input) ?? input;
  if (key === '随便' || filters.has(key)) return key;
}

export function matches(filter, category) {
  return filter === '随便' || filter === category ||
    (includes.get(filter) ?? []).some(child => matches(child, category));
}

export function mealAt(timestamp) {
  const local = new Date(timestamp + 8 * 60 * 60 * 1000);
  const minute = local.getUTCHours() * 60 + local.getUTCMinutes();
  if (minute < 300 || minute >= 1290) return '夜宵';
  if (minute < 600) return '早餐';
  if (minute < 870) return '午餐';
  if (minute < 1020) return '下午茶';
  return '晚餐';
}

// Use fresh items first, then make the oldest recent choices eligible one at
// a time. Even for a tiny filter, a dish can only be drawn once per request.
export function choose(pool, count, recent, random) {
  const eligible = pool.filter(item => !recent.includes(item.name));
  for (const name of recent) {
    if (eligible.length >= count) break;
    const item = pool.find(entry => entry.name === name);
    if (item) eligible.push(item);
  }
  const picks = [];
  while (picks.length < count && eligible.length) {
    const index = Math.floor(random() * eligible.length);
    picks.push(eligible.splice(index, 1)[0]);
  }
  return picks;
}
