'use strict';
// Konfigurasi dari environment variable. Default paper/dry-run.
// Live hanya bila LIVE_TRADING=true DAN ketiga key Bitget lengkap;
// key diisi Danang sendiri di Railway Variables, tidak pernah di repo/chat.

const COMPOUND_PCTS = [25, 50, 75, 100];

function num(env, key, def) {
  const v = env[key];
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${key} harus angka, dapat: ${v}`);
  return n;
}
function bool(env, key, def) {
  const v = env[key];
  if (v === undefined || v === '') return def;
  return ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
}

function loadConfig(env = process.env) {
  const compoundPct = num(env, 'COMPOUND_PCT', 100);
  if (!COMPOUND_PCTS.includes(compoundPct)) {
    throw new Error(`COMPOUND_PCT harus salah satu ${COMPOUND_PCTS.join('/')} (dapat ${compoundPct})`);
  }
  const liveTrading = bool(env, 'LIVE_TRADING', false);
  const bitgetApiKey = env.BITGET_API_KEY || '';
  const bitgetApiSecret = env.BITGET_API_SECRET || '';
  const bitgetApiPassphrase = env.BITGET_API_PASSPHRASE || '';
  if (liveTrading && !(bitgetApiKey && bitgetApiSecret && bitgetApiPassphrase)) {
    throw new Error(
      'LIVE_TRADING=true tapi key Bitget belum lengkap: isi BITGET_API_KEY, '
      + 'BITGET_API_SECRET, dan BITGET_API_PASSPHRASE di Railway Variables, '
      + 'atau set LIVE_TRADING=false untuk paper.');
  }
  return {
    // Live (default paper)
    liveTrading,
    bitgetApiKey,
    bitgetApiSecret,
    bitgetApiPassphrase,
    killSwitch: bool(env, 'KILL_SWITCH', false),
    maxDailyLossUsdt: num(env, 'MAX_DAILY_LOSS_USDT', 10),
    maxSlippagePct: num(env, 'MAX_SLIPPAGE_PCT', 1),
    // Modal
    positionUsdt: num(env, 'POSITION_USDT', 50),
    compounding: bool(env, 'COMPOUNDING', false),
    compoundPct,
    initialEquityUsdt: num(env, 'INITIAL_EQUITY_USDT', 50),
    // Strategi (persis Space terakhir)
    driftToleranceR: 0.25,
    maxSignalAgeCandles: 2,
    minVolume24hUsdt: num(env, 'MIN_VOLUME_24H_USDT', 1_000_000),
    trendFilterEma50: bool(env, 'TREND_FILTER_EMA50', false),
    feeRate: 0.001, // estimasi spot 0,1%/sisi
    candleLimit: 300,
    // Infrastruktur
    dataDir: env.DATA_DIR || './data',
    port: num(env, 'PORT', 3000),
    dashboardPassword: env.DASHBOARD_PASSWORD || '',
    runScanOnStart: bool(env, 'RUN_SCAN_ON_START', true),
    telegramBotToken: env.TELEGRAM_BOT_TOKEN || '',
    telegramChatId: env.TELEGRAM_CHAT_ID || '',
  };
}

module.exports = { loadConfig, COMPOUND_PCTS };
