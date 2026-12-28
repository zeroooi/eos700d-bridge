'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { WebSocketServer, WebSocket } = require('ws');
const jpeg = require('jpeg-js');
const { MjpegParser, sampleRegion } = require('./src/mjpeg');
const { normalizeProcessing, processFrame, calibrationImage } = require('./src/frame-processing');
const { loadSettings, saveSettings, normalizeCaptureMode } = require('./src/processing-store');
const { processCapturedFiles } = require('./src/capture-processing');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 8787);
const VENDOR_ROOT = path.join(ROOT, 'vendor', 'gphoto2');
const VENDOR_BIN = path.join(VENDOR_ROOT, 'bin', 'gphoto2');
function resolveGphoto2() {
  const candidates = [process.env.GPHOTO2_BIN, VENDOR_BIN, '/opt/homebrew/bin/gphoto2', '/usr/local/bin/gphoto2', 'gphoto2'].filter(Boolean);
  return candidates.find(candidate => candidate === 'gphoto2' || fs.existsSync(candidate)) || 'gphoto2';
}
const GPHOTO2 = resolveGphoto2();
const USING_VENDOR_GPHOTO2 = path.resolve(GPHOTO2) === path.resolve(VENDOR_BIN);
const AUTOSTART = process.env.CAMERA_AUTOSTART !== '0';
const RETRY_ON_FAILURE = process.env.CAMERA_RETRY !== '0';
const STREAM_RETRY_MS = Math.max(500, Number(process.env.CAMERA_RETRY_MS || 3000));
const MULTIPART_BOUNDARY = 'eos700d-frame';
const DOWNLOAD_DIR = path.resolve(process.env.EOS_DOWNLOAD_DIR || path.join(os.homedir(), 'Downloads'));
const SETTINGS_FILE = path.resolve(process.env.EOS_SETTINGS_FILE || path.join(ROOT, '.runtime', 'processing.json'));
let saved;
try { saved = loadSettings(SETTINGS_FILE); }
catch (error) {
  console.warn(`无法读取处理设置，使用默认值。原设置文件未修改。${error.message}`);
  saved = { processing: normalizeProcessing(), captureMode: 'original' };
}
const CAMERA_SETTING_KEYS = {
  shutter: '/main/capturesettings/shutterspeed',
  iso: '/main/imgsettings/iso',
  aperture: '/main/capturesettings/aperture',
  exposureCompensation: '/main/capturesettings/exposurecompensation',
};
const FOCUS_SETTING_KEYS = {
  focusMode: '/main/capturesettings/focusmode',
  autofocus: '/main/settings/autofocus',
  manualFocusDrive: '/main/actions/manualfocusdrive',
};

const state = {
  streaming: false,
  streamStarting: false,
  frameCount: 0,
  streamStartFrameCount: 0,
  lastFrameAt: null,
  width: null,
  height: null,
  lastError: null,
  backend: GPHOTO2,
  streamWanted: AUTOSTART,
  streamRetryTimer: null,
  processing: saved.processing,
  captureMode: saved.captureMode,
  captureBusy: false,
  process: null,
  latestJpeg: null,
  latestRawJpeg: null,
  latestDecoded: null,
  latestRawDecoded: null,
  clients: new Set(),
};
let cameraQueue = Promise.resolve();

function publicStatus() {
  return {
    streaming: state.streaming,
    streamStarting: state.streamStarting,
    streamRetryScheduled: Boolean(state.streamRetryTimer),
    streamWanted: state.streamWanted,
    framesThisStream: Math.max(0, state.frameCount - state.streamStartFrameCount),
    frameCount: state.frameCount,
    lastFrameAt: state.lastFrameAt,
    width: state.width,
    height: state.height,
    lastError: state.lastError,
    backend: state.backend,
    processing: { ...state.processing },
    captureMode: state.captureMode,
    captureBusy: state.captureBusy,
  };
}

function cameraEnvironment() {
  const environment = { ...process.env };
  if (USING_VENDOR_GPHOTO2) {
    const vendorLib = path.join(VENDOR_ROOT, 'lib');
    const vendorDeps = path.join(vendorLib, 'deps');
    environment.CAMLIBS = environment.CAMLIBS || path.join(vendorLib, 'libgphoto2', '2.5.34.1');
    environment.IOLIBS = environment.IOLIBS || path.join(vendorLib, 'libgphoto2_port', '0.12.2');
    environment.DYLD_LIBRARY_PATH = [vendorLib, vendorDeps, environment.DYLD_LIBRARY_PATH,
      ...(fs.existsSync(vendorDeps) ? [] : ['/opt/homebrew/lib'])].filter(Boolean).join(':');
  }
  return environment;
}

function broadcastJson(value) {
  const message = JSON.stringify(value);
  for (const client of state.clients) {
    if (client.readyState === WebSocket.OPEN) client.send(message);
  }
}

function scheduleStreamRetry() {
  if (!RETRY_ON_FAILURE || !state.streamWanted || state.process || state.streamStarting || state.streamRetryTimer) return;
  state.streamRetryTimer = setTimeout(() => {
    state.streamRetryTimer = null;
    if (state.streamWanted) startStream();
  }, STREAM_RETRY_MS);
  state.streamRetryTimer.unref();
  broadcastJson({ type: 'status', status: publicStatus() });
}

function renderFrame(rawJpeg, rawDecoded) {
  const processed = processFrame(rawDecoded, state.processing);
  const displayJpeg = processed.changed
    ? jpeg.encode({ data: processed.displayImage.data, width: processed.displayImage.width, height: processed.displayImage.height }, 88).data
    : rawJpeg;
  return { jpeg: Buffer.from(displayJpeg), sampleImage: processed.sampleImage };
}

function updateProcessing(patch) {
  const processing = normalizeProcessing({ ...state.processing, ...patch });
  // Persist first so an I/O failure cannot appear as a successfully saved curve.
  saveSettings(SETTINGS_FILE, processing, state.captureMode);
  state.processing = processing;
  if (state.latestRawDecoded && state.latestRawJpeg) {
    const rendered = renderFrame(state.latestRawJpeg, state.latestRawDecoded);
    state.latestDecoded = rendered.sampleImage;
    state.latestJpeg = rendered.jpeg;
    broadcastFrame(rendered.jpeg);
  }
  broadcastJson({ type: 'status', status: publicStatus() });
  return processing;
}

function imageForSample(source = 'processed') {
  if (source === 'raw') return state.latestRawDecoded;
  if (source === 'precurve') return state.latestRawDecoded && calibrationImage(state.latestRawDecoded, state.processing);
  if (source === 'processed') return state.latestDecoded;
  throw new Error('source must be raw, precurve or processed');
}

function broadcastFrame(frame) {
  for (const response of streamClients) {
    if (response.destroyed) {
      streamClients.delete(response);
      continue;
    }
    response.write(`--${MULTIPART_BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame.length}\r\nCache-Control: no-store\r\n\r\n`);
    response.write(frame);
    response.write('\r\n');
  }

  for (const client of state.clients) {
    if (client.readyState === WebSocket.OPEN && client.wantFrames) client.send(frame, { binary: true });
  }
}

function sendFrameToConsumers(frame) {
  state.frameCount += 1;
  state.lastFrameAt = Date.now();
  broadcastFrame(frame);
}

function onFrame(frame) {
  state.latestRawJpeg = frame;
  try {
    const decoded = jpeg.decode(frame, { useTArray: true, formatAsRGBA: true });
    state.latestRawDecoded = decoded;
    const rendered = renderFrame(frame, decoded);
    state.latestJpeg = rendered.jpeg;
    state.latestDecoded = rendered.sampleImage;
    state.width = rendered.sampleImage.width;
    state.height = rendered.sampleImage.height;
    sendFrameToConsumers(rendered.jpeg);
  } catch (error) {
    state.lastError = `JPEG 处理失败: ${error.message}`;
  }
}

const streamClients = new Set();
const parser = new MjpegParser(onFrame);

function startStream() {
  if (state.process || state.streamStarting) return Promise.resolve({ ok: true, alreadyRunning: true });
  if (!state.streamWanted) return Promise.resolve({ ok: false, stopped: true });
  if (state.streamRetryTimer) {
    clearTimeout(state.streamRetryTimer);
    state.streamRetryTimer = null;
  }
  state.streamStarting = true;
  state.streamStartFrameCount = state.frameCount;
  state.lastError = null;
  parser.reset();

  return new Promise((resolve) => {
    let settled = false;
    const finishStart = (result) => {
      if (settled) return;
      settled = true;
      state.streamStarting = false;
      resolve(result);
    };

    let child;
    try {
      child = spawn(GPHOTO2, ['--stdout', '--capture-movie'], { stdio: ['ignore', 'pipe', 'pipe'], env: cameraEnvironment() });
    } catch (error) {
      state.lastError = error.message;
      finishStart({ ok: false, error: state.lastError });
      scheduleStreamRetry();
      return;
    }
    state.process = child;
    let stderr = '';
    child.stdout.on('data', chunk => parser.push(chunk));
    child.stderr.on('data', chunk => {
      stderr = (stderr + chunk.toString()).slice(-8000);
      if (!settled && /error|failed|could not|no camera/i.test(stderr)) state.lastError = stderr.trim();
    });
    child.once('spawn', () => {
      state.streaming = true;
      broadcastJson({ type: 'status', status: publicStatus() });
      finishStart({ ok: true });
    });
    child.once('error', error => {
      state.lastError = error.code === 'ENOENT' ? `找不到 gphoto2。请先运行 brew install gphoto2。` : error.message;
      if (state.process === child) state.process = null;
      state.streaming = false;
      broadcastJson({ type: 'status', status: publicStatus() });
      finishStart({ ok: false, error: state.lastError });
      scheduleStreamRetry();
    });
    child.once('exit', (code, signal) => {
      const intentionalStop = state.process !== child;
      if (state.process === child) state.process = null;
      state.streaming = false;
      const detail = stderr.trim();
      if (!intentionalStop && !state.lastError && (code !== 0 || state.frameCount === 0)) {
        state.lastError = detail || `gphoto2 实时取景已退出 (code=${code}, signal=${signal || 'none'})`;
      }
      broadcastJson({ type: 'status', status: publicStatus() });
      finishStart({ ok: code === 0, error: state.lastError });
      scheduleStreamRetry();
    });
  });
}

function stopStream() {
  if (state.streamRetryTimer) {
    clearTimeout(state.streamRetryTimer);
    state.streamRetryTimer = null;
  }
  const child = state.process;
  if (!child) {
    state.streaming = false;
    state.streamStarting = false;
    return Promise.resolve();
  }
  state.process = null;
  state.streaming = false;
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      resolve();
    }, 1800);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try { child.kill('SIGTERM'); } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

function runGphoto(args, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(GPHOTO2, args, { stdio: ['ignore', 'pipe', 'pipe'], env: cameraEnvironment() });
    } catch (error) {
      reject(error);
      return;
    }
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 1000).unref();
    }, timeoutMs);
    child.stdout.on('data', data => { stdout = (stdout + data.toString()).slice(-200_000); });
    child.stderr.on('data', data => { stderr = (stderr + data.toString()).slice(-200_000); });
    child.once('error', error => {
      clearTimeout(timer);
      reject(error.code === 'ENOENT' ? new Error('找不到 gphoto2。请先运行 brew install gphoto2。') : error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error((stderr.trim() || `gphoto2 exited with code ${code}, signal ${signal || 'none'}`).slice(-6000)));
    });
  });
}

function withCameraExclusive(task) {
  const operation = cameraQueue.then(async () => {
    const shouldResume = state.streamWanted;
    // Hold auto-retries while a camera control/capture command owns USB/PTP.
    state.streamWanted = false;
    await stopStream();
    try {
      return await task();
    } finally {
      if (shouldResume) {
        state.streamWanted = true;
        await new Promise(resolve => setTimeout(resolve, 350));
        await startStream();
      }
    }
  });
  cameraQueue = operation.catch(() => {});
  return operation;
}

function sendJson(response, status, body) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  response.end(JSON.stringify(body));
}

async function readJson(request) {
  let body = '';
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 50_000) throw new Error('request body too large');
  }
  try { return body ? JSON.parse(body) : {}; } catch { throw new Error('invalid JSON body'); }
}

function validateConfigKey(key) {
  return typeof key === 'string' && key.length <= 180 && /^\/[a-zA-Z0-9_/-]+$/.test(key);
}

function parseConfigOutput(text) {
  const result = {};
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*(\d+)\s+(.+)$/);
    if (match) result[match[1]] = match[2];
  }
  return result;
}

function parseConfigDetails(text) {
  const config = { choices: [] };
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    const choice = trimmed.match(/^Choice:\s*(\d+)\s*(.*)$/i);
    if (choice) {
      config.choices.push({ index: Number(choice[1]), value: choice[2] });
      continue;
    }
    const field = trimmed.match(/^(Label|Readonly|Type|Current):\s*(.*)$/i);
    if (field) config[field[1].toLowerCase()] = field[2];
  }
  if (config.readonly !== undefined) config.readonly = config.readonly === '1';
  return config;
}

function captureFilenamePattern(captureId = Date.now()) {
  fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
  // Keep the camera-provided suffix through %C while making rapid captures unique.
  return path.join(DOWNLOAD_DIR, `EOS700D_${captureId}_%n.%C`);
}

function parseSavedFiles(output) {
  const files = [];
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/Saving file as (.+)$/);
    if (!match) continue;
    const file = path.resolve(match[1].trim());
    if (file.startsWith(`${DOWNLOAD_DIR}${path.sep}`) && !files.includes(file)) files.push(file);
  }
  return files;
}

async function readCameraSettings() {
  const settings = {};
  for (const [name, key] of Object.entries(CAMERA_SETTING_KEYS)) {
    try {
      const result = await runGphoto(['--get-config', key]);
      settings[name] = { key, ...parseConfigDetails(result.stdout), raw: result.stdout };
    } catch (error) {
      settings[name] = { key, error: error.message };
    }
  }
  return settings;
}

async function readFocusSettings() {
  const settings = {};
  for (const [name, key] of Object.entries(FOCUS_SETTING_KEYS)) {
    try {
      const result = await runGphoto(['--get-config', key]);
      settings[name] = { key, ...parseConfigDetails(result.stdout), raw: result.stdout };
    } catch (error) {
      settings[name] = { key, error: error.message };
    }
  }
  return settings;
}

function normalizeFocusValue(name, value) {
  if (name === 'autofocus') {
    if (typeof value === 'boolean') return value ? 'On' : 'Off';
    const text = String(value).trim().toLowerCase();
    if (['1', 'on', 'true', 'yes'].includes(text)) return 'On';
    if (['0', 'off', 'false', 'no'].includes(text)) return 'Off';
  }
  return String(value).trim();
}

function normalizeCameraSettingValue(name, value) {
  let text = String(value).trim();
  if (name === 'aperture') {
    if (/^auto$/i.test(text)) return 'implicit auto';
    text = text.replace(/^f\s*\/\s*/i, '');
  }
  return text;
}

function parseSampleQuery(url) {
  const value = name => {
    if (!url.searchParams.has(name)) return undefined;
    const number = Number(url.searchParams.get(name));
    if (!Number.isFinite(number)) throw new Error(`${name} must be a number`);
    return number;
  };
  return { x: value('x'), y: value('y'), width: value('width'), height: value('height') };
}

async function route(request, response) {
  const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
  if (request.method === 'OPTIONS') {
    response.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
    response.end();
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/capabilities') {
    return sendJson(response, 200, {
      capabilities: {
        stream: { start: true, stop: true },
        processing: {
          focusPeaking: true, invert: true, curveEnabled: true, curveSampling: true,
          curveModes: ['rgb', 'luminance'], persistent: true,
        },
        capture: { modes: ['original', 'wysiwyg'], sourceFileProcessing: true, processedFormat: 'jpeg' },
      },
    });
  }
  if (request.method === 'GET' && url.pathname === '/api/status') return sendJson(response, 200, publicStatus());
  if (request.method === 'GET' && url.pathname === '/api/processing') return sendJson(response, 200, { processing: { ...state.processing } });
  if (request.method === 'POST' && url.pathname === '/api/processing') {
    try {
      const body = await readJson(request);
      const patch = body.processing && typeof body.processing === 'object' ? body.processing : body;
      const processing = updateProcessing(patch);
      return sendJson(response, 200, { ok: true, processing });
    } catch (error) { return sendJson(response, 400, { error: error.message }); }
  }
  if (request.method === 'POST' && url.pathname === '/api/curve/reset') {
    try {
      const processing = updateProcessing({ curveEnabled: false, curvePoints: { black: null, gray: null, white: null } });
      return sendJson(response, 200, { ok: true, processing });
    } catch (error) { return sendJson(response, 400, { error: error.message }); }
  }
  if (request.method === 'POST' && url.pathname === '/api/curve/sample') {
    try {
      const body = await readJson(request);
      if (!['black', 'gray', 'white'].includes(body.target)) return sendJson(response, 400, { error: 'target must be black, gray or white' });
      if (!state.streaming || state.frameCount <= state.streamStartFrameCount || !state.latestRawDecoded || !state.lastFrameAt || Date.now() - state.lastFrameAt > 3000) {
        return sendJson(response, 503, { error: '请等待相机实时画面恢复后再取样，已保存的曲线仍保留' });
      }
      if (!Number.isFinite(body.x) || !Number.isFinite(body.y)) return sendJson(response, 400, { error: 'x and y must be finite pixel coordinates' });
      const width = Math.max(1, Math.min(101, Math.round(Number(body.width ?? 5))));
      const height = Math.max(1, Math.min(101, Math.round(Number(body.height ?? 5))));
      if (!Number.isFinite(width) || !Number.isFinite(height)) return sendJson(response, 400, { error: 'width and height must be finite numbers' });
      const image = imageForSample('precurve');
      if (body.x < 0 || body.y < 0 || body.x >= image.width || body.y >= image.height) return sendJson(response, 400, { error: '取样点必须位于画面内' });
      const centerX = Math.max(0, Math.min(image.width - 1, Math.round(body.x)));
      const centerY = Math.max(0, Math.min(image.height - 1, Math.round(body.y)));
      const sample = sampleRegion(image, {
        x: Math.max(0, centerX - Math.floor(width / 2)),
        y: Math.max(0, centerY - Math.floor(height / 2)),
        width,
        height,
      });
      const curvePoints = { ...state.processing.curvePoints, [body.target]: sample.rgb };
      const processing = updateProcessing({ curvePoints, curveEnabled: true });
      return sendJson(response, 200, { ok: true, sample, processing });
    } catch (error) { return sendJson(response, 400, { error: `曲线取样未更新，请确认各通道黑场 < 灰场 < 白场。${error.message}` }); }
  }
  if (request.method === 'GET' && url.pathname === '/api/capture-mode') return sendJson(response, 200, { captureMode: state.captureMode });
  if (request.method === 'POST' && url.pathname === '/api/capture-mode') {
    try {
      const body = await readJson(request);
      const captureMode = normalizeCaptureMode(body.mode);
      saveSettings(SETTINGS_FILE, state.processing, captureMode);
      state.captureMode = captureMode;
      broadcastJson({ type: 'status', status: publicStatus() });
      return sendJson(response, 200, { ok: true, captureMode });
    } catch (error) { return sendJson(response, 400, { error: error.message }); }
  }
  if (request.method === 'GET' && url.pathname === '/api/sample') {
    try {
      const image = imageForSample(url.searchParams.get('source') || 'processed');
      if (!image) return sendJson(response, 503, { error: 'no live-view frame available yet' });
      return sendJson(response, 200, sampleRegion(image, parseSampleQuery(url)));
    } catch (error) { return sendJson(response, 400, { error: error.message }); }
  }

  if (request.method === 'GET' && url.pathname === '/snapshot.jpg') {
    if (!state.latestJpeg) return sendJson(response, 503, { error: 'no live-view frame available yet' });
    response.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
    response.end(state.latestJpeg);
    return;
  }
  if (request.method === 'GET' && url.pathname === '/stream.mjpg') {
    response.writeHead(200, {
      'Content-Type': `multipart/x-mixed-replace; boundary=${MULTIPART_BOUNDARY}`,
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      Pragma: 'no-cache',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': '*',
    });
    streamClients.add(response);
    if (state.latestJpeg) {
      const frame = state.latestJpeg;
      response.write(`--${MULTIPART_BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame.length}\r\n\r\n`);
      response.write(frame);
      response.write('\r\n');
    }
    request.on('close', () => streamClients.delete(response));
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/stream/start') {
    state.streamWanted = true;
    const result = await startStream();
    return sendJson(response, result.ok ? 200 : 503, { ...result, status: publicStatus() });
  }
  if (request.method === 'POST' && url.pathname === '/api/stream/stop') {
    state.streamWanted = false;
    await stopStream();
    state.lastError = null;
    return sendJson(response, 200, { ok: true, status: publicStatus() });
  }

  if (request.method === 'GET' && url.pathname === '/api/camera/summary') {
    try {
      const result = await withCameraExclusive(() => runGphoto(['--summary']));
      return sendJson(response, 200, { summary: result.stdout || result.stderr });
    } catch (error) { return sendJson(response, 502, { error: error.message }); }
  }
  if (request.method === 'GET' && url.pathname === '/api/camera/config/keys') {
    try {
      const result = await withCameraExclusive(() => runGphoto(['--list-config']));
      const keys = result.stdout.split(/\r?\n/).map(line => line.trim()).filter(validateConfigKey);
      return sendJson(response, 200, { keys });
    } catch (error) { return sendJson(response, 502, { error: error.message }); }
  }
  if (request.method === 'GET' && url.pathname === '/api/camera/config') {
    const key = url.searchParams.get('key');
    if (!validateConfigKey(key)) return sendJson(response, 400, { error: 'provide a valid gphoto2 config key, for example /main/capturesettings/iso' });
    try {
      const result = await withCameraExclusive(() => runGphoto(['--get-config', key]));
      return sendJson(response, 200, { key, raw: result.stdout || result.stderr, parsed: parseConfigOutput(result.stdout) });
    } catch (error) { return sendJson(response, 502, { error: error.message }); }
  }
  if (request.method === 'GET' && url.pathname === '/api/camera/settings') {
    try {
      const settings = await withCameraExclusive(readCameraSettings);
      return sendJson(response, 200, { settings });
    } catch (error) { return sendJson(response, 502, { error: error.message }); }
  }
  if (request.method === 'POST' && url.pathname === '/api/camera/settings') {
    try {
      const body = await readJson(request);
      const source = body.settings && typeof body.settings === 'object' ? body.settings : body;
      const values = Object.entries(CAMERA_SETTING_KEYS)
        .filter(([name]) => source[name] !== undefined && source[name] !== null && String(source[name]).trim() !== '')
        .map(([name, key]) => ({ name, key, value: normalizeCameraSettingValue(name, source[name]) }));
      if (!values.length) return sendJson(response, 400, { error: 'provide at least one of shutter, iso, aperture, exposureCompensation' });
      for (const item of values) {
        if (item.value.length > 180 || /[\r\n]/.test(item.value)) return sendJson(response, 400, { error: `invalid value for ${item.name}` });
      }
      const output = await withCameraExclusive(async () => {
        const results = [];
        for (const item of values) {
          const result = await runGphoto(['--set-config', `${item.key}=${item.value}`]);
          results.push({ name: item.name, key: item.key, value: item.value, output: result.stdout || result.stderr });
        }
        return { applied: results, settings: await readCameraSettings() };
      });
      return sendJson(response, 200, { ok: true, ...output });
    } catch (error) { return sendJson(response, 502, { error: error.message }); }
  }
  if (request.method === 'GET' && url.pathname === '/api/camera/focus') {
    try {
      const focus = await withCameraExclusive(readFocusSettings);
      return sendJson(response, 200, { focus });
    } catch (error) { return sendJson(response, 502, { error: error.message }); }
  }
  if (request.method === 'POST' && url.pathname === '/api/camera/focus') {
    try {
      const body = await readJson(request);
      const source = body.focus && typeof body.focus === 'object' ? body.focus : body;
      const values = [];
      if (source.focusMode !== undefined && source.focusMode !== null && String(source.focusMode).trim()) {
        values.push({ name: 'focusMode', key: FOCUS_SETTING_KEYS.focusMode, value: String(source.focusMode).trim() });
      }
      if (source.autofocus !== undefined && source.autofocus !== null && String(source.autofocus).trim()) {
        values.push({ name: 'autofocus', key: FOCUS_SETTING_KEYS.autofocus, value: normalizeFocusValue('autofocus', source.autofocus) });
      }
      if (source.manualFocusDrive !== undefined && source.manualFocusDrive !== null && String(source.manualFocusDrive).trim()) {
        values.push({ name: 'manualFocusDrive', key: FOCUS_SETTING_KEYS.manualFocusDrive, value: String(source.manualFocusDrive).trim() });
      }
      if (source.autofocusDrive) values.push({ name: 'autofocusDrive', key: '/main/actions/autofocusdrive', value: '1' });
      if (!values.length) return sendJson(response, 400, { error: 'provide focusMode, autofocus, manualFocusDrive or autofocusDrive' });
      for (const item of values) {
        if (item.value.length > 180 || /[\r\n]/.test(item.value)) return sendJson(response, 400, { error: `invalid value for ${item.name}` });
      }
      const output = await withCameraExclusive(async () => {
        const applied = [];
        for (const item of values) {
          const result = await runGphoto(['--set-config', `${item.key}=${item.value}`]);
          applied.push({ ...item, output: result.stdout || result.stderr });
        }
        return { applied, focus: await readFocusSettings() };
      });
      return sendJson(response, 200, { ok: true, ...output });
    } catch (error) { return sendJson(response, 502, { error: error.message }); }
  }
  if (request.method === 'POST' && url.pathname === '/api/camera/config') {
    try {
      const body = await readJson(request);
      if (!validateConfigKey(body.key)) return sendJson(response, 400, { error: 'invalid config key' });
      if (typeof body.value !== 'string' && typeof body.value !== 'number') return sendJson(response, 400, { error: 'value must be a string or number' });
      const value = String(body.value);
      if (value.length > 180 || /[\r\n]/.test(value)) return sendJson(response, 400, { error: 'invalid config value' });
      const result = await withCameraExclusive(() => runGphoto(['--set-config', `${body.key}=${value}`]));
      return sendJson(response, 200, { ok: true, key: body.key, value, output: result.stdout || result.stderr });
    } catch (error) { return sendJson(response, 502, { error: error.message }); }
  }
  if (request.method === 'POST' && url.pathname === '/api/camera/capture') {
    if (state.captureBusy) return sendJson(response, 409, { error: '拍摄或照片处理正在进行中，请等待完成' });
    let mode;
    try {
      const body = await readJson(request);
      mode = normalizeCaptureMode(body.mode ?? state.captureMode);
    } catch (error) { return sendJson(response, 400, { error: error.message }); }
    if (state.captureBusy) return sendJson(response, 409, { error: '拍摄或照片处理正在进行中，请等待完成' });
    // Snapshot the settings at shutter request time. Later preview edits cannot
    // alter a photograph already in flight.
    const processing = JSON.parse(JSON.stringify(state.processing));
    const previewReference = mode === 'wysiwyg' && state.latestRawJpeg
      ? Buffer.from(state.latestRawJpeg) : null;
    state.captureBusy = true;
    broadcastJson({ type: 'status', status: publicStatus() });
    let result;
    try {
      result = await withCameraExclusive(async () => {
        const captureId = Date.now();
        const pattern = captureFilenamePattern(captureId);
        const captured = await runGphoto([
          '--capture-image-and-download',
          '--no-keep',
          '--force-overwrite',
          '--filename', pattern,
        ], 90000);
        const output = `${captured.stdout}\n${captured.stderr}`.trim();
        let files = parseSavedFiles(output);
        // Localized gphoto2 can translate the download message. The unique
        // capture prefix still identifies all downloaded originals.
        if (!files.length) {
          files = fs.readdirSync(DOWNLOAD_DIR)
            .filter(name => name.startsWith(`EOS700D_${captureId}_`))
            .map(name => path.join(DOWNLOAD_DIR, name));
        }
        return { pattern, files, output };
      });
      let processedFiles = [];
      let warnings = [];
      if (mode === 'wysiwyg') {
        if (!result.files.length) throw new Error('相机命令已结束，但没有找到下载的原始文件，无法生成处理图');
        const processed = await processCapturedFiles(result.files, processing, previewReference);
        processedFiles = processed.files;
        warnings = processed.warnings || [];
      }
      return sendJson(response, 200, {
        ok: true,
        mode,
        directory: DOWNLOAD_DIR,
        files: result.files,
        processedFiles,
        warnings,
        processing,
        message: mode === 'wysiwyg'
          ? '拍摄完成，原始文件已保留，并另存全分辨率处理 JPEG。峰值对焦未写入照片。'
          : '拍摄完成，按相机格式下载原始文件。',
        output: result.output,
      });
    } catch (error) {
      return sendJson(response, 502, {
        error: error.message,
        mode,
        originalFiles: result?.files || [],
        directory: DOWNLOAD_DIR,
        message: result?.files?.length ? '照片已下载并保留，处理图生成失败。' : '拍摄或下载未完成，请检查相机状态。',
      });
    } finally {
      state.captureBusy = false;
      broadcastJson({ type: 'status', status: publicStatus() });
    }
  }

  if (request.method === 'POST' && url.pathname === '/api/camera/trigger') {
    try {
      const result = await withCameraExclusive(() => runGphoto(['--trigger-capture'], 60000));
      return sendJson(response, 200, { ok: true, output: result.stdout || result.stderr });
    } catch (error) { return sendJson(response, 502, { error: error.message }); }
  }

  if (request.method === 'GET' || request.method === 'HEAD') {
    const relative = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
    const file = path.resolve(PUBLIC_DIR, relative);
    if (!file.startsWith(`${PUBLIC_DIR}${path.sep}`) && file !== path.join(PUBLIC_DIR, 'index.html')) return sendJson(response, 403, { error: 'forbidden' });
    fs.readFile(file, (error, content) => {
      if (error) return sendJson(response, 404, { error: 'not found' });
      const ext = path.extname(file);
      const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };
      response.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      if (request.method === 'HEAD') response.end(); else response.end(content);
    });
    return;
  }
  return sendJson(response, 404, { error: 'not found' });
}

const server = http.createServer((request, response) => {
  route(request, response).catch(error => {
    if (!response.headersSent) sendJson(response, 500, { error: error.message });
    else response.destroy(error);
  });
});
const websocketServer = new WebSocketServer({ noServer: true, maxPayload: 100_000 });
server.on('upgrade', (request, socket, head) => {
  const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
  if (url.pathname !== '/ws') return socket.destroy();
  websocketServer.handleUpgrade(request, socket, head, client => websocketServer.emit('connection', client, request));
});
websocketServer.on('connection', client => {
  client.wantFrames = false;
  state.clients.add(client);
  client.send(JSON.stringify({ type: 'status', status: publicStatus() }));
  client.on('message', message => {
    let body;
    try { body = JSON.parse(message.toString()); } catch { return client.send(JSON.stringify({ type: 'error', error: 'invalid JSON' })); }
    if (body.type === 'subscribe') {
      client.wantFrames = Boolean(body.frames);
      client.send(JSON.stringify({ type: 'subscribed', frames: client.wantFrames }));
    } else if (body.type === 'sample') {
      try {
        const image = imageForSample(body.source);
        if (!image) throw new Error('no live-view frame available yet');
        client.send(JSON.stringify({ type: 'sample', ...sampleRegion(image, body) }));
      }
      catch (error) { client.send(JSON.stringify({ type: 'sample', error: error.message })); }
    } else if (body.type === 'status') {
      client.send(JSON.stringify({ type: 'status', status: publicStatus() }));
    } else if (body.type === 'processing') {
      try {
        const processing = updateProcessing(body);
        client.send(JSON.stringify({ type: 'processing', processing }));
      } catch (error) { client.send(JSON.stringify({ type: 'error', error: error.message })); }
    }
  });
  client.on('close', () => state.clients.delete(client));
  client.on('error', () => state.clients.delete(client));
});

server.listen(PORT, HOST, () => {
  console.log(`EOS 700D bridge listening at http://${HOST}:${PORT}`);
  if (AUTOSTART) startStream();
});

async function shutdown() {
  state.streamWanted = false;
  await stopStream();
  for (const client of state.clients) client.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
