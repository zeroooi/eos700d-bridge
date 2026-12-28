'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
const app = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '../public/style.css'), 'utf8');

test('camera and focus controls are native selects populated from camera choices', () => {
  for (const id of ['shutter', 'iso', 'aperture', 'exposure-compensation', 'focus-mode', 'autofocus', 'manual-focus-drive']) {
    assert.match(html, new RegExp(`<select id="${id}"`));
  }
  assert.doesNotMatch(html, /<datalist\b|\blist="(?:shutter|iso|aperture|ev|focus)/i);
  assert.match(html, /id="exposure-compensation-note"/);
  assert.match(app, /Array\.isArray\(setting\?\.choices\)/);
  assert.match(app, /select\.replaceChildren\(\.\.\.entries\.map\(entry => new Option/);
  assert.match(app, /步进 1\/3 EV/);
  assert.match(app, /if \(active && \(!settingsControlsLoaded \|\| !focusControlsLoaded\)\) loadCameraControls\(\)/);
});

test('camera and focus setting changes write automatically without submit buttons', () => {
  assert.doesNotMatch(html, /id="apply-settings"|id="apply-focus"/);
  assert.match(app, /document\.querySelector\(selector\)\.addEventListener\('change', \(\) => scheduleCameraSettingWrite\(key\)\)/);
  assert.match(app, /document\.querySelector\('#focus-mode'\)\.addEventListener\('change'/);
  assert.match(app, /document\.querySelector\('#autofocus'\)\.addEventListener\('change'/);
  assert.match(app, /document\.querySelector\('#manual-focus-drive'\)\.addEventListener\('change'/);
});

test('processing toggles submit immediately and numeric peak controls submit on blur or Enter', () => {
  assert.match(app, /for \(const control of \[focusPeaking, invert, curveEnabled, curveLuminance\]\) control\.addEventListener\('change', applyProcessing\)/);
  assert.match(app, /control\.addEventListener\('blur', applyProcessing\)/);
  assert.match(app, /event\.key !== 'Enter'/);
  assert.doesNotMatch(html, /id="apply-processing"/);
});

test('preview region is drawn over the image and sampled at 200 ms intervals', () => {
  assert.match(html, /id="sample-rectangle" class="sample-rectangle"/);
  assert.match(html, /id="add-area"/);
  assert.match(html, /id="sample-rgb"/);
  assert.match(app, /previewWrap\.addEventListener\('pointerdown'/);
  assert.match(app, /previewWrap\.addEventListener\('pointermove'/);
  assert.match(app, /setInterval\(sampleSelectedRegion, 200\)/);
  assert.doesNotMatch(html, /class="sample-fields"|id="color-result"/);
});


test('curve calibration replaces negative mode and has three eyedroppers plus explicit reset', () => {
  assert.doesNotMatch(html + app, /negativeFilm|negative-film|负片处理模式/);
  assert.match(html, /id="curve-enabled"/);
  assert.match(html, /id="curve-luminance"/);
  assert.match(html, /RGB 同步曲线/);
  assert.doesNotMatch(html, /id="curve-enabled"[^>]*disabled/);
  assert.match(app, /曲线已启用并保存/);
  assert.match(html, /id="reset-curve"/);
  for (const target of ['black', 'gray', 'white']) assert.match(html, new RegExp(`data-curve-target="${target}"`));
  assert.match(app, /\/api\/curve\/sample/);
  assert.match(app, /\/api\/curve\/reset/);
  assert.match(app, /已设置 \u0024\{count\} \/ 3 个参考点/);
  assert.match(app, /pointInPreview\(event\.clientX, event\.clientY\)/);
  assert.match(css, /\.preview-wrap > img \{ position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain;/);
});

test('capture supports original and wysiwyg without sampling a preview canvas', () => {
  assert.match(html, /data-capture-mode="original"/);
  assert.match(html, /data-capture-mode="wysiwyg"/);
  assert.match(app, /\/api\/capture-mode/);
  assert.match(app, /processedFiles/);
  assert.match(app, /originalFiles/);
  assert.doesNotMatch(app, /toDataURL|toBlob|drawImage/);
});
