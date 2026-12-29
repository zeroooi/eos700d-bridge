# EOS 700D Bridge

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](https://github.com/the-shop/mitnc/blob/v1.0/LICENSE)

在 macOS 上通过 gphoto2 将 Canon EOS 700D 的 USB Live View 转为 MJPEG 视频流，通过 WebSocket 推送状态，提供拍摄、参数控制、区域取色、反相、校正曲线与峰值对焦。

## 目录

- [安装与快速使用](#安装与快速使用)
- [页面截图](#页面截图)
- [从源码开发](#从源码开发)
- [构建与发布](#构建与发布)
- [故障排查](#故障排查)
- [功能说明与校正曲线](#校正曲线)
- [对外接口](#对外接口)
- [许可证](#许可证)

## 安装与快速使用

**Apple Silicon Mac** 可以直接安装桌面版。应用内置 Electron、FastAPI 后端、gphoto2 和照片处理依赖。

1. 在 [最新 Release](https://github.com/zeroooi/eos700d-bridge/releases/latest) 下载 `EOS700DBridge-…-macos-arm64.dmg`。
2. 双击 DMG，把 **EOS 700D Bridge** 拖到「应用程序」。也可以下载同版本 ZIP，解压后把应用移到「应用程序」。
3. 从「应用程序」打开 **EOS 700D Bridge**。升级前请退出旧版，包括在终端中运行的旧 Web 服务。

发布包使用临时签名，未使用 Apple Developer ID 签名或经 Apple 公证。首次打开时 macOS 可能提示无法验证开发者。请确认下载来源，按需核对同名 `.sha256` 文件。

先连接并开启 EOS 700D，再启动程序。相机没连接时程序仍会启动并每 3 秒尝试重连。连接相机前先退出 EOS Utility 2、照片导入工具和其他可能独占相机 USB/PTP 的程序。桌面版点击「拍摄」后可选择保存文件夹，初始位置为当前用户的「下载」文件夹。勾选「将此位置设为默认保存地址」后，下一次拍摄会沿用该位置。

桌面应用启动后，接口默认监听本机 `127.0.0.1:8787`。使用 ⌘Q 退出应用时，内置服务随之停止。

## 页面截图

![EOS 700D Bridge 控制页面](docs/images/interface.png)

图中为实时取景中断时的页面状态。相机已连接时，左侧预览区会显示实时画面；右侧提供拍摄模式、曝光参数和对焦控制。截图不包含真实拍摄内容。

## 从源码开发

桌面版采用 Electron + Vue 3 + FastAPI。Node.js 22、npm 和 Python 3.12 或更高版本用于开发，FastAPI sidecar 默认运行模拟相机，因此 UI 和接口可以离线开发。详细架构、测试方法和实机验证边界见 [重构开发说明](docs/REFACTOR.md)。

```bash
npm ci
python3 -m venv backend/.venv
backend/.venv/bin/pip install -r backend/requirements-dev.txt
EOS_CAMERA_BACKEND=mock npm start
```

`npm start` 会构建 Vue 前端并启动 Electron 桌面窗口，Electron 再启动本机 FastAPI 服务。开发时也可运行 `npm run dev:frontend` 使用 Vite 热更新。测试命令为 `npm test`，会运行现有 Node 测试和模拟相机 FastAPI 测试。

兼容旧版浏览器服务的脚本仍保留为 `./start.sh`，它启动原有 Node.js HTTP 服务。新桌面应用的前端和 API 实现位于 `frontend/` 与 `backend/`。

项目结构

```text
frontend/                 Vue 3 + Vite 桌面前端
electron/                 Electron 主进程和 FastAPI 生命周期
backend/app/              FastAPI、相机适配器和处理逻辑
backend/tests/            FastAPI 与模拟相机离线测试
scripts/                  sidecar 构建、打包和冒烟测试
test/                     Node、前端契约和画面坐标测试
public/、src/、server.js   旧版 Web 服务，重构期间保留作对照
```

桌面版已在 Apple Silicon Mac 上使用 EOS 700D 实拍验证。Windows 和 Linux 运行离线测试，尚未提供对应的原生相机依赖和安装包。

## 构建与发布

使用 electron-builder 打包桌面应用。macOS 需要 Xcode Command Line Tools 和用于收集 gphoto2 动态库的 Homebrew 依赖。Windows 与 Linux 还需要各自平台的 gphoto2 bundle，并通过 `GPHOTO2_DIST` 指定。

```bash
brew install gettext libtool libexif libusb jpeg-turbo
npm ci
python3 -m venv backend/.venv
backend/.venv/bin/pip install -r backend/requirements-dev.txt
npm test
npm run package:desktop -- --mac --arm64 --publish never -c.mac.identity=- -c.mac.hardenedRuntime=false
bash scripts/verify-macos-package.sh
```

构建脚本生成 Vue 静态资源、PyInstaller 后端和原生相机依赖。校验脚本检查应用签名、机型支持、模拟相机取景与拍摄、DMG 和 ZIP 完整性，并将安装包及校验文件输出到 `release-build/artifacts/`。

[GitHub Actions](https://github.com/zeroooi/eos700d-bridge/actions/workflows/ci-release.yml) 在 macOS、Windows 和 Linux 上执行离线测试。推送到 `master` 会额外构建 macOS 安装包，可从对应运行记录下载。发布时先确认主分支构建通过，再推送与 `package.json` 版本一致的 `vX.Y.Z` 标签。标签构建全部通过后，工作流校验 SHA-256 并创建新的 GitHub Release。

## 故障排查

- **页面显示正在重连**：确认相机已开机、电量充足、USB 数据线可用，并退出 EOS Utility 2、图像捕捉或相机网络摄像头扩展等占用程序。重连由服务自动重试。
- **8787 端口被占用** 请退出旧版服务或重复启动的应用，再重新打开桌面版。
- **拍摄参数列表有限或曝光补偿不可选**：相机选项由当前曝光模式、镜头和机身状态决定。切换相机模式后点拍摄参数区的刷新按钮。
- **RAW 文件无法处理**：确保原始文件仍在下载目录，使用 macOS 支持的 CR2/CR3 格式并检查磁盘空间。原始文件会保留，失败时接口返回原片路径。

## 校正曲线

负片处理模式已移除，改为可保存的校正曲线，黑、灰、白吸管点位均为可选。曲线工具提供 RGB 分通道模式与 RGB 同步模式。

1. 翻拍负片时先开启「反相模式」。
2. 展开「实时预览处理」，依次选择「黑场」「灰场」「白场」吸管，并点击画面中的对应参考区域。每次取以点击位置为中心的 5 × 5 像素平均值。
3. 每个吸管都是可选的，设置任意一个或多个点都会立即参与校正。黑点、灰点、白点分别对应 0、128、255。RGB 分通道模式为每个通道独立生成曲线。RGB 同步模式根据参考点的 Rec.709 亮度值生成一条曲线，并将其分别应用到 R、G、B。没有设置点时曲线保持恒等映射，不改变画面。
4. 关闭曲线开关会暂时停用，取样点和曲线仍保留。「重置」才会清除曲线。

RGB 分通道模式分别建立 R、G、B 三条曲线。RGB 同步模式根据参考点的 Rec.709 加权亮度建立一条共享 LUT，再分别执行 `R → LUT[R]`、`G → LUT[G]`、`B → LUT[B]`。RGB 三通道使用完全相同的映射曲线，不会分开生成曲线，也不会按像素亮度计算偏移。两种模式都使用单调分段三次 Hermite 插值，黑灰白之间平滑且不出现反向过冲。没有复刻 Adobe 的专有插值、色彩管理或 RAW 显影引擎，因此不承诺与 Photoshop 逐像素相同。吸管的默认目标值参考 [Adobe 的色阶与曲线吸管说明](https://helpx.adobe.com/photoshop/desktop/adjust-color/color-corrections/adjust-color-tone-levels-curves-eyedroppers.html)。

已设置的参考点按黑、灰、白目标顺序保持单调。重合且目标不同、或次序相反的取样会被拒绝，已有曲线保持不变。吸管读取可选反相之后、现有曲线之前的输入，不会受已保存曲线或峰值红线干扰。区域取色读取曲线处理之后的颜色，始终排除峰值红线。建议在同一反相状态下完成一组取样。

桌面版在 `~/Library/Application Support/eos700d-bridge/processing.json` 中保存处理配置和拍摄模式。页面刷新、相机断开或服务重启都不会清除。独立运行后端时可通过 `EOS_SETTINGS_FILE` 指定设置文件。保存采用临时文件与原子重命名，设置损坏时启动会报警并保留原文件。

## 两种拍摄模式

- **普通拍摄** 按相机当前 RAW、JPEG 或 RAW+JPEG 设置，将原片下载到所选目录。桌面版先检查目录能否写入，再触发快门。所有返回的照片均通过传输长度和落盘大小校验后，才删除对应的卡内副本。
- **所见即所得** 先完成同样的原始文件下载，再对下载的全分辨率文件应用拍摄瞬间启用的反相和校正曲线，另存 `*_processed.jpg`。峰值对焦、取色框和界面提示均不写入照片。

桌面版使用 rawpy/LibRaw 显影 CR2，按顺序执行反相和校正曲线处理。RAW+JPEG 时优先处理 RAW，只生成一张处理图，保留原片。RAW 的处理结果为全分辨率 8-bit sRGB JPEG。目标已存在时会自动追加编号。

预览使用相机的 MJPEG 画面，最终输出使用下载的原片。两种显影方式在亮度、色彩和裁切上可能有差异。

## 控制与取色

拍摄参数与对焦控件显示相机返回的完整固定选项列表。选择后自动写入，不需要手动提交。当前实时取景由独立 gphoto2 进程占用 PTP，参数写入和拍摄需要短暂释放取景会话，操作结束后自动恢复。

处理开关立即生效。峰值阈值与强度在按 Enter 或离开输入框时提交。「添加区域」支持在画面上拖出浅色虚线矩形，每 200 ms 更新平均 RGB、HEX、HSV，坐标自动适配缩放与留边。

EOS 700D 的 M 模式不提供曝光补偿，因此可能只返回 0。静态拍摄补偿最高 ±5 EV，原生步进为 1/3 EV，页面按相机实际返回值展示。参见 [Canon EOS 700D 曝光补偿说明](https://support.usa.canon.com/kb/s/article/ART140301)。光圈取决于当前镜头与模式。

## 对外接口

以下接口适用于桌面版 FastAPI 服务。应用运行期间，可在 [本机交互文档](http://127.0.0.1:8787/docs) 查看请求格式。旧版 `./start.sh` 的 WebSocket 协议与桌面版不同。

| 接口 | 作用 |
| --- | --- |
| `GET /api/health`、`GET /api/status` | 服务健康、流状态与拍摄忙状态 |
| `POST /api/stream/start`、`POST /api/stream/stop` | 启停取景 |
| `GET /stream.mjpg` | 标准 multipart MJPEG，供外部组件显示 |
| `GET /api/processing`、`POST /api/processing` | 读取或更新反相、曲线、峰值对焦等配置 |
| `POST /api/curve/sample?target=black&x=100&y=100` | 黑、灰、白场取样，target 可为 black、gray、white |
| `POST /api/curve/reset` | 清空曲线取样并关闭曲线 |
| `GET /api/sample?x=10&y=20&width=8&height=8` | 处理后的区域平均颜色，排除峰值红线 |
| `GET /api/camera/settings`、`POST /api/camera/settings` | 读取拍摄参数或写入 `{"values":{"iso":"400"}}` |
| `GET /api/camera/focus`、`POST /api/camera/focus` | 读取对焦选项或通过 `values` 写入 |
| `GET /api/capture-mode`、`POST /api/capture-mode` | 读取或设置 `{"mode":"original"}` 或 `{"mode":"wysiwyg"}` |
| `GET /api/capture-directory` | 读取默认保存目录 |
| `POST /api/camera/capture` | 必填 `mode`，可传 `directory` 和 `rememberDirectory`。响应中的 `files` 是原片，`processedFiles` 是处理图 |
| `WS /ws` | 接收状态与处理配置变化的 JSON 通知 |

`POST /api/processing` 支持局部更新 `invert`、`curveEnabled`、`curveMode`、`curvePoints`、`focusPeaking`、`focusThreshold` 和 `focusStrength`。曲线模式 `rgb` 表示分通道，`luminance` 表示 RGB 同步共享 LUT。

## 测试与实机回归

```bash
npm test
# 可选，用已有本地 CR2 做全分辨率离线测试
EOS_TEST_CR2=/absolute/path/photo.cr2 npm test
```

CI 使用合成帧和模拟相机进行离线验证。每次修改相机传输或照片处理逻辑后，建议使用实体相机回归以下项目。

- 在实际负片画面上取黑、灰、白，检查预览与取色，并验证重置。
- 分别使用 RAW、JPEG、RAW+JPEG 实拍，核对下载、相机端删除、处理图尺寸和方向。
- 比较相机 MJPEG 预览与 CR2 显影后的亮度、色彩差异。

## 实现依据与限制

libgphoto2 官方支持表列出 EOS 700D 的 Image Capture、Trigger Capture、Liveview、Configuration。开源项目 dslr-usb-stream 和 v002 Camera-Live 也提供相关先例。本项目未修改或反编译 EOS Utility 2。

- [libgphoto2 支持设备](https://gphoto.sourceforge.io/proj/libgphoto2/support.php)
- [gPhoto 远程控制](https://gphoto.github.io/doc/remote/)
- [gphoto2](https://github.com/gphoto/gphoto2)
- [dslr-usb-stream](https://github.com/vtno/dslr-usb-stream)
- [v002 Camera-Live](https://github.com/v002/v002-Camera-Live/blob/master/CAMERAS.md)

USB Live View 的分辨率、帧率和延迟由相机决定。EOS Utility、照片导入或 macOS PTPCamera 可能占用设备。遇到设备占用时需退出冲突程序。服务面向可信本机应用，无鉴权，默认只监听 `127.0.0.1`，请勿直接暴露到公网。

## 许可证

本项目自有代码采用 [MIT + NO CLAUDE（MITNC-1.0）](LICENSE)。第三方组件继续使用各自上游许可证，详见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。
