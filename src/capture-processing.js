'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');

const RENDER_SOURCE = path.join(__dirname, '../scripts/render-photo.swift');
const BUNDLED_RENDERER = path.join(__dirname, '../bin/render-photo');
const RAW_EXTENSIONS = new Set(['.cr2', '.cr3', '.crw', '.dng', '.nef', '.arw', '.raf', '.orf', '.rw2']);
const RASTER_EXTENSIONS = new Set(['.jpg', '.jpeg', '.tif', '.tiff', '.png', '.heic', '.heif']);
const CHANNELS = ['r', 'g', 'b'];
let compiledRenderer;

function renderConfiguration(processing = {}) {
  const identity = Array.from({ length: 256 }, (_, value) => value);
  const enabled = Boolean(processing.curveEnabled);
  let channels = processing.toneCurve?.lut;
  if (Array.isArray(channels)) channels = Object.fromEntries(CHANNELS.map((channel, index) => [channel, channels[index]]));
  const lut = {};
  const curveMode = processing.curveMode === 'luminance' ? 'luminance' : 'rgb';
  const sharedValues = enabled && curveMode === 'luminance'
    ? processing.toneCurve?.luminanceLut ?? channels?.r
    : identity;
  if (enabled && curveMode === 'luminance') {
    if ((!Array.isArray(sharedValues) && !ArrayBuffer.isView(sharedValues)) || sharedValues.length !== 256) {
      throw new Error('Enabled shared tone curve must contain a 256-entry lookup table');
    }
    const sharedLut = Array.from(sharedValues, value => {
      if (!Number.isInteger(value) || value < 0 || value > 255) throw new Error('Tone curve values must be integers between 0 and 255');
      return value;
    });
    for (const channel of CHANNELS) lut[channel] = sharedLut;
  } else {
    for (const channel of CHANNELS) {
      const values = enabled ? channels?.[channel] : identity;
      if ((!Array.isArray(values) && !ArrayBuffer.isView(values)) || values.length !== 256) {
        throw new Error('Enabled tone curve must contain 256-entry R, G and B lookup tables');
      }
      lut[channel] = Array.from(values, value => {
        if (!Number.isInteger(value) || value < 0 || value > 255) throw new Error('Tone curve values must be integers between 0 and 255');
        return value;
      });
    }
  }
  const curveHasEffect = enabled && CHANNELS.some(channel => lut[channel].some((value, input) => value !== input));
  return {
    invert: Boolean(processing.invert),
    curveEnabled: enabled,
    curveMode,
    hasPhotoEffects: Boolean(processing.invert || curveHasEffect),
    lut,
    quality: 0.96,
  };
}

function selectCaptureSources(files) {
  if (!Array.isArray(files) || !files.length) throw new Error('No captured source files were provided');
  const unique = [...new Set(files)];
  for (const file of unique) {
    if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('Captured source files must use absolute paths');
    if (!RAW_EXTENSIONS.has(path.extname(file).toLowerCase()) && !RASTER_EXTENSIONS.has(path.extname(file).toLowerCase())) {
      throw new Error(`Unsupported captured image format: ${path.extname(file) || '(no extension)'}`);
    }
  }
  // The files argument represents one camera capture. In RAW+JPEG mode both
  // belong to the same exposure, so the RAW source is the one developed.
  const raw = unique.filter(file => RAW_EXTENSIONS.has(path.extname(file).toLowerCase()));
  return raw.length ? raw : unique;
}

function runCommand(executable, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', chunk => { stdout = (stdout + chunk.toString()).slice(-32000); });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-32000); });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => {
      clearTimeout(timer);
      if (timedOut) return reject(new Error('Full-resolution photo processing timed out'));
      if (code !== 0) return reject(new Error(stderr.trim() || `Photo renderer exited with code ${code}`));
      resolve({ stdout, stderr });
    });
  });
}

async function getRenderer() {
  if (process.platform !== 'darwin') throw new Error('Full-resolution RAW photo processing currently requires macOS ImageIO');
  for (const candidate of [process.env.EOS_RENDERER_BIN, BUNDLED_RENDERER].filter(Boolean)) {
    try {
      await fs.access(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  if (!compiledRenderer) {
    compiledRenderer = (async () => {
      const source = await fs.readFile(RENDER_SOURCE);
      const hash = createHash('sha256').update(source).update(process.arch).update(os.release()).digest('hex').slice(0, 20);
      const cache = path.join(os.tmpdir(), `eos700d-photo-renderer-${process.getuid?.() ?? 'local'}`);
      await fs.mkdir(cache, { recursive: true, mode: 0o700 });
      const executable = path.join(cache, `render-photo-${hash}`);
      try { await fs.access(executable, fs.constants.X_OK); return executable; } catch {}
      const temporary = `${executable}-${randomUUID()}.tmp`;
      try {
        await runCommand('/usr/bin/swiftc', ['-O', RENDER_SOURCE, '-o', temporary], 180000);
        await fs.chmod(temporary, 0o700);
        await fs.rename(temporary, executable);
        return executable;
      } finally { await fs.rm(temporary, { force: true }); }
    })().catch(error => { compiledRenderer = undefined; throw error; });
  }
  return compiledRenderer;
}

async function reserveOutput(source) {
  const directory = path.dirname(source);
  const stem = path.basename(source, path.extname(source));
  for (let index = 1; index < 10000; index += 1) {
    const suffix = index === 1 ? '' : `_${index}`;
    const output = path.join(directory, `${stem}_processed${suffix}.jpg`);
    try {
      const handle = await fs.open(output, 'wx', 0o600);
      await handle.close();
      return output;
    } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  throw new Error('Could not allocate a unique processed image filename');
}

/**
 * Develop the full-resolution source files from one camera capture. RAW wins
 * over accompanying JPEG. Originals are preserved and processed JPEG companion
 * files are created beside them. Focus-peaking fields are intentionally ignored.
 */
async function processCapturedFiles(files, processing = {}, previewReference = null) {
  const sourceFiles = selectCaptureSources(files);
  const config = renderConfiguration(processing);
  for (const source of sourceFiles) {
    const stat = await fs.stat(source);
    if (!stat.isFile() || !stat.size) throw new Error(`Captured image is empty or not a file: ${source}`);
  }
  const renderer = await getRenderer();
  const working = await fs.mkdtemp(path.join(os.tmpdir(), 'eos700d-photo-job-'));
  const configFile = path.join(working, 'processing.json');
  const referenceFile = Buffer.isBuffer(previewReference) && previewReference.length
    ? path.join(working, 'preview-reference.jpg') : null;
  const results = [];
  await fs.writeFile(configFile, JSON.stringify(config), { mode: 0o600 });
  if (referenceFile) await fs.writeFile(referenceFile, previewReference, { mode: 0o600 });
  try {
    for (const source of sourceFiles) {
      const output = await reserveOutput(source);
      const intermediate = path.join(working, `${randomUUID()}.jpg`);
      try {
        const args = [source, configFile, intermediate];
        if (referenceFile) args.push(referenceFile);
        const result = await runCommand(renderer, args, 120000);
        const details = JSON.parse(result.stdout.trim());
        // copyFile works even if the Downloads folder is on a different volume.
        await fs.copyFile(intermediate, output);
        results.push({ ...details, source, output });
      } catch (error) {
        await fs.rm(output, { force: true });
        throw error;
      }
    }
    return {
      files: results.map(result => result.output),
      sourceFiles,
      images: results,
      warnings: [
        ...(sourceFiles.some(source => RAW_EXTENSIONS.has(path.extname(source).toLowerCase()))
          ? ['RAW originals are preserved. Processed images are full-resolution sRGB JPEG developments using macOS ImageIO.'] : []),
        ...(config.hasPhotoEffects && !referenceFile
          ? ['拍摄时没有可用的实时预览帧，照片已直接使用保存的处理设置。'] : []),
        ...(config.hasPhotoEffects && referenceFile
          && results.some(result => !result.previewHistogramMatched)
          ? ['无法匹配实时预览色调分布，照片已直接使用保存的处理设置。'] : []),
      ],
    };
  } finally { await fs.rm(working, { recursive: true, force: true }); }
}

module.exports = { processCapturedFiles, renderConfiguration, selectCaptureSources };
