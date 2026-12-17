'use strict';
// Pengaturan yang bisa diubah dari dashboard (modal + filter entry/exit),
// disimpan di DATA_DIR/settings.json agar bertahan restart.
// Berlaku scan/posisi berikutnya; posisi terbuka tidak berubah.
const fs = require('fs');
const path = require('path');
const { COMPOUND_PCTS, LIQUIDITY_THRESHOLDS_USDT, EXIT_TARGET_RS } = require('./config');

function settingsPath(cfg) { return path.join(cfg.dataDir, 'settings.json'); }

function normalize(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  if (typeof raw.compounding === 'boolean') out.compounding = raw.compounding;
  const pct = Number(raw.compoundPct);
  if (COMPOUND_PCTS.includes(pct)) out.compoundPct = pct;
  if (typeof raw.liquidityFilter === 'boolean') out.liquidityFilter = raw.liquidityFilter;
  const minVolume = Number(raw.minVolume24hUsdt);
  if (LIQUIDITY_THRESHOLDS_USDT.includes(minVolume)) out.minVolume24hUsdt = minVolume;
  if (typeof raw.trendFilterEma50 === 'boolean') out.trendFilterEma50 = raw.trendFilterEma50;
  const exitTargetR = Number(raw.exitTargetR);
  if (EXIT_TARGET_RS.includes(exitTargetR)) out.exitTargetR = exitTargetR;
  return out;
}

function validatePatch(patch) {
  for (const key of ['compounding', 'liquidityFilter', 'trendFilterEma50']) {
    if (patch[key] !== undefined && typeof patch[key] !== 'boolean') {
      throw new Error(`${key} harus boolean`);
    }
  }
  if (patch.compoundPct !== undefined && !COMPOUND_PCTS.includes(Number(patch.compoundPct))) {
    throw new Error(`compoundPct harus salah satu ${COMPOUND_PCTS.join('/')}`);
  }
  if (patch.minVolume24hUsdt !== undefined
    && !LIQUIDITY_THRESHOLDS_USDT.includes(Number(patch.minVolume24hUsdt))) {
    throw new Error(`minVolume24hUsdt harus salah satu ${LIQUIDITY_THRESHOLDS_USDT.join('/')}`);
  }
  if (patch.exitTargetR !== undefined && !EXIT_TARGET_RS.includes(Number(patch.exitTargetR))) {
    throw new Error('exitTargetR harus 2 atau 3');
  }
}

function loadSettings(cfg) {
  try {
    return normalize(JSON.parse(fs.readFileSync(settingsPath(cfg), 'utf8')));
  } catch {
    return {};
  }
}

function saveSettings(cfg, patch) {
  validatePatch(patch);
  const next = { ...loadSettings(cfg), ...normalize(patch) };
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const tmp = settingsPath(cfg) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n');
  fs.renameSync(tmp, settingsPath(cfg));
  return next;
}

// Setting dashboard mengoverride env. Dibaca ulang tiap scan/cek posisi.
function effectiveConfig(cfg) {
  const saved = loadSettings(cfg);
  const sizingSaved = saved.compounding !== undefined || saved.compoundPct !== undefined;
  return {
    ...cfg,
    compounding: saved.compounding ?? cfg.compounding,
    compoundPct: saved.compoundPct ?? cfg.compoundPct,
    liquidityFilter: saved.liquidityFilter ?? cfg.liquidityFilter ?? true,
    minVolume24hUsdt: saved.minVolume24hUsdt ?? cfg.minVolume24hUsdt,
    trendFilterEma50: saved.trendFilterEma50 ?? cfg.trendFilterEma50,
    exitTargetR: saved.exitTargetR ?? cfg.exitTargetR ?? 2,
    sizingSource: sizingSaved ? 'dashboard' : 'env',
    settingsSource: Object.keys(saved).length ? 'dashboard' : 'env',
  };
}

module.exports = { loadSettings, saveSettings, effectiveConfig };
