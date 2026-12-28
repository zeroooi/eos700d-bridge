'use strict';

class MjpegParser {
  constructor(onFrame, maxFrameBytes = 12 * 1024 * 1024) {
    this.onFrame = onFrame;
    this.maxFrameBytes = maxFrameBytes;
    this.buffer = Buffer.alloc(0);
  }

  reset() {
    this.buffer = Buffer.alloc(0);
  }

  push(chunk) {
    if (!chunk || !chunk.length) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : Buffer.from(chunk);
    while (this.buffer.length >= 4) {
      const start = this.buffer.indexOf(Buffer.from([0xff, 0xd8]));
      if (start < 0) {
        this.buffer = this.buffer.subarray(Math.max(0, this.buffer.length - 1));
        return;
      }
      if (start > 0) this.buffer = this.buffer.subarray(start);
      const end = this.buffer.indexOf(Buffer.from([0xff, 0xd9]), 2);
      if (end < 0) {
        if (this.buffer.length > this.maxFrameBytes) this.buffer = Buffer.alloc(0);
        return;
      }
      const frame = this.buffer.subarray(0, end + 2);
      this.buffer = this.buffer.subarray(end + 2);
      this.onFrame(Buffer.from(frame));
    }
  }
}

function asInteger(value, name, fallback) {
  if (value === undefined || value === null) return fallback;
  const number = Number(value);
  if (!Number.isInteger(number)) throw new Error(`${name} must be an integer`);
  return number;
}

function sampleRegion(image, region) {
  if (!image || !image.data || !image.width || !image.height) throw new Error('frame is not decoded');
  const x = asInteger(region.x, 'x', 0);
  const y = asInteger(region.y, 'y', 0);
  const requestedWidth = asInteger(region.width, 'width', 1);
  const requestedHeight = asInteger(region.height, 'height', 1);
  if (x < 0 || y < 0 || requestedWidth < 1 || requestedHeight < 1) throw new Error('sample region must be positive and inside the frame');
  const width = Math.min(requestedWidth, image.width - x);
  const height = Math.min(requestedHeight, image.height - y);
  if (width < 1 || height < 1) throw new Error(`sample origin is outside ${image.width}x${image.height} frame`);

  let red = 0;
  let green = 0;
  let blue = 0;
  const pixels = width * height;
  for (let row = y; row < y + height; row += 1) {
    for (let column = x; column < x + width; column += 1) {
      const offset = (row * image.width + column) * 4;
      red += image.data[offset];
      green += image.data[offset + 1];
      blue += image.data[offset + 2];
    }
  }
  red = Math.round(red / pixels);
  green = Math.round(green / pixels);
  blue = Math.round(blue / pixels);
  const max = Math.max(red, green, blue) / 255;
  const min = Math.min(red, green, blue) / 255;
  const delta = max - min;
  let hue = 0;
  if (delta) {
    if (max === red / 255) hue = 60 * (((green - blue) / 255 / delta) % 6);
    else if (max === green / 255) hue = 60 * ((blue - red) / 255 / delta + 2);
    else hue = 60 * ((red - green) / 255 / delta + 4);
  }
  if (hue < 0) hue += 360;
  const saturation = max === 0 ? 0 : delta / max;
  return {
    x, y, width, height, pixels,
    rgb: { r: red, g: green, b: blue },
    hex: `#${[red, green, blue].map(channel => channel.toString(16).padStart(2, '0')).join('')}`,
    hsv: { h: Math.round(hue * 10) / 10, s: Math.round(saturation * 1000) / 10, v: Math.round(max * 1000) / 10 },
    frame: { width: image.width, height: image.height },
  };
}

module.exports = { MjpegParser, sampleRegion };
