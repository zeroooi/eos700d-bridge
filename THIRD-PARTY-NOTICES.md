# Third-party notices

EOS 700D Bridge's own source code is distributed under the custom MIT + NO CLAUDE License (MITNC-1.0) in `LICENSE`. This license does not replace or relicense the separate third-party components below. Their own licenses continue to apply to those components. Their source is available from the linked upstream projects and release archives.

| Component | License | Upstream source |
| --- | --- | --- |
| gphoto2 command-line program 2.5.32.1 (upstream 2.5.32) | GPL-2.0-or-later | [gphoto2 2.5.32 source archive](https://github.com/gphoto/gphoto2/releases/tag/v2.5.32) |
| libgphoto2 2.5.34.1 and libgphoto2_port 0.12.2 | LGPL-2.1-or-later | [libgphoto2 2.5.34 source archive](https://github.com/gphoto/libgphoto2/releases/tag/v2.5.34) |
| libusb | LGPL-2.1-or-later | [libusb source](https://github.com/libusb/libusb) |
| libexif | LGPL-2.1-or-later | [libexif source](https://github.com/libexif/libexif) |
| GNU gettext `libintl` | LGPL-2.1-or-later for the bundled library | [GNU gettext source](https://ftp.gnu.org/gnu/gettext/) |
| GNU libtool `libltdl` | LGPL-2.1-or-later for the bundled library | [GNU libtool source](https://www.gnu.org/software/libtool/) |
| libjpeg-turbo | IJG, zlib, and BSD-3-Clause terms | [libjpeg-turbo source](https://github.com/libjpeg-turbo/libjpeg-turbo) |
| Electron | MIT and bundled component licenses | [Electron source](https://github.com/electron/electron) |
| Vue | MIT | [Vue source](https://github.com/vuejs/core) |
| Python | PSF | [Python source](https://github.com/python/cpython) |
| FastAPI | MIT | [FastAPI source](https://github.com/fastapi/fastapi) |
| Uvicorn | BSD-3-Clause | [Uvicorn source](https://github.com/encode/uvicorn) |
| Pillow | MIT-CMU | [Pillow source](https://github.com/python-pillow/Pillow) |
| NumPy | BSD-3-Clause and bundled component licenses | [NumPy source](https://github.com/numpy/numpy) |
| rawpy and LibRaw | MIT and bundled component licenses | [rawpy](https://github.com/letmaik/rawpy), [LibRaw](https://github.com/LibRaw/LibRaw) |
| Node.js 22 LTS runtime (legacy web package) | MIT and bundled upstream component licenses | [Node.js source and licenses](https://github.com/nodejs/node) |
| `ws` | MIT | [ws source](https://github.com/websockets/ws) |
| `jpeg-js` | MIT | [jpeg-js source](https://github.com/jpeg-js/jpeg-js) |

The legacy web package includes `third-party/BUILD-VERSIONS.txt` and `third-party/node/LICENSE`. The desktop package includes this notice and the project license in `Contents/Resources`. The gphoto2 binary is a separate executable launched by the bridge. The bridge does not modify EOS Utility or link its own application code into gphoto2.

gphoto2 and libgphoto2 upstream release archives also contain their license texts. For questions about a specific release's corresponding source, use the matching upstream release link above or open an issue in this repository.
