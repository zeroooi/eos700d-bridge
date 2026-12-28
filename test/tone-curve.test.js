'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildToneCurve, applyToneCurve, rec709Luma } = require('../src/tone-curve');

test('neutral calibration builds an identity-like curve through all three anchors', () => {
  const curve = buildToneCurve({
    black: { r: 0, g: 0, b: 0 },
    gray: { r: 128, g: 128, b: 128 },
    white: { r: 255, g: 255, b: 255 },
  });
  assert.equal(curve.lut.r[0], 0);
  assert.equal(curve.lut.g[128], 128);
  assert.equal(curve.lut.b[255], 255);
  for (const channel of ['r', 'g', 'b']) {
    for (let value = 0; value < 256; value += 1) assert.ok(Math.abs(curve.lut[channel][value] - value) <= 1);
  }
});

test('three-channel calibration maps black, white and gray to fixed targets', () => {
  const calibration = {
    black: { r: 10, g: 20, b: 30 },
    gray: { r: 100, g: 130, b: 140 },
    white: { r: 230, g: 240, b: 250 },
  };
  const curve = buildToneCurve(calibration);
  const expectedGray = 128;
  assert.equal(curve.grayTarget, expectedGray);
  assert.equal(curve.lut.r[10], 0);
  assert.equal(curve.lut.g[20], 0);
  assert.equal(curve.lut.b[30], 0);
  assert.equal(curve.lut.r[230], 255);
  assert.equal(curve.lut.g[240], 255);
  assert.equal(curve.lut.b[250], 255);
  assert.equal(curve.lut.r[100], expectedGray);
  assert.equal(curve.lut.g[130], expectedGray);
  assert.equal(curve.lut.b[140], expectedGray);
  assert.notEqual(Math.round(rec709Luma(calibration.gray)), expectedGray);
});

test('luminance mode builds one Rec.709 curve and applies the same LUT to each RGB channel', () => {
  const sample = { r: 100, g: 50, b: 25 };
  const curve = buildToneCurve({ gray: sample }, 'luminance');
  const inputLuma = Math.round(rec709Luma(sample));
  assert.equal(curve.mode, 'luminance');
  assert.equal(curve.luminanceLut[inputLuma], 128);
  assert.deepEqual(curve.lut.r, curve.luminanceLut);
  assert.deepEqual(curve.lut.g, curve.luminanceLut);
  assert.deepEqual(curve.lut.b, curve.luminanceLut);
  const image = { width: 1, height: 1, data: Uint8Array.from([100, 50, 25, 255]) };
  const output = applyToneCurve(image, curve);
  assert.deepEqual([...output.data], [
    curve.luminanceLut[100], curve.luminanceLut[50], curve.luminanceLut[25], 255,
  ]);
  assert.deepEqual([...image.data], [100, 50, 25, 255]);
});

test('gray target stays 128 for dark or light neutral calibration samples', () => {
  for (const gray of [30, 70, 190, 225]) {
    const curve = buildToneCurve({
      black: { r: 0, g: 0, b: 0 },
      gray: { r: gray, g: gray, b: gray },
      white: { r: 255, g: 255, b: 255 },
    });
    assert.equal(curve.grayTarget, 128);
    assert.equal(curve.lut.r[gray], 128);
    assert.equal(curve.lut.g[gray], 128);
    assert.equal(curve.lut.b[gray], 128);
  }
});

test('Rec.709 luma helper remains available independently from the curve target', () => {
  assert.ok(Math.abs(rec709Luma({ r: 255, g: 0, b: 0 }) - 54.213) < 0.001);
  assert.equal(rec709Luma({ r: 100, g: 100, b: 100 }), 100);
});

test('curve is identity before any eyedropper point is set', () => {
  const curve = buildToneCurve();
  assert.equal(curve.hasEffect, false);
  for (const channel of ['r', 'g', 'b']) assert.deepEqual(curve.lut[channel], Array.from({ length: 256 }, (_, value) => value));
});

test('black, gray and white eyedroppers each work alone', () => {
  const samples = [
    ['black', { black: { r: 50, g: 60, b: 70 } }, [50, 60, 70], 0],
    ['gray', { gray: { r: 50, g: 60, b: 70 } }, [50, 60, 70], 128],
    ['white', { white: { r: 180, g: 190, b: 200 } }, [180, 190, 200], 255],
  ];
  for (const [name, points, inputs, expected] of samples) {
    const curve = buildToneCurve(points);
    assert.equal(curve.hasEffect, true, `${name} sample should affect the curve`);
    for (let channel = 0; channel < 3; channel += 1) {
      assert.equal(curve.lut[['r', 'g', 'b'][channel]][inputs[channel]], expected);
    }
  }
});

test('any pair of Photoshop-style eyedroppers works independently', () => {
  const cases = [
    { black: { r: 20, g: 25, b: 30 }, gray: { r: 100, g: 110, b: 120 } },
    { black: { r: 20, g: 25, b: 30 }, white: { r: 220, g: 225, b: 230 } },
    { gray: { r: 100, g: 110, b: 120 }, white: { r: 220, g: 225, b: 230 } },
  ];
  for (const points of cases) {
    const curve = buildToneCurve(points);
    assert.equal(curve.hasEffect, true);
    for (const name of Object.keys(points)) {
      for (const channel of ['r', 'g', 'b']) assert.equal(curve.lut[channel][points[name][channel]], { black: 0, gray: 128, white: 255 }[name]);
    }
    for (const channel of ['r', 'g', 'b']) {
      const lut = curve.lut[channel];
      for (let input = 1; input < 256; input += 1) assert.ok(lut[input] >= lut[input - 1], `${channel} partial curve must stay monotone`);
    }
  }
});

test('conflicting duplicate input anchors are rejected but matching endpoints merge', () => {
  assert.throws(() => buildToneCurve({ black: { r: 10, g: 20, b: 30 }, gray: { r: 10, g: 40, b: 50 } }), /R channel samples conflict/);
  assert.throws(() => buildToneCurve({ gray: { r: 0, g: 40, b: 50 } }), /R channel samples conflict/);
  const curve = buildToneCurve({ black: { r: 0, g: 0, b: 0 }, white: { r: 255, g: 255, b: 255 } });
  assert.equal(curve.lut.r[0], 0);
  assert.equal(curve.lut.r[255], 255);
});

test('calibration lookup tables remain monotonic and bounded', () => {
  const curve = buildToneCurve({
    black: { r: 3, g: 17, b: 31 },
    gray: { r: 83, g: 121, b: 150 },
    white: { r: 243, g: 251, b: 254 },
  });
  for (const channel of ['r', 'g', 'b']) {
    const lut = curve.lut[channel];
    assert.equal(lut.length, 256);
    assert.equal(lut[0], 0);
    assert.equal(lut[255], 255);
    for (let value = 1; value < 256; value += 1) {
      assert.ok(lut[value] >= lut[value - 1], `${channel} lookup table decreased at ${value}`);
      assert.ok(lut[value] >= 0 && lut[value] <= 255);
    }
  }
});

test('invalid or reversed black, gray and white samples return clear errors', () => {
  const points = {
    black: { r: 20, g: 20, b: 20 },
    gray: { r: 100, g: 100, b: 100 },
    white: { r: 230, g: 230, b: 230 },
  };
  assert.throws(() => buildToneCurve({ ...points, gray: { ...points.gray, r: 10 } }), /R channel samples must increase/);
  assert.throws(() => buildToneCurve({ ...points, gray: { ...points.gray, g: 20 } }), /G channel samples conflict/);
  assert.throws(() => buildToneCurve({ ...points, white: { ...points.white, b: 100 } }), /B channel samples conflict/);
  assert.throws(() => buildToneCurve({ ...points, gray: { r: 0, g: 0, b: 0 } }), /R channel samples conflict/);
  assert.doesNotThrow(() => buildToneCurve({ black: null, gray: points.gray, white: null }), 'unset calibration points are optional');
});

test('applying a tone curve returns a new RGBA image and preserves alpha and source pixels', () => {
  const curve = buildToneCurve({
    black: { r: 10, g: 20, b: 30 },
    gray: { r: 100, g: 130, b: 140 },
    white: { r: 230, g: 240, b: 250 },
  });
  const image = { width: 2, height: 1, data: Uint8Array.from([10, 20, 30, 77, 230, 240, 250, 123]) };
  const output = applyToneCurve(image, curve);
  assert.notStrictEqual(output.data, image.data);
  assert.deepEqual([...output.data], [0, 0, 0, 77, 255, 255, 255, 123]);
  assert.deepEqual([...image.data], [10, 20, 30, 77, 230, 240, 250, 123]);
});

