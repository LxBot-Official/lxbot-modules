'use strict';

// Complete ISO 4217 fiat currency codes supported by ExchangeRate-API / Currency-API
const FIAT_CODES = new Set([
  'AED', 'AFN', 'ALL', 'AMD', 'ANG', 'AOA', 'ARS', 'AUD', 'AWG', 'AZN',
  'BAM', 'BBD', 'BDT', 'BGN', 'BHD', 'BIF', 'BMD', 'BND', 'BOB', 'BRL',
  'BSD', 'BTN', 'BWP', 'BYN', 'BZD', 'CAD', 'CDF', 'CHF', 'CLF', 'CLP',
  'CNY', 'COP', 'CRC', 'CUP', 'CVE', 'CZK', 'DJF', 'DKK', 'DOP', 'DZD',
  'EGP', 'ERN', 'ETB', 'EUR', 'FJD', 'FKP', 'FOK', 'GBP', 'GEL', 'GGP',
  'GHS', 'GIP', 'GMD', 'GNF', 'GTQ', 'GYD', 'HKD', 'HNL', 'HRK', 'HTG',
  'HUF', 'IDR', 'ILS', 'IMP', 'INR', 'IQD', 'IRR', 'ISK', 'JEP', 'JMD',
  'JOD', 'JPY', 'KES', 'KGS', 'KHR', 'KID', 'KMF', 'KRW', 'KWD', 'KYD',
  'KZT', 'LAK', 'LBP', 'LKR', 'LRD', 'LSL', 'LYD', 'MAD', 'MDL', 'MGA',
  'MKD', 'MMK', 'MNT', 'MOP', 'MRU', 'MUR', 'MVR', 'MWK', 'MXN', 'MYR',
  'MZN', 'NAD', 'NGN', 'NIO', 'NOK', 'NPR', 'NZD', 'OMR', 'PAB', 'PEN',
  'PGK', 'PHP', 'PKR', 'PLN', 'PYG', 'QAR', 'RON', 'RSD', 'RUB', 'RWF',
  'SAR', 'SBD', 'SCR', 'SDG', 'SEK', 'SGD', 'SHP', 'SLE', 'SLL', 'SOS',
  'SRD', 'SSP', 'STN', 'SYP', 'SZL', 'THB', 'TJS', 'TMT', 'TND', 'TOP',
  'TRY', 'TTD', 'TVD', 'TWD', 'TZS', 'UAH', 'UGX', 'USD', 'UYU', 'UZS',
  'VES', 'VND', 'VUV', 'WST', 'XAF', 'XCD', 'XCG', 'XDR', 'XOF', 'XPF',
  'YER', 'ZAR', 'ZMW', 'ZWG', 'ZWL'
]);

// Curated cryptocurrency codes mapped to CoinGecko IDs (all verified active, zero collision with FIAT_CODES)
const CRYPTO_COINGECKO_IDS = {
  BTC: 'bitcoin',
  ETH: 'ethereum',
  USDT: 'tether',
  USDC: 'usd-coin',
  BNB: 'binancecoin',
  SOL: 'solana',
  XRP: 'ripple',
  DOGE: 'dogecoin',
  ADA: 'cardano',
  TRX: 'tron',
  TON: 'the-open-network',
  AVAX: 'avalanche-2',
  DOT: 'polkadot',
  LINK: 'chainlink',
  POL: 'polygon-ecosystem-token',
  LTC: 'litecoin',
  BCH: 'bitcoin-cash',
  SHIB: 'shiba-inu',
  SUI: 'sui',
  ARB: 'arbitrum',
  OP: 'optimism',
  APT: 'aptos',
  PEPE: 'pepe',
  UNI: 'uniswap',
  XMR: 'monero',
  NEAR: 'near',
  ATOM: 'cosmos',
  FIL: 'filecoin',
  ETC: 'ethereum-classic',
  OKB: 'okb',
  BGB: 'bitget-token',
  HYPE: 'hyperliquid',
  TRUMP: 'official-trump',
  WLD: 'worldcoin-wld',
  AAVE: 'aave',
  XLM: 'stellar',
  NOT: 'notcoin',
  DAI: 'dai',
  FDUSD: 'first-digital-usd',
  USDE: 'ethena-usde',
  HBAR: 'hedera-hashgraph',
  ALGO: 'algorand',
  VET: 'vechain',
  ICP: 'internet-computer',
  RENDER: 'render-token',
  TAO: 'bittensor',
  FET: 'fetch-ai',
  BONK: 'bonk',
  FLOKI: 'floki',
  WIF: 'dogwifcoin',
  KAS: 'kaspa',
  CRO: 'cronos',
  LEO: 'leo-token'
};

const CRYPTO_CODES = new Set(Object.keys(CRYPTO_COINGECKO_IDS));

// Map from lowercase alias string -> canonical currency code
const ALIAS_ENTRIES = [
  // Fiat aliases
  ['CNY', ['rmb', 'cnh', '人民币', '软妹币', '离岸人民币', '元', '块', '块钱', '圆', '中国元']],
  ['USD', ['us$', '$', '美元', '美金', '美刀', '刀', '绿纸', '美圆', '美币', '刀乐', 'dollar', 'dollars', 'buck', 'bucks']],
  ['EUR', ['€', '欧元', '欧', '欧圆', 'euro', 'euros']],
  ['JPY', ['日元', '日币', '日圆', '円', 'yen']],
  ['GBP', ['£', '英镑', '镑', '英磅', '磅', 'pound', 'pounds']],
  ['HKD', ['hk$', '港币', '港元', '港纸', '港圆', '香港元']],
  ['TWD', ['ntd', 'nt$', '台币', '新台币', '台湾元', '台幣', '新台幣']],
  ['KRW', ['₩', '韩元', '韩币', '韩圆', '韓元', '韓幣', 'won']],
  ['AUD', ['a$', 'au$', '澳元', '澳币', '澳大利亚元', '澳圆']],
  ['CAD', ['c$', 'ca$', '加元', '加币', '加拿大元', '加圆']],
  ['SGD', ['s$', 'sg$', '新元', '新加坡元', '坡币', '坡元', '星币', '新币']],
  ['CHF', ['瑞郎', '瑞士法郎', '法郎']],
  ['RUB', ['₽', '卢布', '俄罗斯卢布', '俄卢布']],
  ['THB', ['泰铢', '泰国铢', '铢']],
  ['MYR', ['rm', '马币', '林吉特', '马来西亚林吉特', '马元', '令吉']],
  ['VND', ['₫', '越南盾', '越盾']],
  ['INR', ['₹', '卢比', '印度卢比']],
  ['TRY', ['₺', '里拉', '土耳其里拉', '土里拉']],
  ['NZD', ['nz$', '纽元', '新西兰元', '纽币', '新西蘭元']],
  ['PHP', ['₱', '比索', '菲律宾比索', '菲比索']],
  ['IDR', ['印尼盾', '印尼卢比', '印度尼西亚盾']],
  ['AED', ['迪拉姆', '阿联酋迪拉姆']],
  ['SAR', ['里亚尔', '沙特里亚尔']],
  ['BRL', ['雷亚尔', '巴西雷亚尔']],
  ['MXN', ['墨西哥比索', '墨比索']],
  ['ARS', ['阿根廷比索', '阿比索']],
  ['ZAR', ['兰特', '南非兰特']],
  ['PLN', ['兹罗提', '波兰兹罗提']],
  ['SEK', ['瑞典克朗']],
  ['NOK', ['挪威克朗']],
  ['DKK', ['丹麦克朗']],
  ['CZK', ['捷克克朗']],
  ['HUF', ['福林', '匈牙利福林']],
  ['ILS', ['谢克尔', '以色列谢克尔']],
  ['UAH', ['₴', '格里夫纳', '乌克兰格里夫纳']],
  ['KZT', ['坚戈', '哈萨克斯坦坚戈']],
  ['MOP', ['澳门元', '澳门币', '葡币']],
  ['KWD', ['科威特第纳尔']],
  ['QAR', ['卡塔尔里亚尔']],
  ['EGP', ['埃镑', '埃及镑']],
  ['NGN', ['奈拉', '尼日利亚奈拉']],
  ['PKR', ['巴基斯坦卢比', '巴卢比']],
  ['BDT', ['塔卡', '孟加拉塔卡']],
  ['LKR', ['斯里兰卡卢比']],
  ['MMK', ['缅元', '缅币']],
  ['KHR', ['瑞尔', '柬埔寨瑞尔']],
  ['MNT', ['图格里克', '蒙图']],
  ['CLP', ['智利比索']],
  ['COP', ['哥伦比亚比索']],
  ['PEN', ['秘鲁索尔']],
  ['RON', ['罗马尼亚列伊']],
  ['BGN', ['保加利亚列弗']],
  ['ISK', ['冰岛克朗']],
  ['RSD', ['塞尔维亚第纳尔']],

  // Crypto aliases
  ['BTC', ['xbt', '₿', '比特币', '比特幣', '大饼', '大餅', 'bitcoin']],
  ['ETH', ['以太坊', '以太', '姨太', '二饼', 'ethereum']],
  ['USDT', ['泰达币', '泰达', 'u', 'tether']],
  ['USDC', ['usdcoin']],
  ['BNB', ['币安币']],
  ['SOL', ['索拉纳', 'solana']],
  ['XRP', ['瑞波', '瑞波币', 'ripple']],
  ['DOGE', ['狗狗币', '狗币', 'dogecoin']],
  ['ADA', ['艾达币', '艾达', 'cardano']],
  ['TRX', ['波场', '波场币', 'tron']],
  ['TON', ['toncoin']],
  ['AVAX', ['雪崩', '雪崩币']],
  ['DOT', ['波卡', '波卡币', 'polkadot']],
  ['LINK', ['chainlink']],
  ['POL', ['matic', '马蹄', '马蹄币', 'polygon']],
  ['LTC', ['莱特币', '莱特', 'litecoin']],
  ['BCH', ['比特现金', '比特币现金']],
  ['SHIB', ['柴犬币', '屎币']],
  ['ARB', ['arbitrum']],
  ['OP', ['optimism']],
  ['APT', ['aptos']],
  ['PEPE', ['佩佩币', '青蛙币']],
  ['UNI', ['uniswap']],
  ['XMR', ['门罗', '门罗币', 'monero']],
  ['ATOM', ['阿童木', 'cosmos']],
  ['FIL', ['filecoin']],
  ['ETC', ['以太经典', '姨太经典']],
  ['HYPE', ['hyperliquid']],
  ['TRUMP', ['川普币', '特朗普币']],
  ['WLD', ['世界币', 'worldcoin']],
  ['XLM', ['恒星币', 'stellar']],
  ['NOT', ['notcoin']],
  ['VET', ['唯链']],
  ['RENDER', ['rndr']],
  ['TAO', ['bittensor']],
  ['KAS', ['kaspa']]
];

const ALIAS_MAP = new Map();

for (const code of FIAT_CODES) {
  ALIAS_MAP.set(code.toLowerCase(), code);
}
for (const code of CRYPTO_CODES) {
  ALIAS_MAP.set(code.toLowerCase(), code);
}
for (const [code, aliases] of ALIAS_ENTRIES) {
  for (const alias of aliases) {
    ALIAS_MAP.set(alias.toLowerCase(), code);
  }
}

// Prefix currency symbols that appear before a number (e.g., "$50", "HK$100", "€20", "¥1000")
// Ordered longest-first for greedy prefix matching.
const PREFIX_SYMBOLS = [
  ['us$', 'USD'],
  ['hk$', 'HKD'],
  ['nt$', 'TWD'],
  ['au$', 'AUD'],
  ['ca$', 'CAD'],
  ['sg$', 'SGD'],
  ['nz$', 'NZD'],
  ['a$', 'AUD'],
  ['c$', 'CAD'],
  ['s$', 'SGD'],
  ['$', 'USD'],
  ['€', 'EUR'],
  ['£', 'GBP'],
  ['₩', 'KRW'],
  ['₽', 'RUB'],
  ['₹', 'INR'],
  ['₫', 'VND'],
  ['₱', 'PHP'],
  ['₺', 'TRY'],
  ['₴', 'UAH'],
  ['₿', 'BTC'],
  ['¥', 'YEN_OR_YUAN'],
  ['￥', 'YEN_OR_YUAN']
];

// Lowercase tokens that are also common English words; require extra context to avoid chat false positives
const AMBIGUOUS_ENGLISH_WORDS = new Set([
  // Fiat codes that are common English words
  'all', 'try', 'top', 'cup', 'pen', 'gel', 'bob', 'kid', 'mad', 'imp',
  'sos', 'bam', 'ron', 'php', 'rub', 'cad', 'ang', 'ern', 'std', 'wst',
  // Crypto codes that are common English words
  'op', 'not', 'link', 'near', 'dot', 'atom', 'apt', 'etc', 'uni', 'ton',
  'trump', 'hype', 'render', 'leo', 'vet', 'sol', 'rm'
]);

function getCurrencyType(code) {
  if (FIAT_CODES.has(code)) return 'fiat';
  if (CRYPTO_CODES.has(code)) return 'crypto';
  return null;
}

function resolveCurrency(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === '¥' || lower === '￥') {
    return { code: 'YEN_OR_YUAN', raw: trimmed, isAmbiguousWord: false };
  }
  const code = ALIAS_MAP.get(lower);
  if (!code) return null;
  const isAllUpperAscii = /^[A-Z]{2,6}$/.test(trimmed);
  const isAmbiguousWord = !isAllUpperAscii && AMBIGUOUS_ENGLISH_WORDS.has(lower);
  return { code, raw: trimmed, isAmbiguousWord };
}

function disambiguateCurrencyPair(fromCode, toCode) {
  let from = fromCode;
  let to = toCode;
  if (from === 'YEN_OR_YUAN') {
    from = to === 'CNY' ? 'JPY' : 'CNY';
  }
  if (to === 'YEN_OR_YUAN') {
    to = from === 'CNY' ? 'JPY' : 'CNY';
  }
  return { from, to };
}

module.exports = {
  FIAT_CODES,
  CRYPTO_CODES,
  CRYPTO_COINGECKO_IDS,
  ALIAS_MAP,
  PREFIX_SYMBOLS,
  AMBIGUOUS_ENGLISH_WORDS,
  getCurrencyType,
  resolveCurrency,
  disambiguateCurrencyPair
};
