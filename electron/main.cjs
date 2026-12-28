const { app, BrowserWindow, dialog, ipcMain } = require('electron');
const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const PORT = Number(process.env.EOS_BRIDGE_PORT || 8787);
let backendProcess;
let mainWindow;

ipcMain.handle('capture:choose-directory', async (event, requestedDefault) => {
  const candidate = typeof requestedDefault === 'string' && path.isAbsolute(requestedDefault)
    && fs.existsSync(requestedDefault) ? requestedDefault : app.getPath('downloads');
  const options = {
    title: '选择照片保存文件夹',
    buttonLabel: '选择此文件夹',
    defaultPath: candidate,
    properties: ['openDirectory', 'createDirectory'],
  };
  const owner = BrowserWindow.fromWebContents(event.sender) || mainWindow;
  const result = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
  return result.canceled || !result.filePaths.length ? null : result.filePaths[0];
});

function backendExecutable() {
  const root = app.isPackaged ? process.resourcesPath : path.join(__dirname, '..');
  if (process.platform === 'win32') return path.join(root, 'backend', 'dist', 'eos700d-backend', 'eos700d-backend.exe');
  return path.join(root, 'backend', 'dist', 'eos700d-backend', 'eos700d-backend');
}

function startBackend() {
  if (backendProcess && backendProcess.exitCode === null && !backendProcess.killed) return;
  const root = app.isPackaged ? process.resourcesPath : path.join(__dirname, '..');
  const env = {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: String(PORT),
    EOS_DOWNLOAD_DIR: app.getPath('downloads'),
    EOS_CAMERA_BACKEND: process.env.EOS_CAMERA_BACKEND || (app.isPackaged ? 'gphoto2' : 'mock'),
    EOS_SETTINGS_FILE: path.join(app.getPath('userData'), 'processing.json'),
    ...(app.isPackaged ? { GPHOTO2_BIN: path.join(process.resourcesPath, 'vendor', 'gphoto2', 'bin', process.platform === 'win32' ? 'gphoto2.exe' : 'gphoto2'), GPHOTO2_ROOT: path.join(process.resourcesPath, 'vendor', 'gphoto2') } : {}),
    GPHOTO2_BIN: app.isPackaged ? path.join(process.resourcesPath, 'vendor', 'gphoto2', 'bin', process.platform === 'win32' ? 'gphoto2.exe' : 'gphoto2') : process.env.GPHOTO2_BIN,
    GPHOTO2_ROOT: app.isPackaged ? path.join(process.resourcesPath, 'vendor', 'gphoto2') : process.env.GPHOTO2_ROOT,
  };
  if (app.isPackaged) {
    backendProcess = spawn(backendExecutable(), [], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  } else {
    const venvPython = process.platform === 'win32' ? path.join(root, 'backend', '.venv', 'Scripts', 'python.exe') : path.join(root, 'backend', '.venv', 'bin', 'python');
    backendProcess = spawn(process.env.PYTHON || (require('node:fs').existsSync(venvPython) ? venvPython : 'python3'), ['-m', 'uvicorn', 'backend.app.main:app', '--host', '127.0.0.1', '--port', String(PORT)], {
      cwd: path.join(__dirname, '..'), env, stdio: ['ignore', 'pipe', 'pipe'],
    });
  }
  backendProcess.stdout?.on('data', data => console.log(`[FastAPI] ${data}`.trim()));
  backendProcess.stderr?.on('data', data => console.error(`[FastAPI] ${data}`.trim()));
  backendProcess.on('error', error => console.error('FastAPI process error', error));
}

function waitForBackend(attempt = 0) {
  return new Promise((resolve, reject) => {
    const request = http.get(`http://127.0.0.1:${PORT}/api/health`, response => {
      response.resume();
      if (response.statusCode === 200) resolve();
      else reject(new Error(`FastAPI health check returned ${response.statusCode}`));
    });
    request.on('error', error => {
      if (attempt >= 60) reject(error);
      else setTimeout(() => waitForBackend(attempt + 1).then(resolve, reject), 150);
    });
    request.setTimeout(1000, () => request.destroy());
  });
}

async function createWindow() {
  startBackend();
  await waitForBackend();
  mainWindow = new BrowserWindow({
    width: 1480,
    height: 980,
    minWidth: 980,
    minHeight: 720,
    backgroundColor: '#050505',
    ...(process.platform === 'darwin' ? {
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 18, y: 18 },
    } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow.on('closed', () => { mainWindow = null; });
  await mainWindow.loadFile(path.join(__dirname, '..', 'frontend', 'dist', 'index.html'));
}

app.whenReady().then(createWindow).catch(error => { console.error(error); app.quit(); });
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('before-quit', () => { if (backendProcess && !backendProcess.killed) backendProcess.kill(); });
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
