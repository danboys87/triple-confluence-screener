'use strict';
// Data publik saja: Bitget spot + CoinGecko Top 150. Tanpa API key.
const fs = require('fs');
const path = require('path');

const BASE = 'https://api.bitget.com';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, { headers: { accept: 'application/json' } });
      if (res.status === 429 && attempt < 2) { await sleep(1500 * (attempt + 1)); continue; }
      if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
      return await res.json();
    } catch (e) {
      if (attempt >= 2) throw e;
      await sleep(700 * (attempt + 1));
    }
  }
}

async function bitget(pathname) {
  const json = await getJson(BASE + pathname);
  if (json.code !== '00000') throw new Error(json.msg || `Bitget error ${json.code}`);
  return json.data;
}

// Pair spot USDT yang online. baseCoin huruf kecil = tokenized stock di
// metadata Bitget, dibuang.
async function spotSymbols() {
  const data = await bitget('/api/v2/spot/market/symbols');
  return (data || [])
    .filter((r) => r.quoteCoin === 'USDT' && r.status === 'online'
      && r.baseCoin && r.baseCoin === r.baseCoin.toUpperCase())
    .map((r) => ({ symbol: r.symbol, baseCoin: r.baseCoin }));
}

async function spotTickers() {
  const data = await bitget('/api/v2/spot/market/tickers');
  const out = new Map();
  for (const r of data || []) {
    out.set(r.symbol, {
      symbol: r.symbol,
      last: Number(r.lastPr),
      volume24hUsdt: Number(r.usdtVolume || r.quoteVolume || 0),
    });
  }
  return out;
}

function cleanCandles(rows, candleMs, now = Date.now()) {
  const byTime = new Map();
  for (const row of rows || []) {
    const c = {
      time: Number(row[0]), open: Number(row[1]), high: Number(row[2]),
      low: Number(row[3]), close: Number(row[4]), volume: Number(row[5] || 0),
    };
    // Hanya candle tertutup.
    if ([c.time, c.open, c.high, c.low, c.close].every(Number.isFinite)
      && c.time + candleMs <= now) {
      byTime.set(c.time, c);
    }
  }
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}

async function candles4h(symbol, limit = 300) {
  const q = new URLSearchParams({ symbol, granularity: '4h', limit: String(limit) });
  const data = await bitget(`/api/v2/spot/market/candles?${q}`);
  return cleanCandles(data, 4 * 3600_000);
}

async function dailyCloses(symbol, limit = 120) {
  const q = new URLSearchParams({ symbol, granularity: '1day', limit: String(limit) });
  const data = await bitget(`/api/v2/spot/market/candles?${q}`);
  return cleanCandles(data, 24 * 3600_000).map((c) => c.close);
}

// --- Universe Top 150 Marketcap (CoinGecko, cache maks 1x/hari WIB) ---
const STABLE = new Set(['USDT', 'USDC', 'DAI', 'FDUSD', 'TUSD', 'USDE', 'USDS', 'PYUSD', 'USD1', 'USDD', 'FRAX', 'LUSD', 'GUSD', 'BUSD', 'USTC']);
const EXCLUDED = new Set(['XAUT', 'PAXG', 'WBTC', 'WETH', 'STETH', 'WSTETH', 'RETH', 'CBETH', 'WBETH', 'WEETH', 'EZETH', 'RSETH']);
const EXCLUDE_NAME = /\b(wrapped|staked|staking|tokenized|tokenised|stock|etf|treasury|money market)\b/i;

function isExcludedCoin(coin) {
  const symbol = String(coin.symbol || '').toUpperCase();
  const name = String(coin.name || '');
  return STABLE.has(symbol) || EXCLUDED.has(symbol) || EXCLUDE_NAME.test(name);
}

function mapUniverse(coins, spot) {
  const available = new Set((spot || []).map((s) => s.symbol));
  const out = [];
  for (const coin of (coins || []).slice(0, 150)) {
    if (isExcludedCoin(coin)) continue;
    const symbol = `${String(coin.symbol).toUpperCase()}USDT`;
    if (available.has(symbol) && !out.includes(symbol)) out.push(symbol);
  }
  return out;
}

function jakartaDate(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
}

async function fetchTop150() {
  const url = 'https://api.coingecko.com/api/v3/coins/markets'
    + '?vs_currency=usd&order=market_cap_desc&per_page=150&page=1&sparkline=false';
  const data = await getJson(url);
  if (!Array.isArray(data)) throw new Error('CoinGecko: respons bukan daftar koin');
  return data;
}

async function getUniverse(cfg, spot) {
  const cacheFile = path.join(cfg.dataDir, 'universe-cache.json');
  let cache = null;
  try { cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch { /* belum ada */ }
  const today = jakartaDate();
  if (cache && cache.date === today && Array.isArray(cache.symbols)) {
    return { symbols: cache.symbols, source: 'cache', date: today };
  }
  if (cache && cache.failedDate === today && Array.isArray(cache.symbols)) {
    return { symbols: cache.symbols, source: 'stale-cache', date: cache.date };
  }
  try {
    const coins = await fetchTop150();
    const symbols = mapUniverse(coins, spot);
    if (!symbols.length) throw new Error('Universe kosong setelah filter');
    fs.mkdirSync(cfg.dataDir, { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify({ date: today, symbols, fetchedAt: new Date().toISOString() }, null, 2));
    return { symbols, source: 'coingecko', date: today };
  } catch (e) {
    if (cache && Array.isArray(cache.symbols) && cache.symbols.length) {
      fs.mkdirSync(cfg.dataDir, { recursive: true });
      fs.writeFileSync(cacheFile, JSON.stringify({ ...cache, failedDate: today }, null, 2));
      return { symbols: cache.symbols, source: 'stale-cache', date: cache.date, error: e.message };
    }
    throw e;
  }
}

async function notifyTelegram(cfg, text) {
  if (!cfg.telegramBotToken || !cfg.telegramChatId) return;
  try {
    await fetch(`https://api.telegram.org/bot${cfg.telegramBotToken}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: cfg.telegramChatId, text }),
    });
  } catch { /* notifikasi gagal tidak boleh menjatuhkan bot */ }
}

module.exports = {
  spotSymbols, spotTickers, candles4h, dailyCloses,
  mapUniverse, isExcludedCoin, getUniverse, notifyTelegram, sleep,
};
