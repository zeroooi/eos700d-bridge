'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import { imageLayout, pointInFrame, regionStyle } from '../frontend/src/coordinates.js';

function rect(left, top, width, height) { return { left, top, width, height, right:left+width, bottom:top+height }; }

test('preview coordinate mapping excludes letterbox margins for camera taps', () => {
  const container = { getBoundingClientRect: () => rect(10, 20, 800, 600) };
  const image = { getBoundingClientRect: () => rect(10, 20, 800, 600) };
  const layout = imageLayout(container, image, 640, 480);
  assert.deepEqual(pointInFrame(layout, 410, 320), { x: 320, y: 240 });
  assert.equal(pointInFrame(layout, 9, 320), null);
});

test('sample rectangle maps camera coordinates onto a 4:3 preview area', () => {
  const container = { getBoundingClientRect: () => rect(0, 0, 800, 600) };
  const image = { getBoundingClientRect: () => rect(0, 0, 800, 600) };
  const layout = imageLayout(container, image, 640, 480);
  assert.deepEqual(regionStyle(layout, { x: 64, y: 48, width: 128, height: 96 }), { left: '80px', top: '60px', width: '160px', height: '120px' });
});
