'use strict';

const { buildToneCurve, applyToneCurve } = require('./tone-curve');

const DEFAULTS = Object.freeze({
  invert: false,
  curveEnabled: false,
  focusPeaking: false,
  focusThreshold: 36,
  focusStrength: 1,
});

function normalizeProcessing(source = {}) {
  const curveMode = source.curveMode ?? 'rgb';
  if (!['rgb', 'luminance'].includes(curveMode)) throw new Error('curveMode must be rgb or luminance');
  const threshold = Number(source.focusThreshold ?? DEFAULTS.focusThreshold);
  const strength = Number(source.focusStrength ?? DEFAULTS.focusStrength);
  const curvePoints = {};
  for (const target of ['black', 'gray', 'white']) {
    const point = source.curvePoints?.[target];
    if (point == null) {
      curvePoints[target] = null;
      continue;
    }
    curvePoints[target] = {};
    for (const channel of ['r', 'g', 'b']) {
      const value = point[channel];
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 255) {
        throw new Error(`${target} ${channel.toUpperCase()} must be a number between 0 and 255`);
      }
      curvePoints[target][channel] = Math.round(value);
    }
  }
  const toneCurve = buildToneCurve(curvePoints, curveMode);
  const curveEnabled = Boolean(source.curveEnabled ?? DEFAULTS.curveEnabled);
  return {
    invert: Boolean(source.invert ?? DEFAULTS.invert),
    curveEnabled,
    curveMode,
    curvePoints,
    toneCurve,
    focusPeaking: Boolean(source.focusPeaking ?? DEFAULTS.focusPeaking),
    focusThreshold: Math.round(Math.min(255, Math.max(1, Number.isFinite(threshold) ? threshold : DEFAULTS.focusThreshold))),
    focusStrength: Math.round(Math.min(2, Math.max(0.25, Number.isFinite(strength) ? strength : DEFAULTS.focusStrength)) * 100) / 100,
  };
}

function cloneImage(image) {
  return { width: image.width, height: image.height, data: new Uint8Array(image.data) };
}

function invertImage(image) {
  const output = cloneImage(image);
  for (let index = 0; index < output.data.length; index += 4) {
    output.data[index] = 255 - output.data[index];
    output.data[index + 1] = 255 - output.data[index + 1];
    output.data[index + 2] = 255 - output.data[index + 2];
  }
  return output;
}

// The calibration eyedroppers read this image, before the saved curve and peaking.
// This also permits sampling black/gray/white on a negative after basic inversion.
function calibrationImage(image, settings = {}) {
  return settings.invert ? invertImage(image) : image;
}

function applyPhotoEffects(image, settings = {}) {
  const base = calibrationImage(image, settings);
  return settings.curveEnabled && settings.toneCurve?.hasEffect
    ? applyToneCurve(base, settings.toneCurve, settings.curveMode)
    : base;
}

function luminance(data, offset) {
  return data[offset] * 0.2126 + data[offset + 1] * 0.7152 + data[offset + 2] * 0.0722;
}

// Sobel edge magnitude is the common baseline for focus-peaking displays. The
// overlay is deliberately kept separate from sampleImage so red peaking marks
// never change sampled colors.
function applyFocusPeaking(image, threshold, strength) {
  const output = cloneImage(image);
  const { width, height, data } = image;
  if (width < 3 || height < 3) return output;
  const safeThreshold = Math.max(1, threshold);
  const redBoost = Math.min(255, Math.round(220 + 35 * strength));
  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      const topLeft = luminance(data, ((y - 1) * width + x - 1) * 4);
      const top = luminance(data, ((y - 1) * width + x) * 4);
      const topRight = luminance(data, ((y - 1) * width + x + 1) * 4);
      const left = luminance(data, (y * width + x - 1) * 4);
      const right = luminance(data, (y * width + x + 1) * 4);
      const bottomLeft = luminance(data, ((y + 1) * width + x - 1) * 4);
      const bottom = luminance(data, ((y + 1) * width + x) * 4);
      const bottomRight = luminance(data, ((y + 1) * width + x + 1) * 4);
      const gx = -topLeft + topRight - 2 * left + 2 * right - bottomLeft + bottomRight;
      const gy = -topLeft - 2 * top - topRight + bottomLeft + 2 * bottom + bottomRight;
      const magnitude = Math.sqrt(gx * gx + gy * gy);
      if (magnitude < safeThreshold * 4) continue;
      const offset = (y * width + x) * 4;
      const originalLuma = luminance(data, offset);
      const alpha = Math.min(1, 0.66 + (magnitude / 1024) * strength);
      output.data[offset] = redBoost;
      output.data[offset + 1] = Math.round(originalLuma * (1 - alpha) * 0.22);
      output.data[offset + 2] = Math.round(originalLuma * (1 - alpha) * 0.22);
      output.data[offset + 3] = data[offset + 3];
    }
  }
  return output;
}

function processFrame(image, settings = {}) {
  const options = normalizeProcessing(settings);
  const sampleImage = applyPhotoEffects(image, options);
  const displayImage = options.focusPeaking
    ? applyFocusPeaking(sampleImage, options.focusThreshold, options.focusStrength)
    : sampleImage;
  return {
    options,
    sampleImage,
    displayImage,
    changed: options.invert || (options.curveEnabled && options.toneCurve?.hasEffect) || options.focusPeaking,
  };
}

module.exports = {
  DEFAULTS,
  normalizeProcessing,
  invertImage,
  calibrationImage,
  applyPhotoEffects,
  applyFocusPeaking,
  processFrame,
};
