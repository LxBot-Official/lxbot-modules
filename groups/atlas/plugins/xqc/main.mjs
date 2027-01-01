import { h } from '@lxbot/plugin-sdk';
import { encode, decode } from './translate.mjs';

const HELP = '喊话：/xqc 中午吃什么\n意译：/xqc 解码 CHAT CHAT WAITWAITWAIT';
const SHORTEN = '这段太长了，请分成更短的句子试试。';
const ESCAPE = { '@': '＠', '<': '＜', '>': '＞', '[': '［', ']': '］', '&': '＆', '$': '＄' };

function reply(text = '') {
  if (text.length > 640) return SHORTEN;
  const reverse = /^解码(?:\s|$)/u.test(text);
  const input = (reverse ? text.slice(2) : text).trim();
  if (!input) return HELP;
  if (Array.from(input).length > 320) return SHORTEN;

  // Unknown words can survive both conversions. Neutralize markup at the output boundary.
  const output = (reverse ? decode(input) : encode(input))
    .replace(/\r\n?|[\u2028\u2029]/gu, '\n')
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, c => c === '\n' ? c : ' ')
    .replace(/[@<>\[\]&$]/gu, c => ESCAPE[c])
    .trim();
  if (output.length > 600 || output.split('\n').length > 8) return SHORTEN;
  return output || HELP;
}

export function apply(ctx) {
  ctx.command('xqc [text:text]', 'xQc 风格喊话与解码', { permission: 'all' })
    .usage(HELP)
    .action((_, text) => h.text(reply(text)));
}
