'use strict';

const CHANNELS = ['r', 'g', 'b'];
const TARGETS = { black: 0, gray: 128, white: 255 };
const LUMA = { r: 0.2126, g: 0.7152, b: 0.0722 };

function validatePoint(point, name) {
  if (!point || typeof point !== 'object') throw new Error(`${name} point must contain RGB values`);
  for (const channel of CHANNELS) {
    const value = Number(point[channel]);
    if (!Number.isFinite(value) || value < 0 || value > 255) {
      throw new Error(`${name} point ${channel.toUpperCase()} must be between 0 and 255`);
    }
  }
}

function rec709Luma(rgb) {
  validatePoint(rgb, 'gray');
  return CHANNELS.reduce((sum, channel) => sum + Number(rgb[channel]) * LUMA[channel], 0);
}

function endpointSlope(firstSpan, secondSpan, firstSecant, secondSecant) {
  let slope = ((2 * firstSpan + secondSpan) * firstSecant - firstSpan * secondSecant)
    / (firstSpan + secondSpan);
  if (Math.sign(slope) !== Math.sign(firstSecant)) return 0;
  if (Math.sign(firstSecant) !== Math.sign(secondSecant) && Math.abs(slope) > Math.abs(3 * firstSecant)) {
    slope = 3 * firstSecant;
  }
  return slope;
}

function monotoneSlopes(points) {
  const spans = [];
  const secants = [];
  for (let index = 0; index < points.length - 1; index += 1) {
    const span = points[index + 1].x - points[index].x;
    spans.push(span);
    secants.push((points[index + 1].y - points[index].y) / span);
  }
  if (points.length === 2) return [secants[0], secants[0]];
  const slopes = new Array(points.length);
  slopes[0] = endpointSlope(spans[0], spans[1], secants[0], secants[1]);
  slopes[slopes.length - 1] = endpointSlope(
    spans[spans.length - 1], spans[spans.length - 2],
    secants[secants.length - 1], secants[secants.length - 2],
  );
  for (let index = 1; index < points.length - 1; index += 1) {
    const previous = secants[index - 1];
    const next = secants[index];
    if (previous === 0 || next === 0 || Math.sign(previous) !== Math.sign(next)) {
      slopes[index] = 0;
      continue;
    }
    const previousWeight = 2 * spans[index] + spans[index - 1];
    const nextWeight = spans[index] + 2 * spans[index - 1];
    slopes[index] = (previousWeight + nextWeight)
      / (previousWeight / previous + nextWeight / next);
  }
  return slopes;
}

function monotoneHermite(x, x0, x1, y0, y1, slope0, slope1) {
  const span = x1 - x0;
  const t = (x - x0) / span;
  const t2 = t * t;
  const t3 = t2 * t;
  const h00 = 2 * t3 - 3 * t2 + 1;
  const h10 = t3 - 2 * t2 + t;
  const h01 = -2 * t3 + 3 * t2;
  const h11 = t3 - t2;
  return h00 * y0 + h10 * span * slope0 + h01 * y1 + h11 * span * slope1;
}

function createChannelLut(samples, channel) {
  const points = [{ x: 0, y: 0 }, { x: 255, y: 255 }];
  for (const [name, sample] of Object.entries(samples)) {
    if (!sample) continue;
    points.push({ x: Number(sample[channel]), y: TARGETS[name], name });
  }
  points.sort((left, right) => left.x - right.x);
  const unique = [];
  for (const point of points) {
    const existing = unique.at(-1);
    if (existing?.x === point.x) {
      if (existing.y !== point.y) {
        throw new Error(`${channel.toUpperCase()} channel samples conflict at input ${point.x}: ${existing.name || 'curve endpoint'} and ${point.name || 'curve endpoint'}`);
      }
      if (point.name) existing.name = existing.name ? `${existing.name} / ${point.name}` : point.name;
    } else {
      unique.push({ ...point });
    }
  }
  for (let index = 1; index < unique.length; index += 1) {
    if (unique[index].y < unique[index - 1].y) {
      throw new Error(`${channel.toUpperCase()} channel samples must increase from black to gray to white`);
    }
  }
  if (unique.length === 1) return Array.from({ length: 256 }, (_, value) => value);

  const slopes = monotoneSlopes(unique);
  const lut = new Array(256);
  let segment = 0;
  for (let input = 0; input < 256; input += 1) {
    while (segment < unique.length - 2 && input > unique[segment + 1].x) segment += 1;
    const left = unique[segment];
    const right = unique[segment + 1];
    const output = input <= left.x ? left.y : input >= right.x ? right.y
      : monotoneHermite(input, left.x, right.x, left.y, right.y, slopes[segment], slopes[segment + 1]);
    lut[input] = Math.max(0, Math.min(255, Math.round(output)));
  }
  return lut;
}

function buildToneCurve(calibration = {}, mode = 'rgb') {
  if (!calibration || typeof calibration !== 'object' || Array.isArray(calibration)) {
    throw new Error('calibration points must be an object');
  }
  if (!['rgb', 'luminance'].includes(mode)) throw new Error('curve mode must be rgb or luminance');
  const points = {};
  for (const name of Object.keys(TARGETS)) {
    const point = calibration[name];
    if (point == null) {
      points[name] = null;
      continue;
    }
    validatePoint(point, name);
    points[name] = Object.fromEntries(CHANNELS.map(channel => [channel, Math.round(Number(point[channel]))]));
  }

  // Black, gray and white targets remain optional. Luminance mode uses one
  // Rec.709 input value per sample, while RGB mode keeps three channel curves.
  const luminanceLut = mode === 'luminance'
    ? createChannelLut(Object.fromEntries(Object.entries(points).map(([name, point]) => [
      name, point ? { luma: Math.round(rec709Luma(point)) } : null,
    ])), 'luma')
    : null;
  const lut = mode === 'rgb'
    ? Object.fromEntries(CHANNELS.map(channel => [channel, createChannelLut(points, channel)]))
    : Object.fromEntries(CHANNELS.map(channel => [channel, luminanceLut]));
  const hasEffect = mode === 'luminance'
    ? luminanceLut.some((value, input) => value !== input)
    : CHANNELS.some(channel => lut[channel].some((value, input) => value !== input));
  return {
    version: 1,
    mode,
    grayTarget: TARGETS.gray,
    points,
    hasEffect,
    lut,
    luminanceLut,
  };
}

function applyToneCurve(image, curve, mode = curve?.mode ?? 'rgb') {
  if (!image || !image.data || !Number.isInteger(image.width) || !Number.isInteger(image.height)) {
    throw new Error('image must contain pixel data and integer width/height');
  }
  if (!curve?.lut || !CHANNELS.every(channel => Array.isArray(curve.lut[channel]) && curve.lut[channel].length === 256)) {
    throw new Error('tone curve must contain 256-entry R, G and B lookup tables');
  }
  const data = new Uint8Array(image.data);
  if (mode === 'luminance') {
    const lut = curve.luminanceLut || curve.lut.r;
    if (!Array.isArray(lut) || lut.length !== 256) throw new Error('luminance curve must contain 256 values');
    for (let offset = 0; offset < data.length; offset += 4) {
      data[offset] = lut[data[offset]];
      data[offset + 1] = lut[data[offset + 1]];
      data[offset + 2] = lut[data[offset + 2]];
    }
    return { width: image.width, height: image.height, data };
  }
  if (mode !== 'rgb') throw new Error('curve mode must be rgb or luminance');
  for (let offset = 0; offset < data.length; offset += 4) {
    data[offset] = curve.lut.r[data[offset]];
    data[offset + 1] = curve.lut.g[data[offset + 1]];
    data[offset + 2] = curve.lut.b[data[offset + 2]];
  }
  return { width: image.width, height: image.height, data };
}

module.exports = { buildToneCurve, applyToneCurve, rec709Luma, TARGETS };
