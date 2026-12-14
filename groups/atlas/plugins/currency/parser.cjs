'use strict';

const {
  PREFIX_SYMBOLS,
  resolveCurrency,
  disambiguateCurrencyPair
} = require('./currencies.cjs');

const MAX_INPUT_LENGTH = 120;
const MAX_AMOUNT = 1e15;

// Quantity multipliers (checked longest-first)
const MULTIPLIERS = [
  ['千万', 1e7],
  ['千萬', 1e7],
  ['百万', 1e6],
  ['百萬', 1e6],
  ['亿', 1e8],
  ['億', 1e8],
  ['万', 1e4],
  ['萬', 1e4],
  ['千', 1e3],
  ['k', 1e3],
  ['w', 1e4],
  ['m', 1e6],
  ['b', 1e9]
];

// Matches either comma-grouped numbers (1,000 or 1,000.50) or plain decimal numbers (0.5, 100)
const LEADING_NUMBER_RE = /^(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)(.*)$/s;

// Connectors ordered carefully:
// 1. Arrow / equality symbols (with optional "?", "多少", "几")
// 2. Chinese conversion verbs (with optional modal prefix & optional "多少"/"几"/"?")
// 3. Chinese question connectors (requiring "多少" or "几")
// 4. English prepositions ("to", "in", "into", "as") - boundary checked in code
const CONNECTOR_RE = new RegExp(
  [
    '(?:->|=>|→|➡|➔|=|≈)(?:\\s*(?:[?？]+|多少|几))?',
    '(?:能|可以|大概|大约|约)?(?:转换成|转换为|转换|转成|转为|转|换算成|换算为|换算|换成|换为|换|兑换成|兑换为|兑成|兑为|兑换|兑|折合成|折合为|折合|约等于|等于|约合)(?:\\s*(?:多少|几|[?？]+))?',
    '(?:是|合|值|顶|大概|大约|约)?(?:多少|几)',
    '(?:into|to|in|as)'
  ].join('|'),
  'gi'
);

const ENGLISH_CONNECTOR_RE = /^(?:into|to|in|as)$/i;
const ASCII_LETTER_RE = /[A-Za-z]/;

function parseNumericToken(numStr) {
  const normalized = numStr.replace(/,/g, '');
  const value = Number(normalized);
  if (!Number.isFinite(value) || value < 0 || value > MAX_AMOUNT) return null;
  return value;
}

function stripOptionalClassifier(str) {
  // Support natural Chinese phrasing like "1个btc", "2个eth", "100个u"
  if (str.startsWith('个')) return str.slice(1).trim();
  return str;
}

function trySplitMultiplier(rest) {
  const lower = rest.toLowerCase();
  for (const [suffix, factor] of MULTIPLIERS) {
    if (!lower.startsWith(suffix)) continue;
    const after = rest.slice(suffix.length);
    const trimmedAfter = after.trim();
    if (!trimmedAfter) continue;
    // Do not split an ASCII currency token if it wasn't preceded by a valid boundary?
    // Caller already checked full rest without multiplier first (e.g., "mop" won't split into "m"+"op").
    const candidate = stripOptionalClassifier(trimmedAfter);
    const currency = resolveCurrency(candidate);
    if (currency) {
      return { factor, currency };
    }
  }
  return null;
}

function parsePrefixSymbolAmount(str) {
  const lower = str.toLowerCase();
  for (const [sym, code] of PREFIX_SYMBOLS) {
    if (!lower.startsWith(sym)) continue;
    const rest = str.slice(sym.length).trim();
    if (!rest) continue;
    const numMatch = rest.match(LEADING_NUMBER_RE);
    if (!numMatch) continue;
    const base = parseNumericToken(numMatch[1]);
    if (base === null) continue;
    const tail = numMatch[2].trim();
    if (!tail) {
      return {
        amount: base,
        hasAmount: true,
        currency: { code, raw: str.slice(0, sym.length), isAmbiguousWord: false }
      };
    }
    const lowerTail = tail.toLowerCase();
    for (const [suffix, factor] of MULTIPLIERS) {
      if (lowerTail === suffix) {
        const amount = base * factor;
        if (!Number.isFinite(amount) || amount > MAX_AMOUNT) return null;
        return {
          amount,
          hasAmount: true,
          currency: { code, raw: str.slice(0, sym.length), isAmbiguousWord: false }
        };
      }
    }
  }
  return null;
}

function parseLeftSide(left, { allowNoAmount = true } = {}) {
  const trimmed = left.trim();
  if (!trimmed) return null;

  // Case 1: Prefix symbol like "$50", "$1,000", "$1.5k", "€20", "HK$100", "¥1000"
  const prefixParsed = parsePrefixSymbolAmount(trimmed);
  if (prefixParsed) return prefixParsed;

  // Case 2: Leading number + optional multiplier + source currency
  const numMatch = trimmed.match(LEADING_NUMBER_RE);
  if (numMatch) {
    const base = parseNumericToken(numMatch[1]);
    if (base === null) return null;
    const afterNum = numMatch[2];
    const trimmedAfter = afterNum.trim();
    if (!trimmedAfter) return null;

    // Priority 1: No multiplier — check full currency first so "100mop" -> 100 MOP, not 100M OP
    const directCandidate = stripOptionalClassifier(trimmedAfter);
    const directCurrency = resolveCurrency(directCandidate);
    if (directCurrency) {
      return { amount: base, hasAmount: true, currency: directCurrency };
    }

    // Priority 2: Multiplier suffix + currency (e.g. "1.5k usd", "1.5kusd", "2wu", "1万日元")
    const multResult = trySplitMultiplier(trimmedAfter);
    if (multResult) {
      const amount = base * multResult.factor;
      if (!Number.isFinite(amount) || amount > MAX_AMOUNT) return null;
      return { amount, hasAmount: true, currency: multResult.currency };
    }

    return null;
  }

  // Case 3: Omitted amount (defaults to 1), e.g., "btc to usd", "美元转人民币"
  if (allowNoAmount) {
    const currency = resolveCurrency(trimmed);
    if (currency) {
      return { amount: 1, hasAmount: false, currency };
    }
  }

  return null;
}

function isValidEnglishConnectorBoundary(str, start, end) {
  const prev = start > 0 ? str[start - 1] : '';
  const next = end < str.length ? str[end] : '';
  // Reject if directly adjacent to ASCII letters (prevents splitting "ton", "link", "inr", etc.)
  if (prev && ASCII_LETTER_RE.test(prev)) return false;
  if (next && ASCII_LETTER_RE.test(next)) return false;
  return true;
}

function parseExplicitConnector(clean) {
  CONNECTOR_RE.lastIndex = 0;
  for (const match of clean.matchAll(CONNECTOR_RE)) {
    const connText = match[0];
    const start = match.index;
    const end = start + connText.length;

    const isEnglishConn = ENGLISH_CONNECTOR_RE.test(connText);
    if (isEnglishConn && !isValidEnglishConnectorBoundary(clean, start, end)) {
      continue;
    }

    const leftRaw = clean.slice(0, start).trim();
    const rightRaw = clean.slice(end).trim();
    if (!leftRaw || !rightRaw) continue;

    const rightCurrency = resolveCurrency(rightRaw);
    if (!rightCurrency) continue;

    const leftParsed = parseLeftSide(leftRaw, { allowNoAmount: true });
    if (!leftParsed) continue;

    // Guard against everyday English phrases with no number, e.g. "try to top", "not in all", "link to op", "near to top"
    if (
      !leftParsed.hasAmount &&
      isEnglishConn &&
      leftParsed.currency.isAmbiguousWord &&
      rightCurrency.isAmbiguousWord
    ) {
      continue;
    }

    const { from, to } = disambiguateCurrencyPair(leftParsed.currency.code, rightCurrency.code);
    return {
      amount: leftParsed.amount,
      from,
      to,
      hasAmount: leftParsed.hasAmount,
      mode: 'connector'
    };
  }
  return null;
}

function parseShorthand(clean) {
  // Shorthand requires a leading number/prefix symbol AND whitespace separating source & target.
  // E.g. "5 usd cny", "100 jpy rmb", "0.1 btc usdt", "100u cny", "1.5k usd cny", "$50 cny"
  const lastSpaceIdx = clean.search(/\s+\S+$/);
  if (lastSpaceIdx <= 0) return null;

  const leftRaw = clean.slice(0, lastSpaceIdx).trim();
  const rightRaw = clean.slice(lastSpaceIdx).trim();
  if (!leftRaw || !rightRaw) return null;

  const rightCurrency = resolveCurrency(rightRaw);
  if (!rightCurrency) return null;

  const leftParsed = parseLeftSide(leftRaw, { allowNoAmount: false });
  if (!leftParsed || !leftParsed.hasAmount) return null;

  // Guard against splitting "100 欧 元" into EUR -> CNY
  if (leftParsed.currency.raw === '欧' && rightCurrency.raw === '元') {
    return null;
  }

  // Guard against English word collisions in shorthand like "2 cup top", "1 try all", "1 link op"
  if (leftParsed.currency.isAmbiguousWord && rightCurrency.isAmbiguousWord) {
    return null;
  }

  const { from, to } = disambiguateCurrencyPair(leftParsed.currency.code, rightCurrency.code);
  // Ignore accidental same-currency shorthand like "100 rmb cny"
  if (from === to) return null;

  return {
    amount: leftParsed.amount,
    from,
    to,
    hasAmount: true,
    mode: 'shorthand'
  };
}

function parseConversionQuery(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > MAX_INPUT_LENGTH) return null;
  if (trimmed.startsWith('/')) return null;
  if (/[\r\n]/.test(trimmed)) return null;

  // Strip optional trailing question marks
  const clean = trimmed.replace(/\s*[?？]{1,3}$/, '').trim();
  if (!clean) return null;

  const explicit = parseExplicitConnector(clean);
  if (explicit) return explicit;

  return parseShorthand(clean);
}

module.exports = {
  parseConversionQuery,
  parseLeftSide,
  parseExplicitConnector,
  parseShorthand
};
