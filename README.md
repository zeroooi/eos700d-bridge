# EOS 700D Bridge

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](https://github.com/the-shop/mitnc/blob/v1.0/LICENSE)

在 macOS 上通过 gphoto2 将 Canon EOS 700D 的 USB Live View 转为 MJPEG 和 WebSocket 视频流，提供拍摄、参数控制、区域取色、反相、校正曲线与峰值对焦。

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

目前 Release 安装包面向 **Apple Silicon Mac（M1、M2、M3、M4）**。安装包自带 Node.js、相机后端所需动态库和照片渲染器，无需安装 Node.js、npm、Homebrew、Xcode 或使用终端。

1. 前往本项目的 [Releases](https://github.com/zeroooi/eos700d-bridge/releases)，下载最新版本的 `EOS700DBridge-…-macos-arm64.zip`。
2. 在 Finder 的「下载」中双击 ZIP 解压，再双击解压目录里的 **EOS 700D Bridge.command**。
3. 首次启动若 macOS 提示无法验证开发者，在 Finder 中按住 Control 点按该文件，选择「打开」，并在系统提示中再次选择「打开」。项目当前没有 Apple Developer ID 签名。
4. 在浏览器打开 <http://127.0.0.1:8787/>。保持弹出的终端窗口运行即可使用。关闭终端窗口会停止服务。

先连接并开启 EOS 700D，再启动程序。相机没连接时程序仍会启动并每 3 秒尝试重连。连接相机前先退出 EOS Utility 2、照片导入工具和其他可能独占相机 USB/PTP 的程序。桌面版点击「拍摄」后可选择保存文件夹，初始位置为当前用户的「下载」文件夹。勾选「将此位置设为默认保存地址」后，下一次拍摄会沿用该位置。

网页服务默认只监听本机 `127.0.0.1`，不会自动向局域网或互联网开放。移除软件时退出终端并删除解压后的目录即可。运行期间创建的 `.runtime/processing.json` 保存在该目录中，删除目录也会移除本项目保存的曲线与开关设置。

## 页面截图

![EOS 700D Bridge 控制页面](docs/images/interface.png)

图中为实时取景中断时的页面状态。相机已连接时，左侧预览区会显示实时画面；右侧提供拍摄模式、曝光参数和对焦控制。截图不包含真实拍摄内容。

## 从源码开发

当前分支开始迁移到 Electron + Vue 3 + FastAPI。Node.js 22、npm 和 Python 3.12 或更高版本用于开发，FastAPI sidecar 默认运行模拟相机，因此 UI 和接口可以离线开发。详细架构、测试方法和实机验证边界见 [重构开发说明](docs/REFACTOR.md)。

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

重构期间新旧实现并存。发版前需完成真实 EOS 700D 的 macOS 回归，以及 Windows/Linux 原生 gphoto2 依赖构建和设备验证。

## 构建与发布

本分支使用 Electron Builder 打包桌面应用。macOS 需要 Xcode Command Line Tools 和用于收集 gphoto2 动态库的 Homebrew 依赖。Windows 与 Linux 还需要各自平台的 gphoto2 bundle，并通过 `GPHOTO2_DIST` 指定。

```bash
brew install gettext libtool libexif libusb jpeg-turbo
npm ci
python3 -m venv backend/.venv
backend/.venv/bin/pip install -r backend/requirements-dev.txt
npm test
npm run package:desktop
```

构建脚本先生成 Vue 静态资源和 PyInstaller FastAPI sidecar，启动 sidecar 运行模拟相机冒烟测试，再将 Electron 和原生依赖封装为当前系统的安装包。Electron Builder 配置了 macOS DMG/ZIP、Windows NSIS/portable 和 Linux AppImage/deb 目标。

GitHub Actions 在 macOS、Windows、Linux runner 上运行无硬件测试和前端构建。目前该 CI 还没有发布跨平台安装包；Windows/Linux 上的 gphoto2 发行包和 EOS 700D 硬件兼容性仍需补齐。当前 GitHub Release `v0.1.1` 仍是旧版 macOS Node.js Web 服务包。

## 故障排查

- **页面显示正在重连**：确认相机已开机、电量充足、USB 数据线可用，并退出 EOS Utility 2、图像捕捉或相机网络摄像头扩展等占用程序。重连由服务自动重试。
- **双击启动后终端立即退出**：从 Finder 右键（或 Control 点按）启动文件选择「打开」，查看终端输出中的缺失依赖或端口错误。Release 包不需要单独安装 Node 或 Swift。
- **8787 端口被占用**：关闭旧的 EOS 700D Bridge 终端窗口。源码开发时也可设置 `PORT=8788 ./start.sh`，然后访问对应端口。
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

取样点、处理开关与拍摄模式保存在子项目的 `.runtime/processing.json`。页面刷新、相机断开或服务重启都不会清除。通过 `EOS_SETTINGS_FILE` 可指定独立设置文件。保存采用临时文件与原子重命名，设置损坏时启动会报警并保留原文件。

## 两种拍摄模式

- **普通拍摄** 按相机当前 RAW、JPEG 或 RAW+JPEG 设置，将原片下载到所选目录。桌面版先检查目录能否写入，再触发快门。所有返回的照片均通过传输长度和落盘大小校验后，才删除对应的卡内副本。
- **所见即所得** 先完成同样的原始文件下载，再对下载的全分辨率文件应用拍摄瞬间启用的反相和校正曲线，另存 `*_processed.jpg`。峰值对焦、取色框和界面提示均不写入照片。

处理顺序为原片显影 → 可用时匹配实时预览的 RGB 直方图 → 可选反相 → 应用预览生成的同一份曲线 LUT。实时预览随后再叠加峰值对焦。拍摄开始时会固定一份处理配置，拍摄期间更改预览不会改变正在处理的照片。

RAW+JPEG 时优先显影 CR2，只生成一张处理图。RAW 始终作为原片保留，处理结果是全分辨率、8-bit sRGB、高质量 JPEG，不把处理后的像素写回 CR2。目标文件已存在时会自动追加编号。元数据与 EXIF 方向尽量保留，不重复旋转图像。解码或处理失败时，原始文件仍保留，接口会报告原始文件路径。

实时预览来自相机已处理的 MJPEG。CR2 由 macOS ImageIO 全分辨率显影。所见即所得拍摄会读取快门触发前的实时帧，只用于校准两条显影管线的 RGB 分布，然后直接应用预览保存的同一份反相设置和曲线 LUT。最终像素仍来自下载的 CR2，不使用预览截图。不同 RAW 显影和实时预览之间的局部色彩、裁切仍可能有差异。

通过 `EOS_DOWNLOAD_DIR` 可以更换下载目录。

## 控制与取色

拍摄参数与对焦控件显示相机返回的完整固定选项列表。选择后自动写入，不需要手动提交。当前实时取景由独立 gphoto2 进程占用 PTP，参数写入和拍摄需要短暂释放取景会话，操作结束后自动恢复。

处理开关立即生效。峰值阈值与强度在按 Enter 或离开输入框时提交。「添加区域」支持在画面上拖出浅色虚线矩形，每 200 ms 更新平均 RGB、HEX、HSV，坐标自动适配缩放与留边。

EOS 700D 的 M 模式不提供曝光补偿，因此可能只返回 0。静态拍摄补偿最高 ±5 EV，原生步进为 1/3 EV，页面按相机实际返回值展示。参见 [Canon EOS 700D 曝光补偿说明](https://support.usa.canon.com/kb/s/article/ART140301)。光圈取决于当前镜头与模式。

## 对外接口

所有处理开关、曲线取样与重置、拍摄模式都可通过 HTTP 操作。视频和取色亦支持 WebSocket。

| 接口 | 作用 |
| --- | --- |
| `GET /api/capabilities` | 读取能力，不访问相机 |
| `GET /api/status` | 流状态、处理配置、拍摄模式与拍摄忙状态 |
| `GET /stream.mjpg` | 处理后的标准 multipart MJPEG |
| `GET /snapshot.jpg` | 最近一帧显示 JPEG，含已启用的峰值叠层 |
| `GET /api/processing` | 读取处理配置、曲线取样点、RGB LUT 和曲线模式 |
| `POST /api/processing` | 局部更新 `invert`、`curveEnabled`、`curveMode`、`focusPeaking`、`focusThreshold`、`focusStrength` |
| `POST /api/curve/sample` | `{ "target":"black", "x":100, "y":100, "width":5, "height":5 }`，target 可为 black、gray、white |
| `POST /api/curve/reset` | 清空三点、曲线并停用曲线，保留反相与峰值设置 |
| `GET /api/capture-mode` | 返回 `{ "captureMode":"original" }` 或 wysiwyg |
| `POST /api/capture-mode` | `{ "mode":"original" }` 或 `{ "mode":"wysiwyg" }`，持久保存 |
| `GET /api/sample?x=10&y=20&width=8&height=8` | 当前处理后、无峰值叠层的区域平均颜色 |
| `GET /api/sample?source=precurve&x=10&y=20` | 曲线吸管输入，可选反相后且曲线前 |
| `GET /api/sample?source=raw&x=10&y=20` | 原始解码预览颜色，无任何处理 |
| `GET /api/camera/settings` | 读取快门、ISO、光圈、曝光补偿及相机选项 |
| `POST /api/camera/settings` | 例如 `{ "shutter":"1/125", "iso":"400", "aperture":"5.6" }` |
| `GET /api/camera/focus` | 读取对焦模式、自动对焦与手动步进选项 |
| `POST /api/camera/focus` | 更新对焦选项，或 `{ "autofocusDrive":true }` 驱动自动对焦 |
| `GET /api/camera/config/keys` | 列出 gphoto2 配置键 |
| `GET /api/camera/config?key=/main/capturesettings/iso` | 读取指定配置 |
| `POST /api/camera/config` | `{ "key":"/main/capturesettings/iso", "value":"400" }` |
| `POST /api/camera/capture` | 可传 `{ "mode":"wysiwyg" }`，省略 mode 使用保存值 |
| `POST /api/camera/trigger` | 仅触发快门，不下载或处理文件 |
| `POST /api/stream/start` / `POST /api/stream/stop` | 启停实时取景 |
| `WS /ws` | 状态、JPEG 帧、取色及处理开关 |

`POST /api/processing` 也支持直接传 `curvePoints` 对象，black、gray、white 三个键均可独立省略或设为 `{r,g,b}`，适合外部组件导入部分校准。`curveMode` 可取 `rgb` 或 `luminance`，其中 `luminance` 是既有接口枚举，实际处理为 RGB 同步共享 LUT。曲线开关可在尚无取样点时启用，此时为恒等映射。一个或多个吸管都能独立生成曲线，LUT 由服务生成。局部更改处理开关不会清除已有曲线。

拍摄成功响应中的 `files` 是原始文件，`processedFiles` 是处理 JPEG，`processing` 是拍摄时固定的配置。处理失败会返回 HTTP 502 与 `originalFiles`，避免把已下载照片误报为丢失。`POST /api/camera/capture` 的单次 mode 参数只影响本次拍摄。

WebSocket 示例

```js
const socket = new WebSocket('ws://127.0.0.1:8787/ws');
socket.binaryType = 'arraybuffer';
socket.onopen = () => {
  socket.send(JSON.stringify({ type: 'subscribe', frames: true }));
  socket.send(JSON.stringify({ type: 'sample', x: 100, y: 80, width: 12, height: 12 }));
  socket.send(JSON.stringify({ type: 'processing', invert: true, curveEnabled: false, focusPeaking: true }));
};
```

`frames:true` 收到的二进制消息为处理后的 JPEG。JSON 的 sample 默认是处理后颜色，可附 `source:"raw"` 或 `source:"precurve"`。曲线取样与拍摄模式使用上述 HTTP 接口。

## 测试与待验证

```bash
npm test
# 可选，用已有本地 CR2 做全分辨率离线测试
EOS_TEST_CR2=/absolute/path/photo.cr2 npm test
```

本轮开发使用合成帧、模拟相机命令和已有本地原片进行离线验证，不访问实体相机。真实相机重新连接后，仍需检查以下项目。

- 在实际负片画面上取黑、灰、白，检查预览与取色，并验证重置。
- 分别使用 RAW、JPEG、RAW+JPEG 实拍，核对下载、相机端删除、处理图尺寸和方向。
- 比较相机 MJPEG 预览与 CR2 显影后的亮度、色彩差异。

桌面版已用 EOS 700D 卡内现有 CR2 验证下载。重新触发快门后的 RAW、JPEG、RAW+JPEG 传输和卡内清理仍需实拍复核。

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
