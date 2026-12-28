'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { MjpegParser, sampleRegion } = require('../src/mjpeg');

test('MjpegParser extracts JPEG frames across chunks', () => {
  const frames = [];
  const parser = new MjpegParser(frame => frames.push(frame));
  const first = Buffer.from([0xff, 0xd8, 1, 2, 0xff, 0xd9]);
  const second = Buffer.from([0xff, 0xd8, 3, 4, 0xff, 0xd9]);
  parser.push(Buffer.concat([Buffer.from('noise'), first.subarray(0, 3)]));
  parser.push(Buffer.concat([first.subarray(3), Buffer.from('junk'), second]));
  assert.deepEqual(frames, [first, second]);
});

test('sampleRegion returns average RGB, hex and HSV', () => {
  const image = { width: 2, height: 1, data: Buffer.from([255, 0, 0, 255, 0, 0, 255, 255]) };
  const result = sampleRegion(image, { x: 0, y: 0, width: 2, height: 1 });
  assert.deepEqual(result.rgb, { r: 128, g: 0, b: 128 });
  assert.equal(result.hex, '#800080');
  assert.equal(result.pixels, 2);
});
