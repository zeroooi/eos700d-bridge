'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeProcessing, invertImage, calibrationImage, applyPhotoEffects, applyFocusPeaking, processFrame } = require('../src/frame-processing');

const points = {
  black: { r: 10, g: 20, b: 30 },
  gray: { r: 100, g: 130, b: 140 },
  white: { r: 230, g: 240, b: 250 },
};

test('normalization clamps peak controls and removes the retired negative mode', () => {
  const options = normalizeProcessing({ invert: true, negativeFilm: true, focusPeaking: true, focusThreshold: 999, focusStrength: -4 });
  assert.equal(options.invert, true);
  assert.equal(options.focusThreshold, 255);
  assert.equal(options.focusStrength, 0.25);
  assert.equal(options.focusPeaking, true);
  assert.equal(options.curveEnabled, false);
  assert.equal(options.curveMode, 'rgb');
  assert.equal(options.toneCurve.hasEffect, false);
  assert.ok(!('negativeFilm' in options));
});

test('luminance curve mode is normalized and rejects unknown modes', () => {
  assert.equal(normalizeProcessing({ curveMode: 'luminance' }).curveMode, 'luminance');
  assert.throws(() => normalizeProcessing({ curveMode: 'per-channel' }), /curveMode must be rgb or luminance/);
});

test('curve samples survive disabling and reenabling without drift', () => {
  const enabled = normalizeProcessing({ curveEnabled: true, curvePoints: points });
  const disabled = normalizeProcessing({ ...enabled, curveEnabled: false });
  const resumed = normalizeProcessing({ ...disabled, curveEnabled: true });
  assert.deepEqual(resumed, enabled);
  assert.deepEqual(disabled.curvePoints, points);
  assert.deepEqual(disabled.toneCurve, enabled.toneCurve);
  assert.equal(normalizeProcessing({ curveEnabled: true }).curveEnabled, true);
  assert.throws(() => normalizeProcessing({ curvePoints: { black: { r: NaN, g: 0, b: 0 } } }), /must be a number/);
});

test('invertImage inverts RGB and keeps alpha and source pixels', () => {
  const image = { width: 1, height: 1, data: Uint8Array.from([10, 40, 200, 77]) };
  assert.deepEqual([...invertImage(image).data], [245, 215, 55, 77]);
  assert.deepEqual([...image.data], [10, 40, 200, 77]);
});

test('inversion precedes curves while eyedroppers exclude curves and peaking', () => {
  const options = normalizeProcessing({ invert: true, curveEnabled: true, curvePoints: points, focusPeaking: true });
  const image = { width: 1, height: 1, data: Uint8Array.from([155, 125, 115, 77]) };
  assert.deepEqual([...calibrationImage(image, options).data], [100, 130, 140, 77]);
  assert.deepEqual([...applyPhotoEffects(image, options).data], [128, 128, 128, 77]);
  const frame = processFrame(image, options);
  assert.deepEqual([...frame.sampleImage.data], [128, 128, 128, 77]);
  assert.equal(frame.changed, true);
});

test('focus peaking marks high contrast edges red without changing sampled colors', () => {
  const width = 5;
  const data = new Uint8Array(width * 5 * 4);
  for (let y = 0; y < 5; y += 1) for (let x = 0; x < 5; x += 1) {
    const offset = (y * width + x) * 4;
    const value = x < 2 ? 0 : 255;
    data.set([value, value, value, 255], offset);
  }
  const image = { width, height: 5, data };
  const output = applyFocusPeaking(image, 20, 1);
  const offset = (2 * width + 2) * 4;
  assert.deepEqual([...output.data.slice(offset, offset + 4)], [255, 0, 0, 255]);
  const result = processFrame(image, { invert: true, focusPeaking: true, focusThreshold: 20 });
  assert.deepEqual([...result.sampleImage.data.slice(offset, offset + 4)], [0, 0, 0, 255]);
  assert.deepEqual([...result.displayImage.data.slice(offset, offset + 4)], [255, 0, 0, 255]);
});

test('normal preview uses the original image with no unnecessary copy', () => {
  const image = { width: 1, height: 1, data: Uint8Array.from([12, 34, 56, 255]) };
  const frame = processFrame(image);
  assert.strictEqual(frame.sampleImage, image);
  assert.strictEqual(frame.displayImage, image);
  assert.equal(frame.changed, false);
});
