'use strict';

const {
  CRYPTO_CODES,
  CRYPTO_COINGECKO_IDS,
  getCurrencyType
} = require('./currencies.cjs');

const FIAT_TTL_MS = 10 * 60 * 1000;
const CRYPTO_TTL_MS = 60 * 1000;
const DEFAULT_TIMEOUT_MS = 8000;

const COINGECKO_ID_TO_SYMBOL = Object.fromEntries(
  Object.entries(CRYPTO_COINGECKO_IDS).map(([sym, id]) => [id, sym])
);

const COINGECKO_URL =
  `https://api.coingecko.com/api/v3/simple/price?ids=${Object.values(CRYPTO_COINGECKO_IDS).join(',')}&vs_currencies=usd`;

const FIAT_URLS = {
  erApi: 'https://open.er-api.com/v6/latest/USD',
  fawazPages: 'https://latest.currency-api.pages.dev/v1/currencies/usd.json',
  fawazJsdelivr: 'https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.json'
};

const CRYPTO_URLS = {
  coingecko: COINGECKO_URL,
  binance: 'https://api.binance.com/api/v3/ticker/bookTicker',
  okx: 'https://www.okx.com/api/v5/market/tickers?instType=SPOT',
  coinbase: 'https://api.coinbase.com/v2/exchange-rates?currency=USD',
  fawazPages: FIAT_URLS.fawazPages
};

function buildSignal(timeoutMs, externalSignal) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (externalSignal && typeof AbortSignal.any === 'function') {
    return AbortSignal.any([timeoutSignal, externalSignal]);
  }
  return timeoutSignal;
}

async function defaultFetchJson(fetchImpl, url, { timeoutMs, signal }) {
  const res = await fetchImpl(url, {
    signal: buildSignal(timeoutMs, signal),
    headers: {
      'Accept': 'application/json',
      'User-Agent': 'lxbot-currency/1.0'
    }
  });
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} from ${url}`);
    err.statusCode = res.status;
    throw err;
  }
  return res.json();
}

function parseErApiFiat(data) {
  if (!data || data.result !== 'success' || !data.rates || typeof data.rates !== 'object') {
    throw new Error('Invalid ExchangeRate-API payload');
  }
  const rates = { USD: 1 };
  for (const [k, v] of Object.entries(data.rates)) {
    const num = Number(v);
    if (Number.isFinite(num) && num > 0) {
      rates[k.toUpperCase()] = num;
    }
  }
  if (!rates.CNY || !rates.EUR) {
    throw new Error('Incomplete ExchangeRate-API rates');
  }
  return rates;
}

function parseFawazFiat(data) {
  if (!data || !data.usd || typeof data.usd !== 'object') {
    throw new Error('Invalid Currency-API payload');
  }
  const rates = { USD: 1 };
  for (const [k, v] of Object.entries(data.usd)) {
    const num = Number(v);
    if (Number.isFinite(num) && num > 0) {
      rates[k.toUpperCase()] = num;
    }
  }
  if (!rates.CNY || !rates.EUR) {
    throw new Error('Incomplete Currency-API rates');
  }
  return rates;
}

function parseCoinGeckoCrypto(data) {
  if (!data || typeof data !== 'object') {
    throw new Error('Invalid CoinGecko payload');
  }
  const rates = {};
  for (const [id, entry] of Object.entries(data)) {
    const sym = COINGECKO_ID_TO_SYMBOL[id];
    const price = Number(entry?.usd);
    if (sym && Number.isFinite(price) && price > 0) {
      rates[sym] = price;
    }
  }
  if (!rates.BTC || !rates.ETH) {
    throw new Error('Incomplete CoinGecko rates');
  }
  return rates;
}

function parseBinanceBookTickerCrypto(data) {
  if (!Array.isArray(data) || data.length === 0) {
    throw new Error('Invalid Binance bookTicker payload');
  }
  const rates = { USDT: 1 };
  for (const item of data) {
    if (!item || typeof item.symbol !== 'string' || !item.symbol.endsWith('USDT')) continue;
    const bid = Number(item.bidPrice);
    const ask = Number(item.askPrice);
    // Filter out delisted / inactive pairs whose bookTicker bid/ask are 0
    if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask <= 0) continue;
    const sym = item.symbol.slice(0, -4).toUpperCase();
    if (sym) {
      rates[sym] = (bid + ask) / 2;
    }
  }
  if (!rates.BTC || !rates.ETH) {
    throw new Error('Incomplete Binance rates');
  }
  return rates;
}

function parseOkxTickersCrypto(data) {
  if (!data || !Array.isArray(data.data) || data.data.length === 0) {
    throw new Error('Invalid OKX tickers payload');
  }
  const rates = { USDT: 1 };
  for (const item of data.data) {
    if (!item || typeof item.instId !== 'string' || !item.instId.endsWith('-USDT')) continue;
    const last = Number(item.last);
    if (!Number.isFinite(last) || last <= 0) continue;
    const sym = item.instId.slice(0, -5).toUpperCase();
    if (sym) {
      rates[sym] = last;
    }
  }
  if (!rates.BTC || !rates.ETH) {
    throw new Error('Incomplete OKX rates');
  }
  return rates;
}

function parseCoinbaseCrypto(data) {
  const raw = data?.data?.rates;
  if (!raw || typeof raw !== 'object') {
    throw new Error('Invalid Coinbase exchange-rates payload');
  }
  const rates = {};
  for (const [k, v] of Object.entries(raw)) {
    const sym = k.toUpperCase();
    if (!CRYPTO_CODES.has(sym)) continue;
    const perUsd = Number(v);
    if (Number.isFinite(perUsd) && perUsd > 0) {
      rates[sym] = 1 / perUsd;
    }
  }
  if (!rates.BTC || !rates.ETH) {
    throw new Error('Incomplete Coinbase rates');
  }
  return rates;
}

function parseFawazCrypto(data) {
  if (!data || !data.usd || typeof data.usd !== 'object') {
    throw new Error('Invalid Currency-API crypto payload');
  }
  const rates = {};
  for (const [k, v] of Object.entries(data.usd)) {
    const sym = k.toUpperCase();
    if (!CRYPTO_CODES.has(sym)) continue;
    const perUsd = Number(v);
    if (Number.isFinite(perUsd) && perUsd > 0) {
      rates[sym] = 1 / perUsd;
    }
  }
  if (!rates.BTC || !rates.ETH) {
    throw new Error('Incomplete Currency-API crypto rates');
  }
  return rates;
}

function hasAllSymbols(rates, symbols) {
  if (!rates) return false;
  for (const sym of symbols) {
    if (sym === 'USD') continue;
    const v = rates[sym];
    if (!Number.isFinite(v) || v <= 0) return false;
  }
  return true;
}

function createRateService({
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  fiatTtlMs = FIAT_TTL_MS,
  cryptoTtlMs = CRYPTO_TTL_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  logger = null
} = {}) {
  const fiatProviders = [
    { name: 'ExchangeRate-API', url: FIAT_URLS.erApi, parse: parseErApiFiat },
    { name: 'Currency-API', url: FIAT_URLS.fawazPages, parse: parseFawazFiat },
    { name: 'Currency-API', url: FIAT_URLS.fawazJsdelivr, parse: parseFawazFiat }
  ];

  const cryptoProviders = [
    { name: 'CoinGecko', url: CRYPTO_URLS.coingecko, parse: parseCoinGeckoCrypto },
    { name: 'Binance', url: CRYPTO_URLS.binance, parse: parseBinanceBookTickerCrypto },
    { name: 'OKX', url: CRYPTO_URLS.okx, parse: parseOkxTickersCrypto },
    { name: 'Coinbase', url: CRYPTO_URLS.coinbase, parse: parseCoinbaseCrypto },
    { name: 'Currency-API', url: CRYPTO_URLS.fawazPages, parse: parseFawazCrypto }
  ];

  let fiatCache = null;
  let cryptoCache = null;
  let fiatInFlight = null;
  let cryptoInFlight = null;

  async function fetchFromProviders(providers, { requiredSymbols, existingCache, signal }) {
    const mergedRates = existingCache ? { ...existingCache.rates } : {};
    const symbolSources = existingCache ? { ...existingCache.symbolSources } : {};
    const tried = new Set(existingCache ? existingCache.triedUrls : []);
    let primarySource = existingCache ? existingCache.source : null;
    let anyFreshSuccess = false;
    let lastError = null;

    for (const provider of providers) {
      if (tried.has(provider.url)) continue;
      tried.add(provider.url);
      try {
        const json = await defaultFetchJson(fetchImpl, provider.url, { timeoutMs, signal });
        const parsed = provider.parse(json);
        // Only fill symbols not already populated by a higher-priority fresh provider
        for (const [sym, val] of Object.entries(parsed)) {
          if (!mergedRates[sym]) {
            mergedRates[sym] = val;
            symbolSources[sym] = provider.name;
          }
        }
        if (!primarySource) primarySource = provider.name;
        anyFreshSuccess = true;
        if (hasAllSymbols(mergedRates, requiredSymbols)) {
          break;
        }
      } catch (err) {
        lastError = err;
        logger?.warn?.(`Provider ${provider.name} failed:`, err?.message || String(err));
      }
    }

    if (!anyFreshSuccess) {
      throw lastError || new Error('All rate providers failed');
    }

    return {
      rates: mergedRates,
      symbolSources,
      source: primarySource,
      triedUrls: tried,
      fetchedAt: now()
    };
  }

  async function getFiatRates(requiredSymbols) {
    const currentTime = now();
    if (fiatCache && (currentTime - fiatCache.fetchedAt) < fiatTtlMs) {
      if (hasAllSymbols(fiatCache.rates, requiredSymbols)) {
        return { ...fiatCache, stale: false };
      }
    }

    const doFetch = async () => {
      const isFreshPartial = fiatCache && (now() - fiatCache.fetchedAt) < fiatTtlMs;
      try {
        const result = await fetchFromProviders(fiatProviders, {
          requiredSymbols,
          existingCache: isFreshPartial ? fiatCache : null
        });
        fiatCache = result;
        return { ...result, stale: false };
      } catch (err) {
        if (fiatCache && hasAllSymbols(fiatCache.rates, requiredSymbols)) {
          return { ...fiatCache, stale: true };
        }
        throw err;
      }
    };

    if (!fiatInFlight) {
      fiatInFlight = doFetch().finally(() => {
        fiatInFlight = null;
      });
    }
    const result = await fiatInFlight;
    // If a concurrent request populated cache without a rare symbol we need, supplement once
    if (!hasAllSymbols(result.rates, requiredSymbols) && !result.stale) {
      try {
        const supplemented = await fetchFromProviders(fiatProviders, {
          requiredSymbols,
          existingCache: fiatCache
        });
        fiatCache = supplemented;
        return { ...supplemented, stale: false };
      } catch {
        return result;
      }
    }
    return result;
  }

  async function getCryptoRates(requiredSymbols) {
    const currentTime = now();
    if (cryptoCache && (currentTime - cryptoCache.fetchedAt) < cryptoTtlMs) {
      if (hasAllSymbols(cryptoCache.rates, requiredSymbols)) {
        return { ...cryptoCache, stale: false };
      }
    }

    const doFetch = async () => {
      const isFreshPartial = cryptoCache && (now() - cryptoCache.fetchedAt) < cryptoTtlMs;
      try {
        const result = await fetchFromProviders(cryptoProviders, {
          requiredSymbols,
          existingCache: isFreshPartial ? cryptoCache : null
        });
        cryptoCache = result;
        return { ...result, stale: false };
      } catch (err) {
        if (cryptoCache && hasAllSymbols(cryptoCache.rates, requiredSymbols)) {
          return { ...cryptoCache, stale: true };
        }
        throw err;
      }
    };

    if (!cryptoInFlight) {
      cryptoInFlight = doFetch().finally(() => {
        cryptoInFlight = null;
      });
    }
    const result = await cryptoInFlight;
    if (!hasAllSymbols(result.rates, requiredSymbols) && !result.stale) {
      try {
        const supplemented = await fetchFromProviders(cryptoProviders, {
          requiredSymbols,
          existingCache: cryptoCache
        });
        cryptoCache = supplemented;
        return { ...supplemented, stale: false };
      } catch {
        return result;
      }
    }
    return result;
  }

  async function convert({ amount, from, to }) {
    const fromType = getCurrencyType(from);
    const toType = getCurrencyType(to);
    if (!fromType || !toType) {
      throw new Error(`Unsupported currency: ${!fromType ? from : to}`);
    }

    if (from === to) {
      return {
        amount,
        from,
        to,
        fromType,
        toType,
        result: amount,
        unitRate: 1,
        sources: [],
        stale: false,
        exact: true
      };
    }

    const needFiat = [];
    const needCrypto = [];
    if (fromType === 'fiat' && from !== 'USD') needFiat.push(from);
    if (toType === 'fiat' && to !== 'USD') needFiat.push(to);
    if (fromType === 'crypto') needCrypto.push(from);
    if (toType === 'crypto') needCrypto.push(to);

    const [fiatData, cryptoData] = await Promise.all([
      needFiat.length > 0 ? getFiatRates(needFiat) : Promise.resolve(null),
      needCrypto.length > 0 ? getCryptoRates(needCrypto) : Promise.resolve(null)
    ]);

    const getUsdPerUnit = (code, type) => {
      if (code === 'USD') return 1;
      if (type === 'fiat') {
        const perUsd = fiatData?.rates?.[code];
        if (!Number.isFinite(perUsd) || perUsd <= 0) {
          throw new Error(`Missing fiat rate for ${code}`);
        }
        return 1 / perUsd;
      }
      const usdPrice = cryptoData?.rates?.[code];
      if (!Number.isFinite(usdPrice) || usdPrice <= 0) {
        throw new Error(`Missing crypto rate for ${code}`);
      }
      return usdPrice;
    };

    const usdPerFrom = getUsdPerUnit(from, fromType);
    const usdPerTo = getUsdPerUnit(to, toType);
    const unitRate = usdPerFrom / usdPerTo;
    const result = amount * unitRate;

    const sources = [];
    const addSource = s => {
      if (s && !sources.includes(s)) sources.push(s);
    };
    if (cryptoData) {
      for (const sym of needCrypto) {
        addSource(cryptoData.symbolSources?.[sym] || cryptoData.source);
      }
    }
    if (fiatData) {
      for (const sym of needFiat) {
        addSource(fiatData.symbolSources?.[sym] || fiatData.source);
      }
    }

    return {
      amount,
      from,
      to,
      fromType,
      toType,
      result,
      unitRate,
      sources,
      stale: Boolean(fiatData?.stale || cryptoData?.stale),
      exact: false
    };
  }

  function clearCache() {
    fiatCache = null;
    cryptoCache = null;
  }

  return {
    convert,
    getFiatRates,
    getCryptoRates,
    clearCache
  };
}

function addThousandsSeparators(numStr) {
  const [intPart, decPart] = numStr.split('.');
  const formattedInt = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return decPart !== undefined ? `${formattedInt}.${decPart}` : formattedInt;
}

function trimTrailingZeros(fixedStr) {
  if (!fixedStr.includes('.')) return fixedStr;
  return fixedStr.replace(/\.?0+$/, '');
}

function formatSmallPositive(n, sigFigs = 4, maxDecimals = 12) {
  if (n === 0) return '0';
  const magnitude = Math.floor(Math.log10(Math.abs(n)));
  const decimals = Math.min(maxDecimals, Math.max(2, sigFigs - 1 - magnitude));
  const fixed = n.toFixed(decimals);
  const trimmed = trimTrailingZeros(fixed);
  if (trimmed === '0' || trimmed === '-0') {
    return n.toPrecision(sigFigs);
  }
  return trimmed;
}

function formatAmount(n) {
  if (!Number.isFinite(n)) return String(n);
  if (n === 0) return '0';
  const abs = Math.abs(n);
  if (abs >= 1) {
    const fixed = trimTrailingZeros(n.toFixed(8));
    return addThousandsSeparators(fixed);
  }
  return formatSmallPositive(n, 8, 12);
}

function formatConvertedValue(n, targetType = 'fiat') {
  if (!Number.isFinite(n)) return String(n);
  if (n === 0) return '0';
  const abs = Math.abs(n);
  if (abs >= 1) {
    if (targetType === 'fiat') {
      return addThousandsSeparators(n.toFixed(2));
    }
    const maxDec = abs >= 100 ? 2 : 4;
    return addThousandsSeparators(trimTrailingZeros(n.toFixed(maxDec)));
  }
  return formatSmallPositive(n, 4, 12);
}

function formatUnitRate(r) {
  if (!Number.isFinite(r)) return String(r);
  if (r === 0) return '0';
  const abs = Math.abs(r);
  if (abs >= 1000) {
    return addThousandsSeparators(trimTrailingZeros(r.toFixed(2)));
  }
  if (abs >= 1) {
    return addThousandsSeparators(trimTrailingZeros(r.toFixed(4)));
  }
  return formatSmallPositive(r, 4, 12);
}

function formatConversionReply(conv) {
  const amtStr = formatAmount(conv.amount);
  if (conv.exact) {
    return `${amtStr} ${conv.from} = ${amtStr} ${conv.to}\n汇率：1 ${conv.from} = 1 ${conv.to}`;
  }
  const resStr = formatConvertedValue(conv.result, conv.toType);
  const rateStr = formatUnitRate(conv.unitRate);
  const meta = conv.stale ? '（缓存）' : '';
  return `${amtStr} ${conv.from} ≈ ${resStr} ${conv.to}\n汇率：1 ${conv.from} ≈ ${rateStr} ${conv.to}${meta}`;
}

module.exports = {
  FIAT_TTL_MS,
  CRYPTO_TTL_MS,
  DEFAULT_TIMEOUT_MS,
  FIAT_URLS,
  CRYPTO_URLS,
  createRateService,
  parseErApiFiat,
  parseFawazFiat,
  parseCoinGeckoCrypto,
  parseBinanceBookTickerCrypto,
  parseOkxTickersCrypto,
  parseCoinbaseCrypto,
  parseFawazCrypto,
  formatAmount,
  formatConvertedValue,
  formatUnitRate,
  formatConversionReply
};
