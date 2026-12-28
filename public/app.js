const preview = document.querySelector('#preview');
const previewWrap = document.querySelector('.preview-wrap');
const sampleRectangle = document.querySelector('#sample-rectangle');
const status = document.querySelector('#status');
const errorBox = document.querySelector('#error');
const focusPeaking = document.querySelector('#focus-peaking');
const invert = document.querySelector('#invert');
const curveEnabled = document.querySelector('#curve-enabled');
const curveLuminance = document.querySelector('#curve-luminance');
const curveStatus = document.querySelector('#curve-status');
const curvePickHint = document.querySelector('#curve-pick-hint');
const curvePickers = [...document.querySelectorAll('[data-curve-target]')];
const curveNames = { black: '黑场', gray: '灰场', white: '白场' };
const focusThreshold = document.querySelector('#focus-threshold');
const focusStrength = document.querySelector('#focus-strength');
const regionStatus = document.querySelector('#region-status');
const sampleChip = document.querySelector('#sample-chip');
const sampleHex = document.querySelector('#sample-hex');
const sampleRgb = document.querySelector('#sample-rgb');
const sampleHsv = document.querySelector('#sample-hsv');
const connectionOverlay = document.querySelector('#connection-overlay');

let reconnectTimer = null;
let latestStatus = null;
let selectedRegion = null;
let draftRegion = null;
let selectionMode = false;
let dragStart = null;
let sampleRequestPending = false;
let processingQueue = Promise.resolve();
let processingWriteCount = 0;
let processingWriteId = 0;
let lastQueuedProcessing = null;
let lastProcessingError = null;
let latestProcessingState = null;
let curvePickingTarget = null;
let curveRequestPending = false;
let captureMode = 'original';
let captureModeQueue = Promise.resolve();
let captureModeWriteCount = 0;
let captureModeWriteId = 0;
let captureModeError = null;
let captureInFlight = false;
let cameraSettingsSnapshot = {};
let focusSettingsSnapshot = {};
let settingsChangeTimer = null;
let focusChangeTimer = null;
let settingsWriteInFlight = false;
let focusWriteInFlight = false;
const dirtySettings = new Set();
const dirtyFocusSettings = new Set();
let settingsControlsLoaded = false;
let focusControlsLoaded = false;
let controlsLoadPending = false;
let lastControlsLoadAt = 0;

function reloadPreview() {
  preview.src = `/stream.mjpg?ts=${Date.now()}`;
}

preview.onerror = () => {
  if (!latestStatus || latestStatus.streamWanted) showReconnectMessage(true);
  else errorBox.textContent = '';
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(reloadPreview, 1200);
};
preview.onload = () => {
  errorBox.textContent = '';
  renderSampleRectangle();
};
reloadPreview();

function showReconnectMessage(visible) {
  if (!connectionOverlay) return;
  connectionOverlay.hidden = !visible;
  connectionOverlay.setAttribute('aria-hidden', String(!visible));
  if (visible) errorBox.textContent = '';
}

function setStatus(value) {
  latestStatus = value;
  const active = value.streaming && Number(value.framesThisStream ?? value.frameCount) > 0;
  const waiting = value.streaming && !active;
  const reconnecting = Boolean(value.streamWanted && (value.streamRetryScheduled || (!value.streaming && value.lastError)));
  status.textContent = active ? '实时取景中' : reconnecting ? '正在重连' : waiting ? '等待相机画面' : value.streamStarting ? '启动中' : '已停止';
  status.style.color = active ? '#c9c9c9' : reconnecting || waiting ? '#b8b8b8' : '#858585';
  status.style.background = 'transparent';
  const indicator = document.querySelector('.state-indicator');
  if (indicator) {
    indicator.style.background = active ? '#d5d5d5' : reconnecting || waiting ? '#a5a5a5' : '#555555';
    indicator.style.boxShadow = active ? '0 0 8px #ffffff30' : 'none';
  }
  document.querySelector('#resolution').textContent = value.width ? `${value.width} × ${value.height} · ${value.frameCount} 帧` : waiting ? '等待相机帧' : '等待画面';
  showReconnectMessage(reconnecting);
  if (!reconnecting) errorBox.textContent = value.lastError || '';
  if (value.processing) setProcessingState(value.processing);
  if (value.captureMode && !captureModeWriteCount) setCaptureMode(value.captureMode);
  updateCurvePickControls();
  if (selectedRegion && !active) regionStatus.textContent = reconnecting ? '相机重连中，取色将自动恢复' : '实时画面已暂停';
  else if (selectedRegion && active) updateRegionStatus();
  if (active && (!settingsControlsLoaded || !focusControlsLoaded)) loadCameraControls();
}

function processingPayload() {
  return {
    invert: invert.checked,
    curveEnabled: curveEnabled.checked,
    curveMode: curveLuminance.checked ? 'luminance' : 'rgb',
    focusPeaking: focusPeaking.checked,
    focusThreshold: Number(focusThreshold.value),
    focusStrength: Number(focusStrength.value),
  };
}

function processingKey(value) {
  return JSON.stringify({
    invert: Boolean(value.invert),
    curveEnabled: Boolean(value.curveEnabled),
    curveMode: value.curveMode === 'luminance' ? 'luminance' : 'rgb',
    focusPeaking: Boolean(value.focusPeaking),
    focusThreshold: Number(value.focusThreshold),
    focusStrength: Number(value.focusStrength),
  });
}

function processingSummary(value) {
  const modes = [];
  if (value.invert) modes.push('反相');
  if (value.curveEnabled && value.toneCurve?.hasEffect) {
    modes.push(value.curveMode === 'luminance' ? 'RGB 同步曲线' : '校正曲线');
  }
  else if (value.curveEnabled) modes.push(value.curveMode === 'luminance' ? 'RGB 同步曲线待取样' : '曲线待取样');
  if (value.focusPeaking) modes.push('峰值对焦');
  return modes.length ? `实时生效 · ${modes.join(' + ')}` : '预览保持原始画面';
}

function setProcessingState(value, force = false) {
  if (!value || (processingWriteCount && !force)) return;
  latestProcessingState = value;
  const controls = [focusPeaking, invert, curveEnabled, curveLuminance, focusThreshold, focusStrength];
  const focused = new Set(controls.filter(control => document.activeElement === control));
  if (!focused.has(focusPeaking)) focusPeaking.checked = Boolean(value.focusPeaking);
  if (!focused.has(invert)) invert.checked = Boolean(value.invert);
  if (!focused.has(curveEnabled)) curveEnabled.checked = Boolean(value.curveEnabled);
  if (!focused.has(curveLuminance)) curveLuminance.checked = value.curveMode === 'luminance';
  curveEnabled.disabled = false;
  renderCurveState(value);
  if (!focused.has(focusThreshold) && value.focusThreshold !== undefined) focusThreshold.value = value.focusThreshold;
  if (!focused.has(focusStrength) && value.focusStrength !== undefined) focusStrength.value = value.focusStrength;
  document.querySelector('#processing-result').textContent = processingSummary(value);
  if (!focused.size) lastQueuedProcessing = processingKey(value);
}

function isLivePreview() {
  return Boolean(latestStatus?.streaming && Number(latestStatus.framesThisStream ?? 0) > 0);
}

function updateCurvePickControls() {
  const active = isLivePreview();
  for (const button of curvePickers) {
    button.disabled = !active || curveRequestPending || captureInFlight;
    button.setAttribute('aria-pressed', String(button.dataset.curveTarget === curvePickingTarget));
  }
  document.querySelector('#reset-curve').disabled = curveRequestPending || captureInFlight
    || !Object.values(latestProcessingState?.curvePoints || {}).some(Boolean);
  previewWrap.classList.toggle('selecting-curve', Boolean(curvePickingTarget));
  curvePickHint.hidden = !curvePickingTarget || !active;
  if (curvePickingTarget) curvePickHint.textContent = `点击画面中的${curveNames[curvePickingTarget]}参考区域 · 5 × 5 像素取样 · Esc 取消`;
}

function renderCurveChart(curve) {
  const canvas = document.querySelector('#curve-chart');
  const context = canvas.getContext('2d');
  if (!context) return;
  const { width, height } = canvas;
  const inset = 10;
  const plotWidth = width - inset * 2;
  const plotHeight = height - inset * 2;
  context.clearRect(0, 0, width, height);
  context.strokeStyle = '#ffffff10';
  context.lineWidth = 1;
  context.beginPath();
  for (let step = 0; step <= 4; step += 1) {
    const x = inset + plotWidth * step / 4;
    const y = inset + plotHeight * step / 4;
    context.moveTo(x, inset); context.lineTo(x, height - inset);
    context.moveTo(inset, y); context.lineTo(width - inset, y);
  }
  context.stroke();
  context.setLineDash([3, 4]);
  context.strokeStyle = '#ffffff30';
  context.beginPath(); context.moveTo(inset, height - inset); context.lineTo(width - inset, inset); context.stroke();
  context.setLineDash([]);
  if (!curve?.lut) return;
  const curves = curve.mode === 'luminance'
    ? [['luminance', '#e8e8e8', curve.luminanceLut]]
    : [['r', '#f3a5a5', curve.lut.r], ['g', '#a8d7b6', curve.lut.g], ['b', '#a9c2ee', curve.lut.b]];
  for (const [, color, values] of curves) {
    if (!Array.isArray(values) || values.length !== 256) continue;
    context.strokeStyle = color;
    context.lineWidth = 1.5;
    context.beginPath();
    values.forEach((value, input) => {
      const x = inset + input / 255 * plotWidth;
      const y = height - inset - value / 255 * plotHeight;
      if (!input) context.moveTo(x, y); else context.lineTo(x, y);
    });
    context.stroke();
  }
  document.querySelector('#curve-chart-caption').textContent = curve.mode === 'luminance'
    ? '输入 → 输出 · RGB 同步' : '输入 → 输出 · RGB 分通道';
}

let curveFeedback = '';
function renderCurveState(value) {
  const points = value.curvePoints || {};
  let count = 0;
  for (const target of ['black', 'gray', 'white']) {
    const point = points[target];
    if (point) count += 1;
    document.querySelector(`#curve-${target}-value`).textContent = point
      ? value.curveMode === 'luminance'
        ? `Y ${Math.round(point.r * 0.2126 + point.g * 0.7152 + point.b * 0.0722)}`
        : `${Math.round(point.r)} / ${Math.round(point.g)} / ${Math.round(point.b)}`
      : '未取样';
  }
  if (!curveRequestPending) {
    if (curveFeedback) curveStatus.textContent = curveFeedback;
    else if (!count) curveStatus.textContent = value.curveEnabled
      ? '曲线已开启 · 尚无取样点，当前保持原画面效果'
      : '曲线暂时停用 · 尚无取样点';
    else if (value.curveEnabled) curveStatus.textContent = `曲线已启用并保存 · ${value.curveMode === 'luminance' ? 'RGB 同步模式' : 'RGB 分通道模式'} · 已设置 ${count} / 3 个参考点`;
    else curveStatus.textContent = `曲线已保存，当前暂时停用 · 已设置 ${count} / 3 个参考点`;
  }
  renderCurveChart(value.toneCurve);
  updateCurvePickControls();
}

function queueCurveUpdate(url, payload, target = null) {
  if (curveRequestPending) return processingQueue;
  curveRequestPending = true;
  curveFeedback = '';
  processingWriteCount += 1;
  const writeId = ++processingWriteId;
  curveStatus.textContent = target ? `正在读取${curveNames[target]}…` : '正在重置曲线…';
  updateCurvePickControls();
  const job = processingQueue.catch(() => {}).then(async () => {
    try {
      const result = await request(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      });
      if (target) curvePickingTarget = null;
      if (writeId === processingWriteId) setProcessingState(result.processing || result, true);
    } catch (error) {
      curveFeedback = error.message;
      curveStatus.textContent = curveFeedback;
    } finally {
      processingWriteCount = Math.max(0, processingWriteCount - 1);
      curveRequestPending = false;
      if (latestProcessingState) renderCurveState(latestProcessingState);
      else updateCurvePickControls();
    }
  });
  processingQueue = job;
  return job;
}

function sampleCurvePoint(point) {
  if (!curvePickingTarget || curveRequestPending) return;
  if (!isLivePreview()) {
    curveStatus.textContent = '请等待实时画面恢复后再取样';
    return;
  }
  queueCurveUpdate('/api/curve/sample', {
    target: curvePickingTarget, x: point.x, y: point.y, width: 5, height: 5,
  }, curvePickingTarget);
}

for (const button of curvePickers) {
  button.onclick = () => {
    if (!isLivePreview() || curveRequestPending) return;
    curvePickingTarget = curvePickingTarget === button.dataset.curveTarget ? null : button.dataset.curveTarget;
    curveFeedback = '';
    selectionMode = false;
    draftRegion = null;
    dragStart = null;
    updateSelectionControls();
    updateCurvePickControls();
    if (curvePickingTarget) curveStatus.textContent = `请点击画面中的${curveNames[curvePickingTarget]}参考区域`;
    else if (latestProcessingState) renderCurveState(latestProcessingState);
  };
}

document.querySelector('#reset-curve').onclick = () => {
  curvePickingTarget = null;
  queueCurveUpdate('/api/curve/reset', {});
};
window.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  curvePickingTarget = null;
  selectionMode = false;
  draftRegion = null;
  dragStart = null;
  updateSelectionControls();
  if (latestProcessingState) renderCurveState(latestProcessingState);
  else updateCurvePickControls();
});

async function request(url, options) {
  const response = await fetch(url, options);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error || `HTTP ${response.status}`);
    error.body = body;
    throw error;
  }
  return body;
}

function settingValue(setting) {
  if (setting && typeof setting === 'object') return setting.current ?? setting.value ?? '';
  return setting ?? '';
}

function populateChoices(selector, setting) {
  const select = document.querySelector(selector);
  if (!select) return;
  const choices = Array.isArray(setting?.choices) ? setting.choices : [];
  const current = String(settingValue(setting));
  const entries = [];
  const seen = new Set();
  for (const choice of choices) {
    const value = String(choice.value);
    if (seen.has(value)) continue;
    seen.add(value);
    entries.push({ value, label: value });
  }
  if (current && !seen.has(current)) entries.unshift({ value: current, label: `${current} · 当前值` });
  if (!entries.length) {
    select.replaceChildren(new Option(setting?.error ? '相机未提供选项' : '暂无可用选项', ''));
    select.disabled = true;
    return;
  }
  select.replaceChildren(...entries.map(entry => new Option(entry.label, entry.value)));
  select.value = current && entries.some(entry => entry.value === current) ? current : entries[0].value;
  select.disabled = selector === '#exposure-compensation' && entries.length === 1 && entries[0].value === '0';
}

function applySettingsToForm(settings) {
  cameraSettingsSnapshot = {};
  for (const [key, selector] of [['shutter', '#shutter'], ['iso', '#iso'], ['aperture', '#aperture'], ['exposureCompensation', '#exposure-compensation']]) {
    if (settings[key] !== undefined) {
      populateChoices(selector, settings[key]);
      cameraSettingsSnapshot[key] = String(settingValue(settings[key]));
    }
  }
  const exposure = settings.exposureCompensation;
  const note = document.querySelector('#exposure-compensation-note');
  if (note) {
    const choices = Array.isArray(exposure?.choices) ? exposure.choices : [];
    if (choices.length === 1 && String(choices[0].value) === '0') {
      note.textContent = '当前模式只提供 0 档。EOS 700D 静态照片可用范围最高 ±5 EV，步进 1/3 EV；切到 P/Tv/Av 等支持模式后点 ↻ 重读。';
    } else if (choices.length > 1) {
      note.textContent = `显示相机返回的 ${choices.length} 个可用档位。EOS 700D 原生步进为 1/3 EV。`;
    } else {
      note.textContent = '暂未读取到可用档位。相机连接后可点 ↻ 重读。';
    }
  }
}

function applyFocusToForm(focus) {
  focusSettingsSnapshot = {};
  for (const [key, selector] of [['focusMode', '#focus-mode'], ['autofocus', '#autofocus'], ['manualFocusDrive', '#manual-focus-drive']]) {
    if (focus[key] !== undefined) {
      populateChoices(selector, focus[key]);
      focusSettingsSnapshot[key] = String(settingValue(focus[key]));
    }
  }
}

function hasChoices(value, keys) {
  return keys.every(key => Array.isArray(value?.[key]?.choices) && value[key].choices.length > 0);
}

async function loadCameraControls(force = false) {
  if (!force && (!latestStatus?.streaming || Number(latestStatus.framesThisStream ?? 0) < 1)) return;
  if (controlsLoadPending || (!force && Date.now() - lastControlsLoadAt < 12000)) return;
  if (!force && settingsControlsLoaded && focusControlsLoaded) return;
  controlsLoadPending = true;
  lastControlsLoadAt = Date.now();
  const tasks = [];
  if (force || !settingsControlsLoaded) {
    tasks.push(request('/api/camera/settings').then(result => {
      const settings = result.settings || result;
      applySettingsToForm(settings);
      settingsControlsLoaded = hasChoices(settings, ['shutter', 'iso', 'aperture', 'exposureCompensation']);
    }).catch(() => {}));
  }
  if (force || !focusControlsLoaded) {
    tasks.push(request('/api/camera/focus').then(result => {
      const focus = result.focus || result;
      applyFocusToForm(focus);
      focusControlsLoaded = hasChoices(focus, ['focusMode', 'autofocus', 'manualFocusDrive']);
    }).catch(() => {}));
  }
  try { await Promise.all(tasks); }
  finally { controlsLoadPending = false; }
}

async function refresh() {
  try { setStatus(await request('/api/status')); }
  catch (error) {
    if (latestStatus?.streamWanted) showReconnectMessage(true);
    else errorBox.textContent = error.message;
  }
}

document.querySelector('#start').onclick = async () => {
  try {
    const result = await request('/api/stream/start', { method: 'POST' });
    setStatus(result.status || result);
    reloadPreview();
  } catch (error) {
    if (error.body?.status) setStatus(error.body.status);
    else if (latestStatus?.streamWanted) showReconnectMessage(true);
    else errorBox.textContent = error.message;
  }
};
document.querySelector('#stop').onclick = async () => {
  try {
    const result = await request('/api/stream/stop', { method: 'POST' });
    setStatus(result.status || result);
  } catch (error) { errorBox.textContent = error.message; }
};

function setCaptureMode(mode) {
  captureMode = mode === 'wysiwyg' ? 'wysiwyg' : 'original';
  for (const button of document.querySelectorAll('[data-capture-mode]')) {
    button.setAttribute('aria-pressed', String(button.dataset.captureMode === captureMode));
  }
  document.querySelector('#capture-label').textContent = captureMode === 'wysiwyg' ? '所见即所得拍摄' : '拍摄';
  document.querySelector('#capture-note').textContent = captureMode === 'wysiwyg' ? '全分辨率原片处理后另存 JPEG' : '按相机格式保存原片至下载目录';
  document.querySelector('#capture-processing-note').hidden = captureMode !== 'wysiwyg';
}

for (const button of document.querySelectorAll('[data-capture-mode]')) {
  button.onclick = () => {
    if (captureInFlight) return;
    const mode = button.dataset.captureMode;
    if (mode === captureMode && !captureModeError) return;
    setCaptureMode(mode);
    captureModeError = null;
    const writeId = ++captureModeWriteId;
    captureModeWriteCount += 1;
    captureModeQueue = captureModeQueue.catch(() => {}).then(async () => {
      try {
        const result = await request('/api/capture-mode', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode }),
        });
        if (writeId === captureModeWriteId) setCaptureMode(result.captureMode);
      } catch (error) {
        if (writeId === captureModeWriteId) {
          captureModeError = error;
          document.querySelector('#capture-result').textContent = `拍摄模式保存失败，点击模式重试。${error.message}`;
        }
      } finally { captureModeWriteCount = Math.max(0, captureModeWriteCount - 1); }
    });
  };
}

document.querySelector('#capture').onclick = async () => {
  if (captureInFlight) return;
  captureInFlight = true;
  updateCurvePickControls();
  const button = document.querySelector('#capture');
  const modeButtons = [...document.querySelectorAll('[data-capture-mode]')];
  button.disabled = true;
  modeButtons.forEach(control => { control.disabled = true; });
  const output = document.querySelector('#capture-result');
  output.textContent = '正在准备拍摄…';
  try {
    await processingQueue;
    await captureModeQueue;
    if (lastProcessingError) throw new Error(`预览配置尚未成功应用，请重新调整后拍摄。${lastProcessingError.message}`);
    if (captureModeError) throw captureModeError;
    output.textContent = captureMode === 'wysiwyg' ? '拍摄并处理原片中…' : '拍摄中…';
    const result = await request('/api/camera/capture', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: captureMode }),
    });
    const originals = Array.isArray(result.files) ? result.files : [];
    const processed = Array.isArray(result.processedFiles) ? result.processedFiles : [];
    const lines = [`已保存至 ${result.directory || '下载目录'}`];
    if (processed.length) lines.push('处理后的照片', ...processed);
    if (originals.length) lines.push('相机原片', ...originals);
    if (Array.isArray(result.warnings)) lines.push(...result.warnings);
    output.textContent = originals.length || processed.length ? lines.join('\n') : (result.message || result.output || '拍摄完成');
  } catch (error) {
    const originalFiles = error.body?.originalFiles || error.body?.files;
    output.textContent = Array.isArray(originalFiles) && originalFiles.length
      ? `${error.message}\n相机原片已保留\n${originalFiles.join('\n')}`
      : error.message;
  } finally {
    captureInFlight = false;
    updateCurvePickControls();
    button.disabled = false;
    modeButtons.forEach(control => { control.disabled = false; });
  }
};

function applyProcessing() {
  const payload = processingPayload();
  const key = processingKey(payload);
  if (key === lastQueuedProcessing) return processingQueue;
  lastQueuedProcessing = key;
  const writeId = ++processingWriteId;
  processingWriteCount += 1;
  const output = document.querySelector('#processing-result');
  output.textContent = '正在更新预览…';
  const job = processingQueue.catch(() => {}).then(async () => {
    try {
      const result = await request('/api/processing', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      });
      const applied = result.processing || result;
      lastProcessingError = null;
      if (writeId === processingWriteId) setProcessingState(applied, true);
    } catch (error) {
      if (writeId === processingWriteId) {
        lastQueuedProcessing = null;
        lastProcessingError = error;
        output.textContent = error.message;
      }
    } finally {
      processingWriteCount = Math.max(0, processingWriteCount - 1);
    }
  });
  processingQueue = job;
  return job;
}

for (const control of [focusPeaking, invert, curveEnabled, curveLuminance]) control.addEventListener('change', applyProcessing);
for (const control of [focusThreshold, focusStrength]) {
  control.addEventListener('blur', applyProcessing);
  control.addEventListener('keydown', event => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    applyProcessing();
    control.blur();
  });
}

document.querySelector('#load-settings').onclick = async () => {
  const output = document.querySelector('#settings-result');
  output.textContent = '读取中…';
  try {
    const result = await request('/api/camera/settings');
    const settings = result.settings || result;
    applySettingsToForm(settings);
    settingsControlsLoaded = hasChoices(settings, ['shutter', 'iso', 'aperture', 'exposureCompensation']);
    output.textContent = '已读取相机当前参数';
  } catch (error) { output.textContent = error.message; }
};
const cameraSettingLabels = {
  shutter: '快门', iso: 'ISO', aperture: '光圈', exposureCompensation: '曝光补偿',
};
const cameraSettingSelectors = {
  shutter: '#shutter', iso: '#iso', aperture: '#aperture', exposureCompensation: '#exposure-compensation',
};

function scheduleCameraSettingWrite(key) {
  if (!settingsControlsLoaded) return;
  dirtySettings.add(key);
  document.querySelector('#settings-result').textContent = '参数已更改，正在写入…';
  clearTimeout(settingsChangeTimer);
  settingsChangeTimer = setTimeout(flushCameraSettings, 140);
}

async function flushCameraSettings() {
  if (!settingsControlsLoaded || settingsWriteInFlight) return;
  const changed = {};
  for (const key of dirtySettings) {
    const value = document.querySelector(cameraSettingSelectors[key]).value;
    if (value && cameraSettingsSnapshot[key] !== value) changed[key] = value;
  }
  dirtySettings.clear();
  if (!Object.keys(changed).length) return;
  settingsWriteInFlight = true;
  const output = document.querySelector('#settings-result');
  const names = Object.keys(changed).map(key => cameraSettingLabels[key]);
  output.textContent = `正在写入${names.join('、')}…`;
  try {
    const result = await request('/api/camera/settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(changed),
    });
    const settings = result.settings || {};
    for (const key of Object.keys(cameraSettingSelectors)) {
      const actual = settings[key] && settingValue(settings[key]);
      if (actual !== undefined && actual !== '') cameraSettingsSnapshot[key] = String(actual);
      if (changed[key] !== undefined && !dirtySettings.has(key) && actual !== undefined && String(actual) !== document.querySelector(cameraSettingSelectors[key]).value) {
        populateChoices(cameraSettingSelectors[key], settings[key]);
      }
    }
    settingsControlsLoaded = hasChoices(settings, ['shutter', 'iso', 'aperture', 'exposureCompensation']);
    output.textContent = `${names.join('、')}已自动写入`;
  } catch (error) {
    output.textContent = error.message;
  } finally {
    settingsWriteInFlight = false;
    if (dirtySettings.size) flushCameraSettings();
  }
}

for (const [key, selector] of Object.entries(cameraSettingSelectors)) {
  document.querySelector(selector).addEventListener('change', () => scheduleCameraSettingWrite(key));
}

document.querySelector('#load-focus').onclick = async () => {
  const output = document.querySelector('#focus-result');
  output.textContent = '读取中…';
  try {
    const result = await request('/api/camera/focus');
    const focus = result.focus || result;
    applyFocusToForm(focus);
    focusControlsLoaded = hasChoices(focus, ['focusMode', 'autofocus', 'manualFocusDrive']);
    output.textContent = '已读取对焦状态';
  } catch (error) { output.textContent = error.message; }
};
function scheduleFocusSettingsWrite(key) {
  if (!focusControlsLoaded) return;
  dirtyFocusSettings.add(key);
  document.querySelector('#focus-result').textContent = '对焦参数已更改，正在写入…';
  clearTimeout(focusChangeTimer);
  focusChangeTimer = setTimeout(flushFocusSettings, 140);
}

async function flushFocusSettings() {
  if (!focusControlsLoaded || focusWriteInFlight) return;
  const changed = {};
  for (const key of dirtyFocusSettings) {
    const value = document.querySelector(key === 'focusMode' ? '#focus-mode' : '#autofocus').value;
    if (value && focusSettingsSnapshot[key] !== value) changed[key] = value;
  }
  dirtyFocusSettings.clear();
  if (!Object.keys(changed).length) return;
  focusWriteInFlight = true;
  const output = document.querySelector('#focus-result');
  const labels = { focusMode: '对焦模式', autofocus: '自动对焦' };
  const names = Object.keys(changed).map(key => labels[key]);
  output.textContent = `正在写入${names.join('、')}…`;
  try {
    const result = await request('/api/camera/focus', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(changed),
    });
    const focus = result.focus || {};
    for (const key of Object.keys(labels)) {
      const actual = focus[key] && settingValue(focus[key]);
      if (actual !== undefined && actual !== '') focusSettingsSnapshot[key] = String(actual);
      const selector = key === 'focusMode' ? '#focus-mode' : '#autofocus';
      if (changed[key] !== undefined && !dirtyFocusSettings.has(key) && actual !== undefined && String(actual) !== document.querySelector(selector).value) {
        populateChoices(selector, focus[key]);
      }
    }
    focusControlsLoaded = hasChoices(focus, ['focusMode', 'autofocus', 'manualFocusDrive']);
    output.textContent = `${names.join('、')}已自动写入`;
  } catch (error) {
    output.textContent = error.message;
  } finally {
    focusWriteInFlight = false;
    if (dirtyFocusSettings.size) flushFocusSettings();
  }
}

document.querySelector('#focus-mode').addEventListener('change', () => scheduleFocusSettingsWrite('focusMode'));
document.querySelector('#autofocus').addEventListener('change', () => scheduleFocusSettingsWrite('autofocus'));
document.querySelector('#manual-focus-drive').addEventListener('change', async event => {
  if (!focusControlsLoaded) return;
  const drive = event.currentTarget.value;
  const resetTo = focusSettingsSnapshot.manualFocusDrive || 'None';
  const output = document.querySelector('#focus-result');
  output.textContent = `正在驱动 ${drive}…`;
  try {
    const result = await request('/api/camera/focus', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ manualFocusDrive: drive }),
    });
    if (result.focus?.manualFocusDrive) focusSettingsSnapshot.manualFocusDrive = String(settingValue(result.focus.manualFocusDrive));
    const select = document.querySelector('#manual-focus-drive');
    if ([...select.options].some(option => option.value === resetTo)) select.value = resetTo;
    output.textContent = `已发送 ${drive} 对焦步进`;
  } catch (error) { output.textContent = error.message; }
});
document.querySelector('#autofocus-drive').onclick = async () => {
  const output = document.querySelector('#focus-result');
  output.textContent = '自动对焦中…';
  try {
    await request('/api/camera/focus', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ autofocusDrive: true }),
    });
    output.textContent = '自动对焦命令已发送';
  } catch (error) { output.textContent = error.message; }
};

function imageLayout() {
  const wrapRect = previewWrap.getBoundingClientRect();
  const imageRect = preview.getBoundingClientRect();
  const width = preview.naturalWidth || latestStatus?.width || 0;
  const height = preview.naturalHeight || latestStatus?.height || 0;
  if (!width || !height || !imageRect.width || !imageRect.height) return null;
  const scale = Math.min(imageRect.width / width, imageRect.height / height);
  const contentWidth = width * scale;
  const contentHeight = height * scale;
  return {
    width,
    height,
    contentWidth,
    contentHeight,
    left: imageRect.left - wrapRect.left + (imageRect.width - contentWidth) / 2,
    top: imageRect.top - wrapRect.top + (imageRect.height - contentHeight) / 2,
    wrapRect,
  };
}

function pointInPreview(clientX, clientY) {
  const layout = imageLayout();
  if (!layout) return null;
  const localX = clientX - layout.wrapRect.left - layout.left;
  const localY = clientY - layout.wrapRect.top - layout.top;
  if (localX < 0 || localY < 0 || localX > layout.contentWidth || localY > layout.contentHeight) return null;
  return {
    x: Math.max(0, Math.min(layout.width - 1, Math.round(localX / layout.contentWidth * layout.width))),
    y: Math.max(0, Math.min(layout.height - 1, Math.round(localY / layout.contentHeight * layout.height))),
  };
}

function renderSampleRectangle() {
  const region = draftRegion || selectedRegion;
  const layout = imageLayout();
  if (!region || !layout) {
    sampleRectangle.hidden = true;
    return;
  }
  sampleRectangle.hidden = false;
  sampleRectangle.style.left = `${layout.left + region.x / layout.width * layout.contentWidth}px`;
  sampleRectangle.style.top = `${layout.top + region.y / layout.height * layout.contentHeight}px`;
  sampleRectangle.style.width = `${Math.max(1, region.width / layout.width * layout.contentWidth)}px`;
  sampleRectangle.style.height = `${Math.max(1, region.height / layout.height * layout.contentHeight)}px`;
}

function updateRegionStatus() {
  if (!selectedRegion) {
    regionStatus.textContent = selectionMode ? '在实时画面上按住并拖动，框出取色范围' : '拖动框选画面区域以开始实时取色';
    return;
  }
  const { x, y, width, height } = selectedRegion;
  regionStatus.textContent = `实时取色 · X ${x} / Y ${y} · ${width} × ${height}px`;
}

function updateSelectionControls() {
  const addButton = document.querySelector('#add-area');
  const clearButton = document.querySelector('#clear-area');
  addButton.textContent = selectionMode ? '取消选择' : selectedRegion ? '重新选择' : '＋ 添加区域';
  addButton.classList.toggle('button-secondary', selectionMode || !selectedRegion);
  clearButton.disabled = !selectedRegion;
  previewWrap.classList.toggle('selecting-region', selectionMode);
  updateRegionStatus();
  renderSampleRectangle();
}

document.querySelector('#add-area').onclick = () => {
  curvePickingTarget = null;
  updateCurvePickControls();
  selectionMode = !selectionMode;
  dragStart = null;
  draftRegion = null;
  updateSelectionControls();
};
document.querySelector('#clear-area').onclick = () => {
  selectedRegion = null;
  draftRegion = null;
  dragStart = null;
  selectionMode = false;
  sampleChip.style.backgroundColor = '';
  sampleHex.textContent = '—';
  sampleRgb.textContent = 'RGB —';
  sampleHsv.textContent = 'HSV —';
  updateSelectionControls();
};

previewWrap.addEventListener('pointerdown', event => {
  if (curvePickingTarget && event.button === 0) {
    const point = pointInPreview(event.clientX, event.clientY);
    if (point) { event.preventDefault(); sampleCurvePoint(point); }
    return;
  }
  if (!selectionMode || event.button !== 0) return;
  const point = pointInPreview(event.clientX, event.clientY);
  if (!point) return;
  event.preventDefault();
  dragStart = point;
  draftRegion = { x: point.x, y: point.y, width: 1, height: 1 };
  previewWrap.setPointerCapture(event.pointerId);
  renderSampleRectangle();
});
previewWrap.addEventListener('pointermove', event => {
  if (!dragStart) return;
  const layout = imageLayout();
  if (!layout) return;
  const point = pointInPreview(event.clientX, event.clientY) || {
    x: Math.max(0, Math.min(layout.width - 1, Math.round((event.clientX - layout.wrapRect.left - layout.left) / layout.contentWidth * layout.width))),
    y: Math.max(0, Math.min(layout.height - 1, Math.round((event.clientY - layout.wrapRect.top - layout.top) / layout.contentHeight * layout.height))),
  };
  draftRegion = {
    x: Math.min(dragStart.x, point.x),
    y: Math.min(dragStart.y, point.y),
    width: Math.max(1, Math.abs(point.x - dragStart.x)),
    height: Math.max(1, Math.abs(point.y - dragStart.y)),
  };
  renderSampleRectangle();
});
previewWrap.addEventListener('pointerup', event => {
  if (!dragStart) return;
  const layout = imageLayout();
  const point = pointInPreview(event.clientX, event.clientY) || dragStart;
  selectedRegion = {
    x: Math.min(dragStart.x, point.x),
    y: Math.min(dragStart.y, point.y),
    width: Math.max(1, Math.abs(point.x - dragStart.x)),
    height: Math.max(1, Math.abs(point.y - dragStart.y)),
  };
  if (layout) {
    selectedRegion.width = Math.min(selectedRegion.width, layout.width - selectedRegion.x);
    selectedRegion.height = Math.min(selectedRegion.height, layout.height - selectedRegion.y);
  }
  dragStart = null;
  draftRegion = null;
  selectionMode = false;
  updateSelectionControls();
  sampleSelectedRegion();
});
previewWrap.addEventListener('pointercancel', () => {
  dragStart = null;
  draftRegion = null;
  renderSampleRectangle();
});
window.addEventListener('resize', renderSampleRectangle);

async function sampleSelectedRegion() {
  if (!selectedRegion || sampleRequestPending) return;
  if (!latestStatus?.streaming || Number(latestStatus.framesThisStream ?? 0) < 1) {
    regionStatus.textContent = latestStatus?.streamWanted ? '等待相机画面，取色将自动开始' : '实时画面已暂停';
    return;
  }
  sampleRequestPending = true;
  try {
    const query = new URLSearchParams({
      x: selectedRegion.x,
      y: selectedRegion.y,
      width: selectedRegion.width,
      height: selectedRegion.height,
    });
    const result = await request(`/api/sample?${query}`);
    sampleChip.style.backgroundColor = result.hex;
    sampleHex.textContent = result.hex;
    sampleRgb.textContent = `RGB ${result.rgb.r}, ${result.rgb.g}, ${result.rgb.b}`;
    sampleHsv.textContent = `HSV ${result.hsv.h}°, ${result.hsv.s}%, ${result.hsv.v}%`;
    updateRegionStatus();
  } catch (error) {
    regionStatus.textContent = error.message;
  } finally {
    sampleRequestPending = false;
  }
}
setInterval(sampleSelectedRegion, 200);

const socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
socket.onopen = () => socket.send(JSON.stringify({ type: 'subscribe', frames: false }));
socket.onmessage = event => {
  try {
    const message = JSON.parse(event.data);
    if (message.type === 'status') setStatus(message.status);
    if (message.type === 'processing') setProcessingState(message.processing);
  } catch {}
};

setInterval(refresh, 1500);
refresh();
request('/api/processing').then(result => setProcessingState(result.processing || result)).catch(() => {});
request('/api/capture-mode').then(result => { if (!captureModeWriteCount) setCaptureMode(result.captureMode); }).catch(() => {});
loadCameraControls();
