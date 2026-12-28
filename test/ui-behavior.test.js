'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const publicDirectory = path.join(__dirname, '../public');
const html = fs.readFileSync(path.join(publicDirectory, 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(publicDirectory, 'app.js'), 'utf8');

// A deliberately small DOM fixture keeps behavior tests independent of camera,
// browser and network availability. Layout dimensions are explicit test inputs.
class Element {
  constructor(id = '') {
    this.id = id;
    this.listeners = {};
    this.dataset = {};
    this.attributes = {};
    this.style = {};
    this.checked = false;
    this.disabled = false;
    this.hidden = false;
    this.textContent = '';
    this.value = '';
    this.options = [];
    const classes = new Set();
    this.classList = {
      toggle(name, enabled) { enabled ? classes.add(name) : classes.delete(name); },
      contains(name) { return classes.has(name); },
    };
  }
  addEventListener(name, callback) { (this.listeners[name] ||= []).push(callback); }
  fire(name, event = {}) {
    for (const callback of this.listeners[name] || []) {
      callback({ currentTarget: this, preventDefault() {}, ...event });
    }
  }
  setAttribute(name, value) { this.attributes[name] = value; }
  getBoundingClientRect() { return { left: 0, top: 0, width: 640, height: 480 }; }
  replaceChildren(...options) { this.options = options; }
  blur() { this.fire('blur'); }
  setPointerCapture() {}
  getContext() { return new Proxy({}, { get: () => () => {}, set: () => true }); }
}

async function createHarness() {
  const elements = new Map([...html.matchAll(/\bid="([^"]+)"/g)]
    .map(match => [`#${match[1]}`, new Element(match[1])]));
  for (const selector of ['.preview-wrap', '.state-indicator']) elements.set(selector, new Element(selector));
  const curvePickers = ['black', 'gray', 'white'].map(target => {
    const element = new Element();
    element.dataset.curveTarget = target;
    return element;
  });
  const modeButtons = ['original', 'wysiwyg'].map(mode => {
    const element = elements.get(`#capture-mode-${mode}`);
    element.dataset.captureMode = mode;
    return element;
  });
  const document = {
    activeElement: null,
    querySelector(selector) {
      if (!elements.has(selector)) throw new Error(`Missing fixture element ${selector}`);
      return elements.get(selector);
    },
    querySelectorAll(selector) {
      if (selector === '[data-curve-target]') return curvePickers;
      if (selector === '[data-capture-mode]') return modeButtons;
      return [];
    },
  };
  const element = selector => document.querySelector(selector);
  element('#preview').naturalWidth = 640;
  element('#preview').naturalHeight = 480;
  element('#focus-threshold').value = '36';
  element('#focus-strength').value = '1';
  element('#curve-chart').width = 256;
  element('#curve-chart').height = 160;

  const server = {
    processing: {
      invert: false,
      curveEnabled: false,
      curvePoints: { black: null, gray: null, white: null },
      toneCurve: { hasEffect: false, lut: { r: Array.from({ length: 256 }, (_, value) => value), g: Array.from({ length: 256 }, (_, value) => value), b: Array.from({ length: 256 }, (_, value) => value) } },
      focusPeaking: false,
      focusThreshold: 36,
      focusStrength: 1,
    },
    captureMode: 'original',
    captureFailure: false,
    failNextProcessing: false,
    failNextMode: false,
    failNextSample: false,
  };
  const calls = [];
  const failedResponse = error => ({ ok: false, status: 502, json: async () => ({ error }) });
  const response = result => ({ ok: true, status: 200, json: async () => structuredClone(result) });
  async function fetch(url, options = {}) {
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ url, method: options.method || 'GET', body });
    if (url === '/api/status') return response({
      streaming: false, framesThisStream: 0, streamWanted: false,
      processing: server.processing, captureMode: server.captureMode,
    });
    if (url === '/api/processing') {
      if (body && server.failNextProcessing) {
        server.failNextProcessing = false;
        return failedResponse('测试配置写入失败');
      }
      if (body) server.processing = { ...server.processing, ...body };
      return response({ processing: server.processing });
    }
    if (url === '/api/capture-mode') {
      if (body && server.failNextMode) {
        server.failNextMode = false;
        return failedResponse('测试模式写入失败');
      }
      if (body) server.captureMode = body.mode;
      return response({ captureMode: server.captureMode });
    }
    if (url === '/api/curve/sample') {
      if (server.failNextSample) {
        server.failNextSample = false;
        return failedResponse('测试取样失败');
      }
      const points = {
        black: { r: 10, g: 11, b: 12 },
        gray: { r: 120, g: 125, b: 130 },
        white: { r: 235, g: 240, b: 245 },
      };
      server.processing = {
        ...server.processing,
        curvePoints: { ...server.processing.curvePoints, [body.target]: points[body.target] },
      };
      const identity = Array.from({ length: 256 }, (_, value) => value);
      server.processing = { ...server.processing, curveEnabled: true, toneCurve: { hasEffect: true, lut: { r: identity, g: identity, b: identity } } };
      return response({ processing: server.processing });
    }
    if (url === '/api/curve/reset') {
      server.processing = {
        ...server.processing,
        curvePoints: { black: null, gray: null, white: null }, curveEnabled: false,
      };
      return response({ processing: server.processing });
    }
    if (url === '/api/camera/capture') {
      if (server.captureFailure) return {
        ok: false, status: 502,
        json: async () => ({ error: '测试处理失败', originalFiles: ['/Downloads/original.CR2'] }),
      };
      return response({
        files: ['/Downloads/original.CR2'],
        processedFiles: ['/Downloads/original_processed.jpg'], directory: '/Downloads',
      });
    }
    // Any unexpected camera-setting access must fail the test immediately.
    throw new Error(`Unexpected request ${url}`);
  }
  const windowListeners = {};
  const context = vm.createContext({
    document,
    window: { addEventListener(name, callback) { (windowListeners[name] ||= []).push(callback); } },
    location: { protocol: 'http:', host: 'offline.test' },
    WebSocket: class { send() {} },
    fetch, URLSearchParams, Date, JSON, Number, Boolean, String, Array, Object, Math, Promise, Set,
    setTimeout: () => 0, clearTimeout() {}, setInterval() {}, console,
  });
  const run = script => vm.runInContext(script, context);
  run(app);
  await new Promise(resolve => setImmediate(resolve));
  return {
    server, calls, element, curvePickers, modeButtons, run,
    live() { run('latestStatus = {streaming:true,framesThisStream:1,width:640,height:480}; updateCurvePickControls()'); },
    pointer(x, y) { element('.preview-wrap').fire('pointerdown', { button: 0, clientX: x, clientY: y }); },
    escape() { for (const listener of windowListeners.keydown || []) listener({ key: 'Escape' }); },
    processingDone() { return run('processingQueue'); },
    capture() { return element('#capture').onclick(); },
    captures() { return calls.filter(call => call.url === '/api/camera/capture'); },
  };
}

test('curve calibration uses preview coordinates, enables after three points and resets', async () => {
  const harness = await createHarness();
  const { element, curvePickers } = harness;
  assert.equal(element('#curve-enabled').disabled, false);
  element('#curve-enabled').checked = true;
  element('#curve-enabled').fire('change');
  await harness.processingDone();
  assert.match(element('#curve-status').textContent, /无取样点.*原画面效果/);
  assert.ok(curvePickers.every(button => button.disabled));
  harness.live();
  for (const [index, target] of ['black', 'gray', 'white'].entries()) {
    curvePickers[index].onclick();
    assert.equal(curvePickers[index].attributes['aria-pressed'], 'true');
    harness.pointer(100 + index * 100, 100);
    await harness.processingDone();
    assert.match(element(`#curve-${target}-value`).textContent, /\d/);
  }
  const sampleCalls = harness.calls.filter(call => call.url === '/api/curve/sample');
  assert.deepEqual(sampleCalls[0].body, { target: 'black', x: 100, y: 100, width: 5, height: 5 });
  assert.equal(element('#curve-enabled').checked, true);
  assert.equal(element('#curve-enabled').disabled, false);
  assert.ok(element('#curve-status').textContent.includes('3 / 3 个参考点'));
  element('#reset-curve').onclick();
  await harness.processingDone();
  assert.equal(element('#curve-enabled').checked, false);
  assert.equal(element('#curve-enabled').disabled, false);
  element('#curve-enabled').checked = true;
  element('#curve-enabled').fire('change');
  await harness.processingDone();
  assert.match(element('#curve-status').textContent, /无取样点.*原画面效果/);
  for (const target of ['black', 'gray', 'white']) assert.equal(element(`#curve-${target}-value`).textContent, '未取样');
  assert.equal(harness.calls.some(call => call.url === '/api/camera/settings' || call.url === '/api/camera/focus'), false);
});

test('luminance curve switch saves its mode immediately', async () => {
  const harness = await createHarness();
  const toggle = harness.element('#curve-luminance');
  toggle.checked = true;
  toggle.fire('change');
  await harness.processingDone();
  assert.equal(harness.server.processing.curveMode, 'luminance');
  const write = harness.calls.find(call => call.url === '/api/processing' && call.method === 'POST');
  assert.equal(write.body.curveMode, 'luminance');
});

test('curve picking respects letterboxing, cancels with Escape and recovers after a failed sample', async () => {
  const harness = await createHarness();
  harness.live();
  harness.element('#preview').naturalWidth = 1280;
  harness.element('#preview').naturalHeight = 720;
  harness.curvePickers[0].onclick();
  harness.pointer(320, 10); // Outside the 16:9 image contained in a 4:3 viewport.
  assert.equal(harness.calls.filter(call => call.url === '/api/curve/sample').length, 0);
  harness.server.failNextSample = true;
  harness.pointer(320, 240);
  await harness.processingDone();
  assert.match(harness.element('#curve-status').textContent, /测试取样失败/);
  assert.equal(harness.curvePickers[0].disabled, false);
  harness.pointer(320, 240);
  await harness.processingDone();
  const samples = harness.calls.filter(call => call.url === '/api/curve/sample');
  assert.deepEqual(samples[1].body, { target: 'black', x: 640, y: 360, width: 5, height: 5 });
  assert.match(harness.element('#curve-black-value').textContent, /10/);
  harness.curvePickers[1].onclick();
  harness.escape();
  assert.equal(harness.curvePickers[1].attributes['aria-pressed'], 'false');
  assert.equal(harness.element('#curve-pick-hint').hidden, true);
});

test('capture drains processing and mode queues, rejects duplicate clicks and reports output files', async () => {
  const harness = await createHarness();
  harness.element('#invert').checked = true;
  harness.element('#invert').fire('change');
  harness.modeButtons[1].onclick();
  const firstCapture = harness.capture();
  const duplicateCapture = harness.capture();
  assert.equal(harness.element('#capture').disabled, true);
  await Promise.all([firstCapture, duplicateCapture]);
  assert.equal(harness.captures().length, 1);
  const captureCall = harness.captures()[0];
  assert.equal(captureCall.body.mode, 'wysiwyg');
  assert.ok(harness.calls.findIndex(call => call.url === '/api/processing' && call.method === 'POST') < harness.calls.indexOf(captureCall));
  assert.ok(harness.calls.findIndex(call => call.url === '/api/capture-mode' && call.method === 'POST') < harness.calls.indexOf(captureCall));
  assert.match(harness.element('#capture-result').textContent, /original_processed.jpg/);
  assert.match(harness.element('#capture-result').textContent, /original.CR2/);
  assert.equal(harness.element('#capture').disabled, false);
});

test('configuration and mode failures block capture until retry succeeds', async () => {
  const harness = await createHarness();
  harness.server.failNextProcessing = true;
  harness.element('#invert').checked = true;
  harness.element('#invert').fire('change');
  await harness.processingDone();
  await harness.capture();
  assert.equal(harness.captures().length, 0);
  assert.match(harness.element('#capture-result').textContent, /预览配置尚未成功应用/);
  harness.element('#invert').fire('change'); // The same desired payload can be retried.
  await harness.processingDone();
  harness.server.failNextMode = true;
  harness.modeButtons[1].onclick();
  await harness.capture();
  assert.equal(harness.captures().length, 0);
  assert.match(harness.element('#capture-result').textContent, /测试模式写入失败/);
  harness.modeButtons[1].onclick(); // The same mode can be retried after failure.
  await harness.capture();
  assert.equal(harness.captures().length, 1);
  assert.equal(harness.captures()[0].body.mode, 'wysiwyg');
});

test('photo-processing failure reports retained originals and restores capture controls', async () => {
  const harness = await createHarness();
  harness.server.captureFailure = true;
  await harness.capture();
  assert.match(harness.element('#capture-result').textContent, /相机原片已保留/);
  assert.match(harness.element('#capture-result').textContent, /original.CR2/);
  assert.equal(harness.element('#capture').disabled, false);
  assert.ok(harness.modeButtons.every(button => !button.disabled));
  harness.server.captureFailure = false;
  await harness.capture();
  assert.equal(harness.captures().length, 2);
  assert.match(harness.element('#capture-result').textContent, /original_processed.jpg/);
});
