"use strict";

// The old records and snapshot keys remain the primary accounts. Alternate
// accounts can outlive the primary and never become primary implicitly.
function accountKey(record) {
  return record.isAlt ? `alt:${record.userId}:${record.friendCode}` : record.userId;
}

function altsFor(store, userId) {
  const alts = store.alts?.[userId];
  return Array.isArray(alts) ? alts : [];
}

// Labels are derived for each read, never stored in a nickname. Place them
// first so the card's ellipsis cannot obscure the account type.
function accountIndex(store) {
  const index = Object.assign(Object.create(null), store.records);
  for (const userId of Object.keys(store.alts || {})) {
    const alts = altsFor(store, userId);
    if (!alts.length) continue;
    const main = store.records[userId];
    if (main) index[userId] = { ...main, displayName: `【主号】${main.displayName}`, accountLabel: "主号" };
    for (const [i, alt] of alts.entries()) {
      const accountLabel = alts.length === 1 ? "小号" : `小号${i + 1}`;
      const displayName = `【${accountLabel}】${main?.displayName || alt.displayName}`;
      const row = { ...alt, userId, isAlt: true, accountLabel, displayName };
      index[accountKey(row)] = row;
    }
  }
  return index;
}

function accountsFor(index, userId) {
  return Object.values(index).filter(record => record.userId === userId);
}

function countUnit(rows) {
  return rows.some(record => record.accountLabel) ? "个账号" : "人";
}

function chooseAlt(alts, command) {
  if (!alts.length) return "你还没有绑定小号，可用 /steam 绑定小号 <好友码> 登记。";
  const codes = alts.map((rec, i) => `小号${i + 1}（${rec.friendCode}）`).join("、");
  return `你绑定了多个小号，请指定好友码。\n${codes}\n例如 /steam ${command} ${alts[0].friendCode}`;
}

module.exports = { accountKey, accountIndex, accountsFor, altsFor, countUnit, chooseAlt };
