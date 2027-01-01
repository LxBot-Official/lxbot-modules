// Text-only port of the offline translator. No per-user state or original-text cache.
import { common, everyday } from './lexicon.mjs';

const enToZh = new Map();
const zhToEn = new Map();
const key = word => word.toLowerCase().replace(/[’'‘]/g, '').trim();

// First English match wins. Everyday phrases override the Chinese defaults.
for (const data of [common, everyday]) {
  for (const row of data.split('\n')) {
    if (!row.includes('=')) continue;
    const [zh, en] = row.trim().split('=').map(side => side.split('|'));
    for (const alias of zh) {
      if (alias && (data === everyday || !zhToEn.has(alias))) zhToEn.set(alias, en[0]);
    }
    for (const alias of en) {
      if (!enToZh.has(key(alias))) enToZh.set(key(alias), zh[0]);
    }
  }
}
const maxWords = Math.max(...Array.from(enToZh.keys(), s => s.split(' ').length));
const maxChars = Math.max(...Array.from(zhToEn.keys(), s => s.length));

function tokenizeChinese(raw) {
  const tokens = [];
  for (let i = 0; i < raw.length;) {
    const literal = raw.slice(i).match(/^(?:[a-z0-9_.'@#:/-]+|\s+)/i);
    if (literal) {
      if (literal[0].trim()) tokens.push(literal[0]);
      i += literal[0].length;
      continue;
    }
    let n = Math.min(raw.length - i, maxChars);
    while (n && !zhToEn.has(raw.slice(i, i + n))) n--;
    if (n) {
      tokens.push(zhToEn.get(raw.slice(i, i + n)));
      i += n;
    } else {
      const ch = String.fromCodePoint(raw.codePointAt(i));
      tokens.push(ch);
      i += ch.length;
    }
  }
  return tokens.join(' ').replace(/([\u3400-\u9fff]) (?=[\u3400-\u9fff])/g, '$1').trim();
}

// Use the page's default medium intensity, cycling through openers per sentence.
const starts = ['CHAT CHAT, ', 'DUDE, LISTEN, ', 'BRO, WAIT, ', 'YO CHAT, '];
const ends = [' DUDE!', ' CHAT!', ' BRO!', ' MAN!'];
const question = /^(?:who|what|where|when|why|how|do you|did you|are you|is it|can you|can we|should we|would you|wanna)\b/i;

export function encode(input) {
  const lines = [];
  const pieces = input.match(/[^\n。？！?!，,；;、]+[。？！?!，,；;、]*/g) || [];
  for (const part of pieces) {
    const raw = part.replace(/[。？！?!，,；;、]+$/, '').trim();
    if (!raw) continue;
    const say = tokenizeChinese(raw);
    if (!say) continue;
    const ask = /[?？]/.test(part) || question.test(say) || /[吗呢么啥]$/.test(raw);
    const body = (say.replace(/[.!?]+$/, '') || say).toUpperCase();
    const head = body.split(/\s+/).slice(0, 2).join(' ');
    const i = lines.length % starts.length;
    lines.push(starts[i] + head + '— ' + body + (ask ? '?!' : '!') + ends[i]);
  }
  return lines.join('\n') || 'CHAT, ' + input + '!';
}

const fillers = new Set('um uh uhm erm er hmm mhm eh ah'.split(' '));
const glue = 'chat wait holdon holdup listen look no way yes go noway bro dude oh my god omg what wtf stop hey yo ok okay guys run help push gg ez why hi how hello really shit holy fuck please right there the is this happening in here hell like i can cant dont know mean you see did just that was he one hp are doing we won lets get out of its over they re'.split(' ');

// Segment joined shouts using the fewest recognized fragments.
function splitWord(word) {
  const k = key(word);
  if (enToZh.has(k) || word.length > 240) return [word];
  const short = k.replace(/([a-z])\1{2,}/g, '$1');
  if (enToZh.has(short) || fillers.has(short)) return [short];
  if (/^(?:ha){2,}$/.test(short)) return ['haha'];
  if (/^(?:i{2,}|w{2,}|l{2,})$/.test(k)) return [k[0]];
  if (k.length < 4 || k.length !== word.length) return [word];
  const parts = [[]];
  for (let i = 0; i < k.length; i++) {
    if (!parts[i]) continue;
    for (const fragment of glue) {
      const j = i + fragment.length;
      if (k.startsWith(fragment, i) && (!parts[j] || parts[j].length > parts[i].length + 1)) {
        parts[j] = [...parts[i], fragment];
      }
    }
  }
  const p = parts[k.length];
  return p && (new Set(p).size < p.length || p.length > 2 || p[0] === 'chat') ? p : [word];
}

function clean(s) {
  return s
    .replace(/\r/g,'')
    .replace(/^WEBVTT[^\n]*|^\s*\d+\s*(?=\n\d\d:\d\d.*-->)/gm,'')
    .replace(/^(?:\d+:)?\d+:\d+[.,]\d+\s*-->.*$/gm,'')
    .replace(/^(?:\[?(?:\d+:)?\d+:\d\d(?:[.,]\d+)?\]?\s+|xqc\s*:\s*)+/gim,'')
    .replace(/<\/?[ibu]>/gi,'')
    .replace(/[‘’]/g,"'")
    .replace(/\b([a-z]{1,3})[-–—]+\s*(?=\1)/gi,'')
    .replace(/\b(a?im|he'?s|i'?m|he is|i have) (\d+)hp\b/gi,'$1 $2 hp');
}

function deduplicate(words) {
  const last = words.at(-1);
  if (!/^[a-z]/i.test(last.w)) return;
  for (let n = 1; n <= Math.min(6, words.length / 2); n++) {
    if (n === 1 && ['had', 'that', 'very', 'so'].includes(last.k)) continue;
    const start = words.length - n;
    if (words.slice(start).every((v, i) => v.k === words[start - n + i].k)) {
      words.length = start;
      break;
    }
  }
}

const exclamation = /^(兄弟们?|等一下|听我说|我的天|我靠|没门|不可能吧|什么情况|快剪下来|房管|看好了|快冲|快撤|完蛋了|打得好|笑死我了|太牛了|搞什么鬼|说真的|我发誓|真的假的|什么意思|你懂我意思吧|什么|别闹了|糟了|我跟你说|你看|哇|嘿|天啊|走吧|好吧|是的|不|救命|太简单了|快跑|太离谱了|咱们冲)$/;
const breakAfter = /^(兄弟们?|等一下|房管|说真的|我靠|我的天|我发誓|嘿|看好了|不可能吧|搞什么鬼|听我说|快撤|我跟你说|什么|不|好吧)$/;
const endsInQuestion = /(吗|吧[?？]|什么|怎么了|什么情况|什么意思|哪里|是谁|为什么|真的假的|多少|什么鬼|几点|去哪儿|这也行|怎么死的|吃啥|哪儿|干嘛)$/;

function sentence(words, punct) {
  const keys = words.map(o => o.k);
  let str = '', prev = '', prevPhrase = false, pause = false;
  for (let i = 0; i < words.length;) {
    let n = Math.min(maxWords, words.length - i);
    let found;
    while (n) {
      found = enToZh.get(keys.slice(i, i + n).join(' '));
      if (found !== undefined) break;
      n--;
    }
    const word = words[i];
    i += n || 1;
    if (found === '' && words.length > 1) continue;
    const text = found || word.w;
    const phrase = !!found && (n >= 3 || exclamation.test(text));
    if (phrase && prev === found) continue;
    const lead = /^(?:我|他|她|我们|你|别|快|兄弟|房管|等|太|打得好)/.test(text);
    if (str && (word.comma || (phrase && (prevPhrase || lead)) || pause)) str += '，';
    else if (/[a-z\d]$/i.test(str) && /^[a-z\d]/i.test(text)) str += ' ';
    str += text;
    prev = found;
    prevPhrase = phrase;
    pause = breakAfter.test(text);
  }
  if (!str) return '';
  const ask = /[?？]/.test(punct) || endsInQuestion.test(str);
  const end = ask ? '？' : /[!！]/.test(punct) ? '！' : '。';
  return str.replace(/，{2,}/g, '，') + end;
}

export function decode(input) {
  const lines = [];
  const words = [];
  function flush(punct = '') {
    if (!words.length) return;
    const line = sentence(words, punct);
    if (line) lines.push(line);
    words.length = 0;
  }
  let comma = false;
  const tokens = clean(input).match(/https?:\/\/[^\s]+|[@#][\w.-]+|\d+(?:[.,:]\d+)+|[\w]+(?:['-][a-z\d]+)*|[.!?。！？;；\n]+|[,，:：—–-]+|[^\s]/giu) || [];
  for (const token of tokens) {
    if (/^[.!?。！？;；\n]+$/.test(token)) {
      flush(token);
      comma = false;
    } else if (/^[，,:：—–-]+$/.test(token)) {
      comma = true;
    } else {
      for (const w of splitWord(token)) {
        const k = key(w);
        if (fillers.has(k)) continue;
        words.push({ w, k, comma });
        comma = false;
        deduplicate(words);
        if (words.length >= 42) flush();
      }
    }
  }
  flush();
  return lines.join('\n') || input.trim();
}
