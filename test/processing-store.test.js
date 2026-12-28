'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadSettings, saveSettings, normalizeCaptureMode } = require('../src/processing-store');
const { normalizeProcessing } = require('../src/frame-processing');

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eos-settings-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, '.runtime', 'processing.json');
}

const curvePoints = {
  black: { r: 10, g: 15, b: 20 }, gray: { r: 100, g: 120, b: 140 }, white: { r: 235, g: 240, b: 245 },
};

test('saved curve and capture mode survive reload with the same derived LUT', t => {
  const file = temporary(t);
  assert.equal(loadSettings(file).captureMode, 'original');
  const processing = normalizeProcessing({ invert: true, curveEnabled: true, curveMode: 'luminance', curvePoints });
  saveSettings(file, processing, 'wysiwyg');
  assert.deepEqual(loadSettings(file), { processing, captureMode: 'wysiwyg' });
  assert.ok(!fs.readFileSync(file, 'utf8').includes('"lut"'), 'persist samples and derive the LUT deterministically');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['processing.json']);
});

test('partial samples and disabled curves persist until explicitly reset', t => {
  const file = temporary(t);
  saveSettings(file, { curvePoints: { black: curvePoints.black } }, 'original');
  assert.deepEqual(loadSettings(file).processing.curvePoints.black, curvePoints.black);
  const enabled = normalizeProcessing({ curveEnabled: true, curvePoints });
  saveSettings(file, { ...enabled, curveEnabled: false }, 'original');
  assert.deepEqual(loadSettings(file).processing.curvePoints, curvePoints);
  saveSettings(file, { ...enabled, curveEnabled: false, curvePoints: null }, 'original');
  assert.equal(loadSettings(file).processing.toneCurve.hasEffect, false);
});

test('invalid settings fail before an existing valid file is replaced', t => {
  const file = temporary(t);
  saveSettings(file, {}, 'original');
  const before = fs.readFileSync(file, 'utf8');
  assert.throws(() => saveSettings(file, { curveEnabled: true, curvePoints: { black: curvePoints.black, gray: curvePoints.black } }, 'original'), /samples conflict/);
  assert.throws(() => normalizeCaptureMode('preview-screenshot'), /mode must be/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});
