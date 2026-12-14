'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createTestContext } = require('@lxbot/plugin-sdk');

const currencyPlugin = require('./main.cjs');
const {
  FIAT_CODES,
  CRYPTO_CODES,
  CRYPTO_COINGECKO_IDS,
  resolveCurrency
} = require('./currencies.cjs');
const { parseConversionQuery } = require('./parser.cjs');
const {
  FIAT_URLS,
  CRYPTO_URLS,
  createRateService,
  formatAmount,
  formatConvertedValue,
  formatUnitRate,
  formatConversionReply
} = require('./rates.cjs');

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    }
  };
}

function createMockFixtures() {
  return {
    erApi: {
      result: 'success',
      rates: {
        USD: 1,
        CNY: 6.684937,
        EUR: 0.86,
        JPY: 150.25,
        GBP: 0.78,
        HKD: 7.78,
        TWD: 31.5,
        KRW: 1380,
        TRY: 35.2,
        MOP: 8.01,
        INR: 84.5
      }
    },
    fawaz: {
      date: '2026-12-09',
      usd: {
        usd: 1,
        cny: 6.6747,
        eur: 0.859,
        jpy: 150.1,
        hkd: 7.775,
        btc: 1 / 50500,
        eth: 1 / 1525,
        usdt: 1.0001
      }
    },
    coingecko: {
      bitcoin: { usd: 50590 },
      ethereum: { usd: 1528.64 },
      tether: { usd: 0.999836 },
      'usd-coin': { usd: 1.0001 },
      solana: { usd: 62.85 },
      'polygon-ecosystem-token': { usd: 0.0625 },
      monero: { usd: 358.1 },
      'the-open-network': { usd: 0.792 },
      okb: { usd: 81.7 },
      'bitget-token': { usd: 1.32 },
      pepe: { usd: 0.000003704 }
    },
    binanceBookTicker: [
      { symbol: 'BTCUSDT', bidPrice: '50538.00', askPrice: '50542.00' },
      { symbol: 'ETHUSDT', bidPrice: '1526.00', askPrice: '1528.00' },
      { symbol: 'SOLUSDT', bidPrice: '62.60', askPrice: '62.80' },
      { symbol: 'POLUSDT', bidPrice: '0.0624', askPrice: '0.0626' },
      // Delisted pairs on Binance have 0 bid/ask and must be ignored
      { symbol: 'XMRUSDT', bidPrice: '0.00000000', askPrice: '0.00000000' },
      { symbol: 'TONUSDT', bidPrice: '0.00000000', askPrice: '0.00000000' }
    ],
    okxTickers: {
      code: '0',
      data: [
        { instId: 'BTC-USDT', last: '50545.0' },
        { instId: 'ETH-USDT', last: '1527.5' },
        { instId: 'OKB-USDT', last: '81.74' },
        { instId: 'HYPE-USDT', last: '63.92' }
      ]
    },
    coinbase: {
      data: {
        currency: 'USD',
        rates: {
          BTC: String(1 / 50550),
          ETH: String(1 / 1527),
          TON: String(1 / 0.795)
        }
      }
    }
  };
}

function makeMockFetch({ overrides = {}, counts = {} } = {}) {
  const fixtures = createMockFixtures();
  return async url => {
    counts[url] = (counts[url] || 0) + 1;
    if (Object.prototype.hasOwnProperty.call(overrides, url)) {
      const handler = overrides[url];
      if (typeof handler === 'function') return handler(url, counts[url]);
      if (handler instanceof Error) throw handler;
      return handler;
    }
    if (url === FIAT_URLS.erApi) return jsonResponse(fixtures.erApi);
    if (url === FIAT_URLS.fawazPages || url === FIAT_URLS.fawazJsdelivr) {
      return jsonResponse(fixtures.fawaz);
    }
    if (url === CRYPTO_URLS.coingecko) return jsonResponse(fixtures.coingecko);
    if (url === CRYPTO_URLS.binance) return jsonResponse(fixtures.binanceBookTicker);
    if (url === CRYPTO_URLS.okx) return jsonResponse(fixtures.okxTickers);
    if (url === CRYPTO_URLS.coinbase) return jsonResponse(fixtures.coinbase);
    throw new Error(`Unexpected URL in mock fetch: ${url}`);
  };
}

test('currency registry has zero fiat/crypto code collisions and maps all required aliases', () => {
  for (const crypto of CRYPTO_CODES) {
    assert.equal(FIAT_CODES.has(crypto), false, `Collision on ${crypto}`);
    assert.ok(CRYPTO_COINGECKO_IDS[crypto], `Missing CoinGecko ID for ${crypto}`);
  }
  assert.ok(FIAT_CODES.size >= 150, `Expected 150+ fiat codes, got ${FIAT_CODES.size}`);

  const expectedAliases = [
    ['人民币', 'CNY'], ['软妹币', 'CNY'], ['元', 'CNY'], ['块', 'CNY'], ['rmb', 'CNY'], ['cnh', 'CNY'],
    ['美元', 'USD'], ['美金', 'USD'], ['美刀', 'USD'], ['刀', 'USD'], ['绿纸', 'USD'],
    ['欧元', 'EUR'], ['欧', 'EUR'], ['日元', 'JPY'], ['日币', 'JPY'], ['円', 'JPY'],
    ['英镑', 'GBP'], ['镑', 'GBP'], ['港币', 'HKD'], ['港元', 'HKD'],
    ['台币', 'TWD'], ['新台币', 'TWD'], ['韩元', 'KRW'], ['韩币', 'KRW'],
    ['澳元', 'AUD'], ['加元', 'CAD'], ['新元', 'SGD'], ['坡币', 'SGD'],
    ['瑞郎', 'CHF'], ['卢布', 'RUB'], ['泰铢', 'THB'], ['马币', 'MYR'], ['林吉特', 'MYR'],
    ['越南盾', 'VND'], ['卢比', 'INR'], ['里拉', 'TRY'], ['纽元', 'NZD'], ['比索', 'PHP'], ['印尼盾', 'IDR'],
    ['比特币', 'BTC'], ['大饼', 'BTC'], ['以太坊', 'ETH'], ['以太', 'ETH'], ['姨太', 'ETH'],
    ['泰达币', 'USDT'], ['u', 'USDT'], ['索拉纳', 'SOL'], ['瑞波', 'XRP'], ['狗狗币', 'DOGE'],
    ['波场', 'TRX'], ['matic', 'POL'], ['pol', 'POL'], ['莱特币', 'LTC'], ['门罗', 'XMR'],
    ['okb', 'OKB'], ['bgb', 'BGB'], ['hype', 'HYPE'], ['trump', 'TRUMP'], ['wld', 'WLD'],
    ['aave', 'AAVE'], ['xlm', 'XLM'], ['pepe', 'PEPE'], ['not', 'NOT']
  ];
  for (const [alias, code] of expectedAliases) {
    assert.equal(resolveCurrency(alias)?.code, code, `Alias ${alias} -> ${code}`);
  }
});

test('parseConversionQuery matches all supported connector, shorthand, amount, multiplier, and symbol forms', () => {
  const cases = [
    ['5usd to cny', { amount: 5, from: 'USD', to: 'CNY' }],
    ['5 USD to CNY', { amount: 5, from: 'USD', to: 'CNY' }],
    ['0.5 btc in usdt', { amount: 0.5, from: 'BTC', to: 'USDT' }],
    ['100 jpy -> cny', { amount: 100, from: 'JPY', to: 'CNY' }],
    ['100 jpy => cny', { amount: 100, from: 'JPY', to: 'CNY' }],
    ['100 jpy → cny', { amount: 100, from: 'JPY', to: 'CNY' }],
    ['100日元转人民币', { amount: 100, from: 'JPY', to: 'CNY' }],
    ['50刀换rmb', { amount: 50, from: 'USD', to: 'CNY' }],
    ['1 eth = ? cny', { amount: 1, from: 'ETH', to: 'CNY' }],
    ['1 eth = ？cny', { amount: 1, from: 'ETH', to: 'CNY' }],
    ['1 eth = cny?', { amount: 1, from: 'ETH', to: 'CNY' }],
    ['200u兑人民币', { amount: 200, from: 'USDT', to: 'CNY' }],
    ['1000港币是多少人民币', { amount: 1000, from: 'HKD', to: 'CNY' }],
    ['1000港币是多少人民币？', { amount: 1000, from: 'HKD', to: 'CNY' }],
    ['btc to usd', { amount: 1, from: 'BTC', to: 'USD' }],
    ['美元转人民币', { amount: 1, from: 'USD', to: 'CNY' }],
    ['5 usd cny', { amount: 5, from: 'USD', to: 'CNY' }],
    ['100 jpy rmb', { amount: 100, from: 'JPY', to: 'CNY' }],
    ['0.1 btc usdt', { amount: 0.1, from: 'BTC', to: 'USDT' }],
    ['100u cny', { amount: 100, from: 'USDT', to: 'CNY' }],
    ['1,000 usd to cny', { amount: 1000, from: 'USD', to: 'CNY' }],
    ['1,234,567.50 jpy -> usd', { amount: 1234567.5, from: 'JPY', to: 'USD' }],
    ['1.5k usd to cny', { amount: 1500, from: 'USD', to: 'CNY' }],
    ['1.5kusd to cny', { amount: 1500, from: 'USD', to: 'CNY' }],
    ['2w jpy to cny', { amount: 20000, from: 'JPY', to: 'CNY' }],
    ['2wu兑人民币', { amount: 20000, from: 'USDT', to: 'CNY' }],
    ['1万日元转人民币', { amount: 10000, from: 'JPY', to: 'CNY' }],
    ['500万韩元是多少人民币？', { amount: 5000000, from: 'KRW', to: 'CNY' }],
    ['1亿日元转美元', { amount: 1e8, from: 'JPY', to: 'USD' }],
    ['100mop to cny', { amount: 100, from: 'MOP', to: 'CNY' }],
    ['100m op to cny', { amount: 1e8, from: 'OP', to: 'CNY' }],
    ['100krw to cny', { amount: 100, from: 'KRW', to: 'CNY' }],
    ['100 ton to inr', { amount: 100, from: 'TON', to: 'INR' }],
    ['100 link in usdt', { amount: 100, from: 'LINK', to: 'USDT' }],
    ['1个eth是多少人民币', { amount: 1, from: 'ETH', to: 'CNY' }],
    ['$50 to cny', { amount: 50, from: 'USD', to: 'CNY' }],
    ['$1.5k cny', { amount: 1500, from: 'USD', to: 'CNY' }],
    ['HK$100转人民币', { amount: 100, from: 'HKD', to: 'CNY' }],
    ['€20 to rmb', { amount: 20, from: 'EUR', to: 'CNY' }],
    ['¥1000转人民币', { amount: 1000, from: 'JPY', to: 'CNY' }],
    ['¥100转美元', { amount: 100, from: 'CNY', to: 'USD' }],
    ['TRY to TOP', { amount: 1, from: 'TRY', to: 'TOP' }],
    ['try to cny', { amount: 1, from: 'TRY', to: 'CNY' }],
    ['100 matic to sol', { amount: 100, from: 'POL', to: 'SOL' }]
  ];

  for (const [input, expected] of cases) {
    const parsed = parseConversionQuery(input);
    assert.ok(parsed, `Expected match for: ${input}`);
    assert.equal(parsed.amount, expected.amount, `Amount mismatch for: ${input}`);
    assert.equal(parsed.from, expected.from, `From mismatch for: ${input}`);
    assert.equal(parsed.to, expected.to, `To mismatch for: ${input}`);
  }
});

test('parseConversionQuery rejects non-conversion chat, slash commands, and ambiguous false positives', () => {
  const rejected = [
    '',
    '   ',
    '/help',
    '/currency 5usd to cny',
    '/5usd to cny',
    '今天天气不错',
    '5块面包',
    '100u盘',
    '100u 盘',
    '3d打印',
    '5g网络',
    '5g to 4g',
    '100 欧 元',
    '100k usd',
    '100w rmb',
    '1万日元',
    '5 usd',
    'usd cny',
    '100 to cny',
    '-5 usd to cny',
    '10000日元换100美元',
    '这个游戏50刀换rmb划算吗',
    'try to top',
    'not in all',
    'all to try',
    'link to op',
    'near to top',
    'pen in cup',
    '2 cup top',
    '1 try all',
    '1 link op',
    '100 rmb cny',
    'u是usdt',
    'btc是大饼',
    '刀是美元',
    '5usd to cny\n顺便问下',
    `${'1'.repeat(130)} usd to cny`
  ];

  for (const input of rejected) {
    assert.equal(parseConversionQuery(input), null, `Should NOT match: ${JSON.stringify(input)}`);
  }
});

test('smart number formatting avoids 0.00 underflow and formats fiat, crypto, and unit rates cleanly', () => {
  assert.equal(formatAmount(5), '5');
  assert.equal(formatAmount(1000), '1,000');
  assert.equal(formatAmount(0.5), '0.5');
  assert.equal(formatAmount(0.0001), '0.0001');

  assert.equal(formatConvertedValue(33.424685, 'fiat'), '33.42');
  assert.equal(formatConvertedValue(1021.351, 'fiat'), '1,021.35');
  assert.equal(formatConvertedValue(0.000123456, 'crypto'), '0.0001235');
  assert.equal(formatConvertedValue(0.0000037042, 'fiat'), '0.000003704');
  assert.equal(formatConvertedValue(50598.3, 'crypto'), '50,598.3');

  assert.equal(formatUnitRate(6.684937), '6.6849');
  assert.equal(formatUnitRate(50590), '50,590');
  assert.equal(formatUnitRate(0.0063451), '0.006345');

  const formatted = formatConversionReply({
    amount: 5,
    from: 'USD',
    to: 'CNY',
    fromType: 'fiat',
    toType: 'fiat',
    result: 5 * 6.684937,
    unitRate: 6.684937,
    sources: ['ExchangeRate-API'],
    stale: false,
    exact: false
  });
  assert.equal(
    formatted,
    '5 USD ≈ 33.42 CNY\n汇率：1 USD ≈ 6.6849 CNY'
  );
  assert.doesNotMatch(formatted, /来源|ExchangeRate-API/);

  const formattedStale = formatConversionReply({
    amount: 5,
    from: 'USD',
    to: 'CNY',
    fromType: 'fiat',
    toType: 'fiat',
    result: 5 * 6.684937,
    unitRate: 6.684937,
    sources: ['ExchangeRate-API'],
    stale: true,
    exact: false
  });
  assert.equal(
    formattedStale,
    '5 USD ≈ 33.42 CNY\n汇率：1 USD ≈ 6.6849 CNY（缓存）'
  );
  assert.doesNotMatch(formattedStale, /来源|ExchangeRate-API/);
});

test('rate service handles all 4 conversion pairs accurately via USD bridge', async () => {
  const counts = {};
  const service = createRateService({ fetchImpl: makeMockFetch({ counts }) });

  // 1. Fiat <-> Fiat
  const f2f = await service.convert({ amount: 5, from: 'USD', to: 'CNY' });
  assert.ok(Math.abs(f2f.result - 5 * 6.684937) < 1e-6);
  assert.deepEqual(f2f.sources, ['ExchangeRate-API']);

  const jpyToUsd = await service.convert({ amount: 10000, from: 'JPY', to: 'USD' });
  assert.ok(Math.abs(jpyToUsd.result - (10000 / 150.25)) < 1e-6);

  // 2. Crypto <-> USD (does NOT require extra fiat fetch beyond already cached)
  const btcToUsdCounts = {};
  const btcOnlyService = createRateService({ fetchImpl: makeMockFetch({ counts: btcToUsdCounts }) });
  const c2usd = await btcOnlyService.convert({ amount: 1, from: 'BTC', to: 'USD' });
  assert.equal(c2usd.result, 50590);
  assert.equal(btcToUsdCounts[FIAT_URLS.erApi] || 0, 0, 'BTC->USD should not fetch fiat API');
  assert.equal(btcToUsdCounts[CRYPTO_URLS.coingecko], 1);

  // 3. Crypto <-> Non-USD Fiat
  const c2f = await service.convert({ amount: 0.1, from: 'ETH', to: 'CNY' });
  const expectedEthCny = 0.1 * 1528.64 * 6.684937;
  assert.ok(Math.abs(c2f.result - expectedEthCny) < 1e-6);
  assert.deepEqual(c2f.sources, ['CoinGecko', 'ExchangeRate-API']);

  // 4. Fiat <-> Crypto
  const f2c = await service.convert({ amount: 100, from: 'CNY', to: 'BTC' });
  const expectedCnyBtc = (100 / 6.684937) / 50590;
  assert.ok(Math.abs(f2c.result - expectedCnyBtc) < 1e-12);

  // 5. Crypto <-> Crypto
  const c2c = await service.convert({ amount: 1, from: 'BTC', to: 'USDT' });
  assert.ok(Math.abs(c2c.result - (50590 / 0.999836)) < 1e-6);
  assert.deepEqual(c2c.sources, ['CoinGecko']);

  // Same currency -> exact 1:1 without network
  const same = await btcOnlyService.convert({ amount: 42, from: 'EUR', to: 'EUR' });
  assert.equal(same.exact, true);
  assert.equal(same.result, 42);
  assert.equal(btcToUsdCounts[FIAT_URLS.erApi] || 0, 0);
});

test('caching, single-flight deduplication, provider fallback, and stale-cache degradation work reliably', async () => {
  let clock = 1_000_000;
  const counts = {};
  let failAll = false;

  const service = createRateService({
    now: () => clock,
    fetchImpl: makeMockFetch({
      counts,
      overrides: {
        [FIAT_URLS.erApi]: async () => {
          if (failAll) throw new Error('network down');
          return jsonResponse(createMockFixtures().erApi);
        },
        [FIAT_URLS.fawazPages]: async () => {
          if (failAll) throw new Error('network down');
          return jsonResponse(createMockFixtures().fawaz);
        },
        [FIAT_URLS.fawazJsdelivr]: async () => {
          if (failAll) throw new Error('network down');
          return jsonResponse(createMockFixtures().fawaz);
        },
        [CRYPTO_URLS.coingecko]: async () => {
          // Simulate CoinGecko 429 rate-limit -> should fall back to Binance + OKX
          return jsonResponse({ error: 'rate limit' }, 429);
        }
      }
    })
  });

  // Single-flight deduplication: 5 concurrent fiat calls only hit erApi once
  await Promise.all([
    service.convert({ amount: 1, from: 'USD', to: 'CNY' }),
    service.convert({ amount: 2, from: 'USD', to: 'EUR' }),
    service.convert({ amount: 3, from: 'USD', to: 'JPY' }),
    service.convert({ amount: 4, from: 'USD', to: 'HKD' }),
    service.convert({ amount: 5, from: 'USD', to: 'GBP' })
  ]);
  assert.equal(counts[FIAT_URLS.erApi], 1);

  // Within 10 min TTL -> cache hit
  clock += 9 * 60 * 1000;
  await service.convert({ amount: 10, from: 'USD', to: 'CNY' });
  assert.equal(counts[FIAT_URLS.erApi], 1);

  // Past 10 min TTL while all fiat providers are down -> degrades to stale cache
  clock += 2 * 60 * 1000;
  failAll = true;
  const degraded = await service.convert({ amount: 5, from: 'USD', to: 'CNY' });
  assert.equal(degraded.stale, true);
  const degradedReply = formatConversionReply(degraded);
  assert.equal(degradedReply, '5 USD ≈ 33.42 CNY\n汇率：1 USD ≈ 6.6849 CNY（缓存）');
  assert.doesNotMatch(degradedReply, /来源|ExchangeRate-API|Currency-API/);

  // Crypto primary (CoinGecko) returns 429 -> Binance fallback succeeds
  const btcRes = await service.convert({ amount: 1, from: 'BTC', to: 'USDT' });
  assert.equal(btcRes.result, 50540);
  assert.deepEqual(btcRes.sources, ['Binance']);
  assert.equal(counts[CRYPTO_URLS.binance], 1);

  // Requesting OKB (missing on Binance) supplements from OKX without re-calling Binance
  const okbRes = await service.convert({ amount: 10, from: 'OKB', to: 'USDT' });
  assert.ok(Math.abs(okbRes.result - 817.4) < 1e-6);
  assert.deepEqual(okbRes.sources, ['OKX', 'Binance']);
  assert.equal(counts[CRYPTO_URLS.binance], 1);
  assert.equal(counts[CRYPTO_URLS.okx], 1);

  // Delisted XMRUSDT on Binance (bid=0, ask=0) is skipped, so TON falls through to Coinbase
  const tonRes = await service.convert({ amount: 10, from: 'TON', to: 'USD' });
  assert.ok(Math.abs(tonRes.result - 7.95) < 1e-6);
  assert.deepEqual(tonRes.sources, ['Coinbase']);

  // Advance past 60s crypto TTL -> refetches
  clock += 61 * 1000;
  await service.convert({ amount: 1, from: 'BTC', to: 'USDT' });
  assert.equal(counts[CRYPTO_URLS.binance], 2);
});

test('fiat primary failure falls back to Currency-API seamlessly', async () => {
  const counts = {};
  const service = createRateService({
    fetchImpl: makeMockFetch({
      counts,
      overrides: {
        [FIAT_URLS.erApi]: () => jsonResponse({}, 503)
      }
    })
  });

  const res = await service.convert({ amount: 10, from: 'USD', to: 'CNY' });
  assert.ok(Math.abs(res.result - 66.747) < 1e-6);
  assert.deepEqual(res.sources, ['Currency-API']);
  assert.equal(counts[FIAT_URLS.erApi], 1);
  assert.equal(counts[FIAT_URLS.fawazPages], 1);
});

test('Cordis middleware registers zero commands, consumes matched queries, and passes through non-matches', async t => {
  const counts = {};
  const harness = await createTestContext();
  t.after(() => harness.dispose());

  await harness.load(currencyPlugin, {
    fetchImpl: makeMockFetch({ counts })
  });

  // Verify probe contract: middleware-only, no commands
  assert.deepEqual(harness.getCommands(), []);
  assert.equal(harness.hasMiddleware(), true);

  // Non-matches pass through with zero network calls
  for (const ignored of [
    '/help',
    '/currency 5usd to cny',
    '5块面包',
    '100u盘',
    '3d打印',
    '5g网络',
    '今天吃什么',
    'try to top',
    'not in all'
  ]) {
    const res = await harness.message(ignored);
    assert.equal(res.passthrough, true, ignored);
    assert.equal(res.consumed, false, ignored);
    assert.equal(res.messages.length, 0, ignored);
  }

  // Messages with attachments or mentioning other members pass through
  const withImage = await harness.message('5usd to cny', {
    images: [{ path: '/workspace/inbox/a.png' }]
  });
  assert.equal(withImage.passthrough, true);
  assert.equal(withImage.messages.length, 0);

  const withShare = await harness.message('5usd to cny', { nativeShare: true });
  assert.equal(withShare.passthrough, true);

  const withOtherMention = await harness.message('5usd to cny', {
    mentions: [{ userId: '#1234', self: false }]
  });
  assert.equal(withOtherMention.passthrough, true);

  assert.equal(Object.keys(counts).length, 0, 'No network calls for ignored messages');

  // Matched query consumes and replies cleanly without source labels
  const hit = await harness.message('5usd to cny');
  assert.equal(hit.consumed, true);
  assert.equal(hit.passthrough, false);
  assert.equal(hit.messages.length, 1);
  assert.equal(
    hit.messages[0].text,
    '5 USD ≈ 33.42 CNY\n汇率：1 USD ≈ 6.6849 CNY'
  );
  assert.doesNotMatch(hit.messages[0].text, /来源|ExchangeRate-API/);

  // Mixed crypto -> fiat Chinese query
  const ethHit = await harness.message('0.1 eth 转人民币');
  assert.equal(ethHit.consumed, true);
  assert.equal(ethHit.messages.length, 1);
  assert.equal(
    ethHit.messages[0].text,
    '0.1 ETH ≈ 1,021.89 CNY\n汇率：1 ETH ≈ 10,218.86 CNY'
  );
  assert.doesNotMatch(ethHit.messages[0].text, /来源|CoinGecko|ExchangeRate-API/);
});

test('middleware returns friendly error message when all upstream providers fail with cold cache', async t => {
  const harness = await createTestContext();
  t.after(() => harness.dispose());

  await harness.load(currencyPlugin, {
    fetchImpl: async () => {
      throw new Error('offline');
    }
  });

  const res = await harness.message('5usd to cny');
  assert.equal(res.consumed, true);
  assert.equal(res.messages.length, 1);
  assert.match(res.messages[0].text, /暂时无法获取 USD → CNY 的实时汇率/);
});
