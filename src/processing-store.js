'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { normalizeProcessing } = require('./frame-processing');

function normalizeCaptureMode(mode = 'original') {
  if (!['original', 'wysiwyg'].includes(mode)) throw new Error('mode must be original or wysiwyg');
  return mode;
}

function savedSettings(processing, captureMode) {
  const { toneCurve, ...settings } = normalizeProcessing(processing);
  return { version: 1, processing: settings, captureMode: normalizeCaptureMode(captureMode) };
}

function loadSettings(file) {
  if (!fs.existsSync(file)) return { processing: normalizeProcessing(), captureMode: 'original' };
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (data.version !== 1) throw new Error('unsupported processing settings version');
  return { processing: normalizeProcessing(data.processing), captureMode: normalizeCaptureMode(data.captureMode) };
}

function saveSettings(file, processing, captureMode) {
  const data = savedSettings(processing, captureMode);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

module.exports = { loadSettings, saveSettings, normalizeCaptureMode };
