# Electron + Vue 3 + FastAPI 重构分支

本分支 `refactor/electron-fastapi-vue3` 用于分阶段重构桌面应用。原有 `server.js`、`public/` 与 `src/` 暂时保留，便于行为对照和兼容性测试。

## 架构

- `frontend/`：Vue 3 + Vite 界面，使用原生 MJPEG、HTTP API 与 WebSocket。
- `backend/app/`：FastAPI 服务、API 路由、模拟相机、处理与取色逻辑。
- `electron/`：桌面窗口和 FastAPI sidecar 生命周期管理。
- `backend/tests/`：离线 FastAPI API、处理和模拟拍摄测试。
- `test/coordinates.test.mjs` 与 `test/electron-vue-contract.test.cjs`：前端坐标及 Electron 集成契约测试。

## 离线开发

```sh
npm ci
python3 -m venv backend/.venv
backend/.venv/bin/pip install -r backend/requirements-dev.txt
npm run build:frontend
npm run test:python
node --test
```

运行开发版桌面窗口前，另开终端启动 FastAPI，并设置开发环境使用模拟相机：

```sh
EOS_CAMERA_BACKEND=mock backend/.venv/bin/python -m uvicorn backend.app.main:app --host 127.0.0.1 --port 8787
npm run desktop
```

也可以只运行前端热更新服务器：`npm run dev:frontend`。桌面窗口开发模式会启动 FastAPI sidecar，前端连接本机 8787 端口。

默认使用 `MockCamera`，它生成持续变化的合成画面、支持参数写入和 JPEG 模拟拍摄，无需 EOS 700D。它用于 UI、处理逻辑和 API 回归，不代表相机硬件兼容性通过。连接真实相机时设置 `EOS_CAMERA_BACKEND=gphoto2`。真实 gphoto2 设备和平台权限仍须单独验证。

## 跨平台打包状态

Electron Builder 已定义 macOS DMG/ZIP、Windows NSIS/portable、Linux AppImage/deb 目标。FastAPI 使用 PyInstaller onedir sidecar。运行 `scripts/build-backend.sh` 后再执行 `npm run package:desktop` 可构建当前系统产物。

本阶段的真实相机适配和 Windows/Linux USB 验证仍未完成。`GphotoCamera` 使用 gphoto2 CLI 的持续 `--capture-movie` MJPEG 输出，设置和拍摄时暂停预览以释放 PTP，再恢复预览。性能、PTP 争用与不同 EOS 固件必须在连接相机时验证。RAW 所见即所得处理使用 rawpy/LibRaw，并须在各平台用 CR2 样本验证解码和色彩结果。不要把模拟测试通过表述成实机通过。

CI 在 Windows 上跳过旧版 Node 服务中依赖 POSIX shebang 的 gphoto2 子进程夹具。新版 FastAPI 模拟相机测试仍会在 Windows 执行。跨平台 gphoto2 连接和安装包构建尚未纳入这一阶段的 CI。

macOS 的 gphoto2 bundle 脚本会保留 Homebrew dylib 的链接名，为重定位后的 Mach-O 文件生成 ad-hoc 签名，并验证所有 `@rpath` 依赖都随包提供。当前 Mac 上的 EOS 700D 已通过打包版 gphoto2 枚举和 Live View 帧验证。
