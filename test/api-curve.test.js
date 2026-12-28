'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const jpeg = require('jpeg-js');

const ROOT = path.resolve(__dirname, '..');
const TARGETS = ['black', 'gray', 'white'];
const SAMPLE_X = { black: 10, gray: 30, white: 50 };

function makeStripes(width, height) {
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const shade = [235, 135, 25][Math.min(2, Math.floor(x / width * 3))];
      const offset = (y * width + x) * 4;
      data[offset] = shade;
      data[offset + 1] = shade;
      data[offset + 2] = shade;
      data[offset + 3] = 255;
    }
  }
  return jpeg.encode({ width, height, data }, 100).data;
}

function pixelAt(image, x, y) {
  const offset = (y * image.width + x) * 4;
  return [...image.data.subarray(offset, offset + 3)];
}

function assertRgbNear(rgb, expected, tolerance = 2) {
  const values = Array.isArray(rgb) ? rgb : [rgb.r, rgb.g, rgb.b];
  for (let channel = 0; channel < 3; channel += 1) {
    assert.ok(Math.abs(values[channel] - expected[channel]) <= tolerance,
      `channel ${channel} was ${values[channel]}, expected ${expected[channel]} ±${tolerance}`);
  }
}

async function waitFor(probe, message, timeout = 10000) {
  const deadline = Date.now() + timeout;
  let latestError;
  while (Date.now() < deadline) {
    try {
      const result = await probe();
      if (result) return result;
    } catch (error) { latestError = error; }
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  throw new Error(`${message}${latestError ? ` (${latestError.message})` : ''}`);
}

async function unusedPort() {
  const listener = net.createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  assert.notEqual(port, 8787, 'tests must never use the live camera service port');
  return port;
}

async function makeHarness(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'eos700d-api-test-'));
  const mock = path.join(directory, 'gphoto2-mock');
  const previewFile = path.join(directory, 'preview.jpg');
  const photoFile = path.join(directory, 'capture.jpg');
  const controlFile = path.join(directory, 'mock-control.json');
  const callsFile = path.join(directory, 'mock-calls.jsonl');
  const settingsFile = path.join(directory, 'settings', 'processing.json');
  const downloads = path.join(directory, 'downloads');
  await fs.writeFile(previewFile, makeStripes(60, 40));
  await fs.writeFile(photoFile, makeStripes(360, 240));
  await fs.writeFile(controlFile, '{}');
  await fs.writeFile(callsFile, '');
  // The executable has no camera code. Every invocation is recorded and reads
  // only deterministic files under this test's temporary directory.
  await fs.writeFile(mock, `#!${process.execPath}
'use strict';
const fs = require('node:fs');
const args = process.argv.slice(2);
const base = ${JSON.stringify(directory)};
const log = (type) => fs.appendFileSync(base + '/mock-calls.jsonl', JSON.stringify({ type, args }) + '\\n');
if (args.includes('--capture-movie')) {
  log('stream');
  const frame = fs.readFileSync(base + '/preview.jpg');
  process.stdout.on('error', () => process.exit(0));
  process.stdout.write(frame);
  setInterval(() => process.stdout.write(frame), 45);
} else if (args.includes('--capture-image-and-download')) {
  log('capture-start');
  const config = JSON.parse(fs.readFileSync(base + '/mock-control.json', 'utf8'));
  setTimeout(() => {
    const pattern = args[args.indexOf('--filename') + 1];
    if (!pattern) process.exit(3);
    const output = pattern.replace('%n', '1').replace('%C', 'jpg');
    fs.mkdirSync(require('node:path').dirname(output), { recursive: true });
    fs.writeFileSync(output, config.corrupt ? Buffer.from('invalid JPEG test fixture') : fs.readFileSync(base + '/capture.jpg'));
    process.stdout.write('Saving file as ' + output + '\\n');
    log('capture-finish');
  }, config.delayMs || 0);
} else {
  log('unexpected');
  process.stderr.write('Mock does not implement this command');
  process.exitCode = 2;
}
`, { mode: 0o700 });

  let child;
  let childExit;
  let output = '';
  let base;
  async function stop() {
    if (!child) return;
    const running = child;
    const exited = childExit;
    child = null;
    if (running.exitCode !== null || running.signalCode !== null) return;
    running.kill('SIGTERM');
    const forced = setTimeout(() => running.kill('SIGKILL'), 4000);
    try { await exited; }
    finally { clearTimeout(forced); }
  }
  t.after(async () => {
    await stop();
    await fs.rm(directory, { recursive: true, force: true });
  });

  async function start() {
    const port = await unusedPort();
    base = `http://127.0.0.1:${port}`;
    output = '';
    child = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        HOST: '127.0.0.1', PORT: String(port),
        CAMERA_AUTOSTART: '0', CAMERA_RETRY: '0',
        GPHOTO2_BIN: mock,
        EOS_SETTINGS_FILE: settingsFile,
        EOS_DOWNLOAD_DIR: downloads,
      },
    });
    childExit = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    child.stdout.on('data', chunk => { output = (output + chunk.toString()).slice(-12000); });
    child.stderr.on('data', chunk => { output = (output + chunk.toString()).slice(-12000); });
    await waitFor(async () => {
      if (child.exitCode !== null) throw new Error(`test server exited\n${output}`);
      const status = await api('/api/status');
      assert.equal(status.backend, mock);
      assert.equal(status.streamWanted, false);
      return status;
    }, `test server did not start\n${output}`, 15000);
  }

  async function api(route, method = 'GET', body, expectedStatus = 200, timeout = 10000) {
    const response = await fetch(base + route, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
    const data = await response.json();
    assert.equal(response.status, expectedStatus, `${method} ${route} returned ${response.status}: ${JSON.stringify(data)}`);
    return data;
  }

  async function streaming() {
    await api('/api/stream/start', 'POST', {});
    return waitFor(async () => {
      const status = await api('/api/status');
      return status.streaming && status.framesThisStream > 0 && status.width === 60 && status.height === 40 && status;
    }, 'mock preview did not produce frames');
  }

  async function sample(source, x = 30) {
    return api(`/api/sample?source=${source}&x=${x}&y=20&width=1&height=1`);
  }

  async function calibrate() {
    await api('/api/processing', 'POST', { invert: true });
    let response;
    for (const target of TARGETS) {
      response = await api('/api/curve/sample', 'POST', { target, x: SAMPLE_X[target], y: 20, width: 1, height: 1 });
      assert.equal(response.processing.curveEnabled, true, 'one or two points can enable an effective curve');
      assert.equal(response.processing.toneCurve.hasEffect, true);
    }
    return response.processing;
  }

  return {
    start, stop, api, streaming, sample, calibrate,
    directory, downloads, controlFile, settingsFile, callsFile, photoFile,
    async snapshot() {
      const response = await fetch(base + '/snapshot.jpg', { signal: AbortSignal.timeout(10000) });
      assert.equal(response.status, 200);
      return jpeg.decode(Buffer.from(await response.arrayBuffer()), { useTArray: true });
    },
    async calls() {
      return (await fs.readFile(callsFile, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
    },
  };
}

test('isolated curve API stores calibration, samples before the curve, and preserves state across restarts', {
  timeout: 60000,
  skip: process.platform === 'win32' ? 'legacy gphoto2 fixture uses a POSIX shebang executable' : false,
}, async t => {
  const harness = await makeHarness(t);
  const { api, start, stop, streaming, sample } = harness;
  await start();
  const capabilities = (await api('/api/capabilities')).capabilities;
  assert.equal(capabilities.processing.curveEnabled, true);
  assert.equal(capabilities.processing.curveSampling, true);
  assert.deepEqual(capabilities.processing.curveModes, ['rgb', 'luminance']);
  assert.equal(capabilities.processing.persistent, true);
  assert.equal(Object.hasOwn(capabilities.processing, 'negativeFilm'), false);
  assert.deepEqual(capabilities.capture.modes, ['original', 'wysiwyg']);
  assert.equal((await api('/api/status')).streaming, false);
  assert.equal((await harness.calls()).length, 0, 'autostart must not invoke even the mock backend');
  await api('/api/curve/sample', 'POST', { target: 'black', x: 10, y: 20 }, 503);
  await streaming();

  const raw = (await sample('raw', 10)).rgb;
  assertRgbNear(raw, [235, 235, 235]);
  const singleBlack = await api('/api/curve/sample', 'POST', { target: 'black', x: 10, y: 20, width: 1, height: 1 });
  assert.equal(singleBlack.processing.curveEnabled, true);
  assert.deepEqual(singleBlack.processing.curvePoints, { black: { r: 235, g: 235, b: 235 }, gray: null, white: null });
  assertRgbNear((await sample('processed', 10)).rgb, [0, 0, 0], 0);
  const processing = await harness.calibrate();
  assert.equal(processing.invert, true);
  assert.equal(processing.curveEnabled, true);
  assert.equal(processing.toneCurve.grayTarget, 128);
  for (const target of TARGETS) {
    const expected = { black: 20, gray: 120, white: 230 }[target];
    assertRgbNear(processing.curvePoints[target], [expected, expected, expected]);
  }
  assert.deepEqual((await sample('raw', 10)).rgb, raw);
  assertRgbNear((await sample('precurve', 10)).rgb, [20, 20, 20]);
  assertRgbNear((await sample('processed', 10)).rgb, [0, 0, 0], 0);
  assertRgbNear((await sample('processed', 30)).rgb, [128, 128, 128], 0);
  assertRgbNear((await sample('processed', 50)).rgb, [255, 255, 255], 0);

  const repeatedGray = await api('/api/curve/sample', 'POST', { target: 'gray', x: 30, y: 20, width: 1, height: 1 });
  assert.deepEqual(repeatedGray.sample.rgb, (await sample('precurve', 30)).rgb,
    'calibration must read the precurve stage even after a saved curve is active');
  assert.notDeepEqual(repeatedGray.sample.rgb, (await sample('processed', 30)).rgb);
  const edgeSample = (await sample('processed', 19)).rgb;
  await api('/api/processing', 'POST', { focusPeaking: true, focusThreshold: 1, focusStrength: 2 });
  assert.deepEqual((await sample('processed', 19)).rgb, edgeSample, 'peaking must never pollute measured RGB');
  const display = await harness.snapshot();
  let markedPixels = 0;
  for (let offset = 0; offset < display.data.length; offset += 4) {
    if (display.data[offset] > display.data[offset + 1] + 35 && display.data[offset] > display.data[offset + 2] + 35) markedPixels += 1;
  }
  assert.ok(markedPixels > 20, 'display JPEG should contain a red focus-peaking edge');

  const luminance = (await api('/api/processing', 'POST', { curveMode: 'luminance' })).processing;
  assert.equal(luminance.curveMode, 'luminance');
  assert.equal(luminance.toneCurve.mode, 'luminance');
  const before = (await api('/api/processing')).processing;
  const savedBefore = await fs.readFile(harness.settingsFile, 'utf8');
  for (const [route, body] of [
    ['/api/curve/sample', { target: 'black', x: 50, y: 20, width: 1, height: 1 }],
    ['/api/curve/sample', { target: 'purple', x: 10, y: 20 }],
    ['/api/curve/sample', { target: 'gray', x: -1, y: 20 }],
    ['/api/curve/sample', { target: 'gray', x: 30, y: 20, width: 'invalid' }],
    ['/api/processing', { curveMode: 'rgb', curveEnabled: true, curvePoints: { black: { r: 10, g: 10, b: 10 }, gray: { r: 10, g: 20, b: 20 } } }],
    ['/api/processing', { curveMode: 'invalid' }],
    ['/api/sample?source=unknown', undefined],
  ]) {
    await api(route, body === undefined ? 'GET' : 'POST', body, 400);
    assert.deepEqual((await api('/api/processing')).processing, before, `invalid ${route} must preserve active state`);
    assert.equal(await fs.readFile(harness.settingsFile, 'utf8'), savedBefore, 'invalid input must preserve saved state');
  }
  await api('/api/capture-mode', 'POST', { mode: 'wysiwyg' });
  await api('/api/capture-mode', 'POST', { mode: 'invalid' }, 400);
  await stop();
  await start();
  assert.deepEqual((await api('/api/processing')).processing, before, 'curve and toggles must survive a server restart');
  assert.equal((await api('/api/capture-mode')).captureMode, 'wysiwyg');
  assert.equal((await api('/api/status')).streaming, false);

  const reset = (await api('/api/curve/reset', 'POST', {})).processing;
  assert.equal(reset.curveEnabled, false);
  assert.deepEqual(reset.curvePoints, { black: null, gray: null, white: null });
  assert.equal(reset.toneCurve.hasEffect, false);
  assert.equal(reset.invert, true, 'resetting a curve should leave inversion unchanged');
  await stop();
  await start();
  assert.deepEqual((await api('/api/processing')).processing, reset, 'explicit reset must be persisted too');
  assert.equal((await api('/api/capture-mode')).captureMode, 'wysiwyg');
  assert.ok((await harness.calls()).every(call => ['stream'].includes(call.type)), 'only this test mock was invoked');
});


test('WYSIWYG capture renders full source dimensions with a shutter-time snapshot and retains originals on failure', {
  timeout: 300000,
  skip: process.platform !== 'darwin' && 'full-resolution ImageIO renderer requires macOS',
}, async t => {
  const harness = await makeHarness(t);
  const { api, start, streaming } = harness;
  await start();
  await streaming();
  const calibrated = await harness.calibrate();
  await api('/api/processing', 'POST', { focusPeaking: true, focusThreshold: 1, focusStrength: 2 });
  const shutterProcessing = (await api('/api/processing')).processing;
  assert.equal(shutterProcessing.curveEnabled, calibrated.curveEnabled);
  await api('/api/capture-mode', 'POST', { mode: 'wysiwyg' });
  await fs.writeFile(harness.controlFile, JSON.stringify({ delayMs: 450 }));
  const capture = api('/api/camera/capture', 'POST', {}, 200, 240000);
  await waitFor(async () => (await harness.calls()).some(call => call.type === 'capture-start'), 'capture command did not start');
  assert.equal((await api('/api/status')).lastError, null,
    'intentionally releasing live view for capture must not report a disconnect error');
  await api('/api/processing', 'POST', { invert: false, curveEnabled: false });
  const result = await capture;
  assert.equal(result.mode, 'wysiwyg');
  assert.deepEqual(result.processing, shutterProcessing, 'capture effects must be frozen at shutter request time');
  assert.equal(result.files.length, 1);
  assert.equal(result.processedFiles.length, 1);
  assert.match(result.processedFiles[0], /_processed\.jpg$/);
  assert.equal(path.dirname(result.files[0]), harness.downloads);
  assert.deepEqual(await fs.readFile(result.files[0]), await fs.readFile(harness.photoFile), 'downloaded source must remain unchanged');
  const source = jpeg.decode(await fs.readFile(result.files[0]), { useTArray: true });
  const processed = jpeg.decode(await fs.readFile(result.processedFiles[0]), { useTArray: true });
  assert.equal(source.width, 360);
  assert.equal(source.height, 240);
  assert.equal(processed.width, source.width, 'output must use source width, not 60px preview width');
  assert.equal(processed.height, source.height, 'output must use source height, not 40px preview height');
  assertRgbNear(pixelAt(processed, 60, 120), [0, 0, 0], 5);
  assertRgbNear(pixelAt(processed, 180, 120), [128, 128, 128], 5);
  assertRgbNear(pixelAt(processed, 300, 120), [255, 255, 255], 5);
  for (let offset = 0; offset < processed.data.length; offset += 4) {
    assert.ok(Math.max(processed.data[offset], processed.data[offset + 1], processed.data[offset + 2])
      - Math.min(processed.data[offset], processed.data[offset + 1], processed.data[offset + 2]) < 12,
    'focus peaking must never be embedded into an exported photo');
  }

  await fs.writeFile(harness.controlFile, '{}');
  await api('/api/capture-mode', 'POST', { mode: 'original' });
  await api('/api/processing', 'POST', { invert: true, curveEnabled: true });
  const original = await api('/api/camera/capture', 'POST', {}, 200, 30000);
  assert.equal(original.mode, 'original');
  assert.equal(original.processing.invert, true);
  assert.equal(original.processing.curveEnabled, true);
  assert.deepEqual(original.processedFiles, []);
  assert.equal(original.files.length, 1);
  assert.deepEqual(await fs.readFile(original.files[0]), await fs.readFile(harness.photoFile));

  await api('/api/capture-mode', 'POST', { mode: 'wysiwyg' });
  await fs.writeFile(harness.controlFile, JSON.stringify({ corrupt: true }));
  const failed = await api('/api/camera/capture', 'POST', {}, 502, 30000);
  assert.equal(failed.mode, 'wysiwyg');
  assert.equal(failed.originalFiles.length, 1);
  assert.equal((await fs.readFile(failed.originalFiles[0], 'utf8')), 'invalid JPEG test fixture');
  assert.equal((await api('/api/status')).captureBusy, false);
  const files = await fs.readdir(harness.downloads);
  assert.equal(files.filter(name => /_processed\.jpg$/.test(name)).length, 1,
    'failed processing must not leave an empty or partial companion');
  assert.ok((await harness.calls()).every(call => ['stream', 'capture-start', 'capture-finish'].includes(call.type)));
});
