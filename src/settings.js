'use strict';
// Pengaturan modal yang bisa diubah dari dashboard, disimpan di
// DATA_DIR/settings.json agar bertahan restart. Berlaku posisi berikutnya.
const fs = require('fs');
const path = require('path');
const { COMPOUND_PCTS } = require('./config');

function settingsPath(cfg) { return path.join(cfg.dataDir, 'settings.json'); }

function normalize(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  if (typeof raw.compounding === 'boolean') out.compounding = raw.compounding;
  const pct = Number(raw.compoundPct);
  if (COMPOUND_PCTS.includes(pct)) out.compoundPct = pct;
  return out;
}

function loadSettings(cfg) {
  try {
    return normalize(JSON.parse(fs.readFileSync(settingsPath(cfg), 'utf8')));
  } catch {
    return {};
  }
}

function saveSettings(cfg, patch) {
  const next = { ...loadSettings(cfg), ...normalize(patch) };
  if (patch.compounding !== undefined && typeof patch.compounding !== 'boolean') {
    throw new Error('compounding harus boolean');
  }
  if (patch.compoundPct !== undefined && !COMPOUND_PCTS.includes(Number(patch.compoundPct))) {
    throw new Error(`compoundPct harus salah satu ${COMPOUND_PCTS.join('/')}`);
  }
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const tmp = settingsPath(cfg) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n');
  fs.renameSync(tmp, settingsPath(cfg));
  return next;
}

// Setting dashboard mengoverride env. Dibaca ulang tiap scan.
function effectiveConfig(cfg) {
  const saved = loadSettings(cfg);
  return {
    ...cfg,
    compounding: saved.compounding ?? cfg.compounding,
    compoundPct: saved.compoundPct ?? cfg.compoundPct,
    sizingSource: Object.keys(saved).length ? 'dashboard' : 'env',
  };
}

module.exports = { loadSettings, saveSettings, effectiveConfig };
