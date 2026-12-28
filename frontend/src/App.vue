<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { imageLayout, pointInFrame, regionStyle } from './coordinates.js';

const API = import.meta.env.VITE_API_BASE || 'http://127.0.0.1:8787';
const macOSHiddenTitlebar = window.eosBridge?.platform === 'darwin';
const status = ref({ streaming: false, streamWanted: false, backend: 'mock', processing: {} });
const cameraSettings = ref({});
const focusSettings = ref({});
const captureMode = ref('original');
const captureResult = ref('就绪');
const captureDialogOpen = ref(false);
const captureDirectory = ref('');
const defaultCaptureDirectory = ref('');
const rememberCaptureDirectory = ref(false);
const captureBusy = ref(false);
const captureDialogError = ref('');
const error = ref('');
const processingResult = ref('预览保持原始画面');
const region = ref(null);
const draftRegion = ref(null);
const selecting = ref(false);
const curvePicker = ref(null);
const previewWrap = ref(null);
const previewImage = ref(null);
const processingOpen = ref(false);
const streamKey = ref(Date.now());
const sampleOpen = ref(true);
const sample = ref({ hex: '—', rgb: 'RGB —', hsv: 'HSV —' });
const controlsLoaded = ref(false);
let refreshTimer;
let sampleTimer;
let socket;
let dragStart;

const processing = ref({
  invert: false, curveEnabled: false, curveMode: 'rgb', focusPeaking: false,
  focusThreshold: 36, focusStrength: 1,
  curvePoints: { black: null, gray: null, white: null },
});

const previewUrl = computed(() => `${API}/stream.mjpg?ts=${streamKey.value}`);
const reconnecting = computed(() => status.value.streamWanted && !status.value.streaming);
const processingSummary = computed(() => {
  const active = [];
  if (processing.value.invert) active.push('反相');
  if (processing.value.curveEnabled) active.push(processing.value.curveMode === 'luminance' ? 'RGB 同步曲线' : '校正曲线');
  if (processing.value.focusPeaking) active.push('峰值对焦');
  return active.length ? `实时生效 · ${active.join(' + ')}` : '预览保持原始画面';
});

async function request(path, options = {}) {
  const response = await fetch(`${API}${path}`, { headers: { 'Content-Type': 'application/json', ...(options.headers || {}) }, ...options });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.detail || body.error || `请求失败 (${response.status})`);
  return body;
}

function applyStatus(value) {
  status.value = value;
  if (value.processing) processing.value = { ...processing.value, ...value.processing };
  processingResult.value = processingSummary.value;
}

async function refresh() {
  try { applyStatus(await request('/api/status')); error.value = ''; }
  catch (e) { error.value = e.message; }
}

async function loadControls() {
  try {
    const [settings, focus, current, savedMode, savedDirectory] = await Promise.all([
      request('/api/camera/settings'), request('/api/camera/focus'), request('/api/processing'), request('/api/capture-mode'), request('/api/capture-directory'),
    ]);
    cameraSettings.value = settings.settings || {};
    focusSettings.value = focus.focus || {};
    captureMode.value = savedMode.captureMode === 'wysiwyg' ? 'wysiwyg' : 'original';
    defaultCaptureDirectory.value = savedDirectory.defaultDirectory || '';
    processing.value = { ...processing.value, ...(current.processing || current) };
    controlsLoaded.value = true;
  } catch (e) { error.value = e.message; }
}

async function startStream() {
  try { streamKey.value = Date.now(); applyStatus((await request('/api/stream/start', { method: 'POST' })).status); }
  catch (e) { error.value = e.message; }
}
async function stopStream() {
  try { applyStatus((await request('/api/stream/stop', { method: 'POST' })).status); }
  catch (e) { error.value = e.message; }
}

async function writeProcessing(patch = {}) {
  try {
    const response = await request('/api/processing', { method: 'POST', body: JSON.stringify({ ...processing.value, ...patch }) });
    processing.value = { ...processing.value, ...(response.processing || {}) };
    processingResult.value = processingSummary.value;
  } catch (e) { error.value = e.message; }
}
function toggleProcessing(key) { writeProcessing({ [key]: processing.value[key] }); }
function numericProcessing() { writeProcessing({ focusThreshold: Number(processing.value.focusThreshold), focusStrength: Number(processing.value.focusStrength) }); }
async function resetCurve() {
  try { processing.value = { ...processing.value, ...(await request('/api/curve/reset', { method: 'POST' })).processing }; }
  catch (e) { error.value = e.message; }
}
async function pickCurve(target) {
  curvePicker.value = curvePicker.value === target ? null : target;
}
async function sampleCurveAtPreview(event) {
  if (!curvePicker.value) return;
  try {
    const point = imagePoint(event);
    if (!point) return;
    const result = await request(`/api/curve/sample?target=${curvePicker.value}&x=${point.x}&y=${point.y}&width=5&height=5`, { method: 'POST' });
    processing.value = { ...processing.value, ...(result.processing || {}) };
    curvePicker.value = null;
  } catch (e) { error.value = e.message; }
}

function currentImageLayout() {
  return imageLayout(previewWrap.value, previewImage.value, status.value.width || 640, status.value.height || 480);
}
function imagePoint(event) {
  return pointInFrame(currentImageLayout(), event.clientX, event.clientY);
}
function beginSelection(event) {
  if (curvePicker.value) { sampleCurveAtPreview(event); return; }
  if (!selecting.value) return;
  dragStart = imagePoint(event); draftRegion.value = dragStart && { ...dragStart, width: 1, height: 1 };
}
function moveSelection(event) {
  if (!dragStart) return;
  const point = imagePoint(event);
  if (!point) return;
  draftRegion.value = {
    x: Math.min(dragStart.x, point.x), y: Math.min(dragStart.y, point.y),
    width: Math.max(1, Math.abs(point.x - dragStart.x)), height: Math.max(1, Math.abs(point.y - dragStart.y)),
  };
}
function endSelection() {
  if (draftRegion.value) region.value = { ...draftRegion.value };
  draftRegion.value = null; dragStart = null; selecting.value = false;
}
function addArea() { selecting.value = !selecting.value; curvePicker.value = null; }
function clearArea() { region.value = null; sample.value = { hex: '—', rgb: 'RGB —', hsv: 'HSV —' }; }
function rectangleStyle() {
  return regionStyle(currentImageLayout(), draftRegion.value || region.value);
}
async function readSample() {
  if (!region.value || !status.value.streaming) return;
  try {
    const r = await request(`/api/sample?x=${region.value.x}&y=${region.value.y}&width=${region.value.width}&height=${region.value.height}`);
    sample.value = { hex: r.hex, rgb: `RGB ${r.rgb.r}, ${r.rgb.g}, ${r.rgb.b}`, hsv: `HSV ${r.hsv.h}°, ${r.hsv.s}%, ${r.hsv.v}%` };
  } catch (e) { error.value = e.message; }
}
async function writeCameraSetting(key, value) {
  try { cameraSettings.value[key].value = value; await request('/api/camera/settings', { method: 'POST', body: JSON.stringify({ values: { [key]: value } }) }); }
  catch (e) { error.value = e.message; }
}
async function writeFocusSetting(key, value) {
  try { focusSettings.value[key].value = value; await request('/api/camera/focus', { method: 'POST', body: JSON.stringify({ values: { [key]: value } }) }); }
  catch (e) { error.value = e.message; }
}
async function selectCaptureMode(mode) {
  captureMode.value = mode;
  try { await request('/api/capture-mode', { method: 'POST', body: JSON.stringify({ mode }) }); }
  catch (e) { error.value = e.message; }
}
async function openCaptureDialog() {
  if (captureBusy.value) return;
  try {
    const savedDirectory = await request('/api/capture-directory');
    defaultCaptureDirectory.value = savedDirectory.defaultDirectory || '';
    captureDirectory.value = defaultCaptureDirectory.value;
    rememberCaptureDirectory.value = false;
    captureDialogError.value = '';
    captureDialogOpen.value = true;
  } catch (e) { error.value = e.message; }
}
async function browseCaptureDirectory() {
  try {
    if (!window.eosBridge?.chooseCaptureDirectory) throw new Error('文件夹选择器仅能在 EOS 700D Bridge 桌面应用中使用');
    const selected = await window.eosBridge.chooseCaptureDirectory(captureDirectory.value || defaultCaptureDirectory.value);
    if (selected) captureDirectory.value = selected;
  } catch (e) { captureDialogError.value = e.message; }
}
function closeCaptureDialog() {
  if (!captureBusy.value) captureDialogOpen.value = false;
}
async function captureSelectedDirectory() {
  if (!captureDirectory.value || captureBusy.value) return;
  captureBusy.value = true;
  captureResult.value = '拍摄中…';
  try {
    const result = await request('/api/camera/capture', { method: 'POST', body: JSON.stringify({
      mode: captureMode.value,
      directory: captureDirectory.value,
      rememberDirectory: rememberCaptureDirectory.value,
    }) });
    const lines = [`已保存至 ${result.directory}`];
    if (result.processedFiles?.length) lines.push('处理后的照片', ...result.processedFiles);
    if (result.files?.length) lines.push('相机原片', ...result.files);
    captureResult.value = lines.join('\n');
    captureDialogError.value = '';
    if (rememberCaptureDirectory.value) defaultCaptureDirectory.value = result.directory;
    captureDialogOpen.value = false;
  } catch (e) {
    captureResult.value = e.message;
    captureDialogError.value = e.message;
  }
  finally { captureBusy.value = false; }
}

onMounted(async () => {
  await loadControls(); await refresh();
  refreshTimer = setInterval(refresh, 1500);
  sampleTimer = setInterval(readSample, 200);
  socket = new WebSocket(`${API.replace(/^http/, 'ws')}/ws`);
  socket.onmessage = event => { try { const message = JSON.parse(event.data); if (message.type === 'status') applyStatus(message.status); if (message.type === 'processing') processing.value = { ...processing.value, ...message.processing }; } catch {} };
  startStream();
});
onBeforeUnmount(() => { clearInterval(refreshTimer); clearInterval(sampleTimer); socket?.close(); });
</script>

<template>
  <main class="shell" :class="{ 'macos-hidden-titlebar': macOSHiddenTitlebar }">
    <header class="topbar"><div class="brand"><span class="brand-mark"><i></i></span><div><p class="eyebrow">CAMERA BRIDGE · 01</p><h1>Canon EOS 700D</h1></div></div><div class="session-state"><span class="state-indicator" :class="{active: status.streaming}"></span><span>{{ status.streaming ? '实时取景中' : reconnecting ? '正在重连' : '已停止' }}</span></div></header>
    <div class="workspace">
      <section class="left-column">
        <section class="preview-panel panel">
          <div class="section-heading"><div><p class="section-kicker">LIVE VIEW</p><h2>实时画面</h2></div><div class="actions"><button class="button secondary" @click="startStream">开始实时取景</button><button class="button quiet" @click="stopStream">停止</button></div></div>
          <div ref="previewWrap" class="preview-wrap" :class="{selecting}" @pointerdown="beginSelection" @pointermove="moveSelection" @pointerup="endSelection" @pointercancel="endSelection"><img ref="previewImage" :src="previewUrl" alt="Canon EOS 700D 实时画面"><div class="sample-rectangle" :style="rectangleStyle()"></div><div v-if="reconnecting" class="connection-overlay"><span class="orbit"></span><strong>相机连接中断</strong><span>正在重新连接，请稍候</span></div><div v-if="curvePicker" class="curve-hint">点击画面取样 {{ curvePicker === 'black' ? '黑场' : curvePicker === 'gray' ? '灰场' : '白场' }}</div></div>
          <div class="preview-footer"><span>{{ status.width ? `${status.width} × ${status.height} · ${status.frameCount} 帧` : '等待画面' }}</span><span>MJPEG <code>/stream.mjpg</code></span></div>
          <div class="preview-tools"><div class="tool-actions"><button class="button secondary" @click="addArea">{{ selecting ? '取消选择' : '＋ 添加区域' }}</button><button class="button quiet" :disabled="!region" @click="clearArea">清除</button></div><div class="region-status">{{ region ? `实时取色 · X ${region.x} / Y ${region.y} · ${region.width} × ${region.height}px` : selecting ? '在实时画面上拖动框选范围' : '拖动框选画面区域以开始实时取色' }}</div><div class="sample-readout"><span class="color-chip" :style="{background: sample.hex === '—' ? '#444' : sample.hex}"></span><b>{{ sample.hex }}</b><span>{{ sample.rgb }}</span><span>{{ sample.hsv }}</span></div></div>
          <p class="error">{{ error }}</p>
        </section>
        <details class="panel disclosure" :open="processingOpen" @toggle="processingOpen = $event.target.open"><summary><span class="summary-icon">◈</span><span><b>实时预览处理</b><small>峰值对焦、反相与校正曲线</small></span><em>⌄</em></summary><div class="disclosure-body"><div class="toggle-row"><label><input v-model="processing.focusPeaking" type="checkbox" @change="toggleProcessing('focusPeaking')"><span>峰值对焦叠层</span></label><label><input v-model="processing.invert" type="checkbox" @change="toggleProcessing('invert')"><span>反相模式</span></label><label><input v-model="processing.curveEnabled" type="checkbox" @change="toggleProcessing('curveEnabled')"><span>校正曲线</span></label></div><div class="curve-heading"><span>黑 · 灰 · 白校正</span><label><input v-model="processing.curveMode" true-value="luminance" false-value="rgb" type="checkbox" @change="writeProcessing({curveMode: processing.curveMode})"><span>RGB 同步曲线</span></label><button class="button quiet" @click="resetCurve">重置曲线</button></div><div class="curve-pickers"><button v-for="target in ['black','gray','white']" :key="target" class="button curve-picker" :class="{selected: curvePicker === target}" @click="pickCurve(target)">{{ target === 'black' ? '黑场' : target === 'gray' ? '灰场' : '白场' }}<small>{{ processing.curvePoints?.[target] ? '已取样' : '未取样' }}</small></button></div><div class="form compact"><label>峰值阈值<input v-model.number="processing.focusThreshold" type="number" min="1" max="255" @blur="numericProcessing" @keydown.enter="numericProcessing"></label><label>峰值强度<input v-model.number="processing.focusStrength" type="number" min="0.25" max="2" step="0.05" @blur="numericProcessing" @keydown.enter="numericProcessing"></label></div><div class="inline-result">{{ processingSummary }}</div></div></details>
      </section>
      <aside class="right-column"><div class="control-heading"><div><p class="section-kicker">CAMERA CONTROLS</p><h2>拍摄控制</h2></div><span>EOS / 700D</span></div><section class="capture-action panel"><div class="capture-modes"><button :class="{selected: captureMode === 'original'}" @click="selectCaptureMode('original')">普通拍摄</button><button :class="{selected: captureMode === 'wysiwyg'}" @click="selectCaptureMode('wysiwyg')">所见即所得</button></div><button class="capture-button" :disabled="captureBusy" @click="openCaptureDialog">◉ <span>拍摄</span></button><small>↓ {{ captureMode === 'wysiwyg' ? '全分辨率原片处理后另存 JPEG' : '拍摄前选择照片保存位置' }}</small><pre>{{ captureResult }}</pre></section><section class="panel control-card"><div class="card-heading"><div><p class="section-kicker">EXPOSURE</p><h3>拍摄参数</h3></div><span>自动写入</span></div><div class="form"><label v-for="(setting, key) in cameraSettings" :key="key">{{ key === 'shutter' ? '快门' : key === 'iso' ? 'ISO' : key === 'aperture' ? '光圈' : '曝光补偿' }}<select :value="setting.value" @change="writeCameraSetting(key, $event.target.value)"><option v-for="choice in setting.choices" :key="choice" :value="choice">{{ choice }}</option></select></label></div></section><section class="panel control-card"><div class="card-heading"><div><p class="section-kicker">FOCUS</p><h3>对焦控制</h3></div><span>自动写入</span></div><div class="form"><label v-for="(setting, key) in focusSettings" :key="key">{{ key === 'focusMode' ? '对焦模式' : key === 'autofocus' ? '自动对焦' : '手动驱动' }}<select :value="setting.value" @change="writeFocusSetting(key, $event.target.value)"><option v-for="choice in setting.choices" :key="choice" :value="choice">{{ choice }}</option></select></label></div></section></aside>
    </div>
    <div v-if="captureDialogOpen" class="capture-dialog-backdrop" @click.self="closeCaptureDialog" @keydown.esc.window="closeCaptureDialog">
      <section class="capture-dialog panel" role="dialog" aria-modal="true" aria-labelledby="capture-dialog-title">
        <div class="capture-dialog-heading"><div><p class="section-kicker">SAVE PHOTO</p><h2 id="capture-dialog-title">选择照片保存位置</h2></div><button class="button quiet" :disabled="captureBusy" aria-label="关闭" @click="closeCaptureDialog">✕</button></div>
        <p class="capture-dialog-copy">拍摄完成后，相机原片会传输到所选文件夹。</p>
        <div class="directory-picker"><span class="directory-path">{{ captureDirectory || '请选择文件夹' }}</span><button class="button secondary" :disabled="captureBusy" @click="browseCaptureDirectory">选择文件夹…</button></div>
        <label class="remember-directory"><input v-model="rememberCaptureDirectory" type="checkbox" :disabled="captureBusy"><span><b>将此位置设为默认保存地址</b><small>勾选后会记住此文件夹，后续打开对话框时自动选中。</small></span></label>
        <p v-if="captureDialogError" class="capture-dialog-error" role="alert">{{ captureDialogError }}</p>
        <div v-if="captureBusy" class="capture-progress"><span class="orbit"></span><span>正在拍摄并传输照片…</span></div>
        <div class="capture-dialog-actions"><button class="button quiet" :disabled="captureBusy" @click="closeCaptureDialog">取消</button><button class="capture-confirm" :disabled="!captureDirectory || captureBusy" @click="captureSelectedDirectory">{{ captureBusy ? '拍摄中…' : '确认并拍摄' }}</button></div>
      </section>
    </div>
  </main>
</template>
