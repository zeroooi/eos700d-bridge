'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const app = fs.readFileSync(path.join(root, 'frontend/src/App.vue'), 'utf8');
const electron = fs.readFileSync(path.join(root, 'electron/main.cjs'), 'utf8');
const vite = fs.readFileSync(path.join(root, 'frontend/vite.config.js'), 'utf8');
const gphotoBundler = fs.readFileSync(path.join(root, 'scripts/bundle-gphoto-dependencies.py'), 'utf8');
const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const preload = fs.readFileSync(path.join(root, 'electron/preload.cjs'), 'utf8');
const styles = fs.readFileSync(path.join(root, 'frontend/src/style.css'), 'utf8');

test('Vue 3 frontend exposes camera controls and standard stream integrations', () => {
  assert.match(app, /createApp|<template>/);
  assert.match(app, /stream\.mjpg/);
  assert.match(app, /WebSocket/);
  assert.match(app, /api\/camera\/capture/);
  assert.match(app, /api\/sample/);
});

test('Electron launches and shuts down the FastAPI sidecar', () => {
  assert.match(electron, /uvicorn/);
  assert.match(electron, /backendProcess\.kill/);
  assert.match(electron, /api\/health/);
  assert.equal(packageJson.main, 'electron/main.cjs');
  assert.ok(packageJson.devDependencies.electron);
  assert.ok(packageJson.devDependencies.vue);
});

test('Vite uses relative asset paths so the packaged file URL can load Vue', () => {
  assert.match(vite, /base:\s*['"]\.\/['"]/);
});

test('gphoto bundle preserves Homebrew dylib aliases and signs relocated Mach-O files', () => {
  assert.match(gphotoBundler, /load_name\s*=\s*requested_path\.name/);
  assert.match(gphotoBundler, /Unbundled @rpath dependency/);
  assert.match(gphotoBundler, /codesign.*--sign.*-/);
});

test('Electron provides the native capture directory chooser to Vue securely', () => {
  assert.match(electron, /capture:choose-directory/);
  assert.match(electron, /preload:\s*path\.join\(__dirname, 'preload\.cjs'\)/);
  assert.match(preload, /contextBridge\.exposeInMainWorld\('eosBridge'/);
  assert.match(preload, /ipcRenderer\.invoke\('capture:choose-directory'/);
  assert.match(app, /选择照片保存位置/);
  assert.match(app, /captureDialogError/);
  assert.match(app, /rememberDirectory:\s*rememberCaptureDirectory\.value/);
});

test('macOS uses native hiddenInset titlebar with an equal traffic-light inset and draggable topbar', () => {
  assert.match(electron, /process\.platform === 'darwin'[\s\S]*titleBarStyle:\s*'hiddenInset'/);
  assert.match(electron, /trafficLightPosition:\s*\{\s*x:\s*18,\s*y:\s*18\s*\}/);
  assert.doesNotMatch(electron, /frame:\s*false/);
  assert.match(preload, /platform:\s*process\.platform/);
  assert.match(app, /macOSHiddenTitlebar/);
  assert.match(styles, /\.shell\.macos-hidden-titlebar \.topbar\{[^}]*-webkit-app-region:drag/);
  assert.match(styles, /\.shell\.macos-hidden-titlebar \.topbar button[^{}]*\{[^}]*-webkit-app-region:no-drag/);
});
