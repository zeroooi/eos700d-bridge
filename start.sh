#!/usr/bin/env bash

set -u

PROJECT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$PROJECT_DIR" || exit 1
SERVER_FILE="$PROJECT_DIR/server.js"
RENDER_FILE="$PROJECT_DIR/scripts/render-photo.swift"
VENDOR_ROOT="$PROJECT_DIR/vendor/gphoto2"
VENDOR_BIN="$VENDOR_ROOT/bin/gphoto2"
PORT_NUMBER="${PORT:-8787}"
CHECKS_FAILED=0

process_cwd() {
  lsof -a -p "$1" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -n 1
}

add_candidate() {
  case "\n$CANDIDATE_PIDS\n" in
    *"\n$1\n"*) ;;
    *) CANDIDATE_PIDS="${CANDIDATE_PIDS}\n$1" ;;
  esac
}

print_check() {
  if [ "$2" = "ok" ]; then
    printf '  [OK] %s\n' "$1"
  else
    printf '  [缺少] %s\n' "$1"
    CHECKS_FAILED=$((CHECKS_FAILED + 1))
  fi
}

echo "EOS 700D Bridge 启动检查"
echo "项目目录 $PROJECT_DIR"
echo

if ! command -v lsof >/dev/null 2>&1 || ! command -v pgrep >/dev/null 2>&1; then
  echo "缺少 lsof 或 pgrep，无法安全检查本项目的残留进程。"
  exit 1
fi

echo "检查并停止本项目的旧进程"
CANDIDATE_PIDS=""
for PROCESS_ID in $(pgrep -x node 2>/dev/null || true); do
  PROCESS_COMMAND="$(ps -p "$PROCESS_ID" -o command= 2>/dev/null || true)"
  PROCESS_DIR="$(process_cwd "$PROCESS_ID")"
  case "$PROCESS_COMMAND" in
    *"$SERVER_FILE"*|"node server.js"|"node server.js "*|*/node\ server.js|*/node\ server.js\ *)
      if [ "$PROCESS_DIR" = "$PROJECT_DIR" ]; then add_candidate "$PROCESS_ID"; fi
      ;;
  esac
done

for PROCESS_ID in $(pgrep -x gphoto2 2>/dev/null || true); do
  PROCESS_DIR="$(process_cwd "$PROCESS_ID")"
  if [ "$PROCESS_DIR" = "$PROJECT_DIR" ]; then add_candidate "$PROCESS_ID"; fi
done

if [ -n "$CANDIDATE_PIDS" ]; then
  printf '%b\n' "$CANDIDATE_PIDS" | awk 'NF && !seen[$0]++' | while IFS= read -r PROCESS_ID; do
    [ -n "$PROCESS_ID" ] || continue
    printf '  正在停止旧进程 PID %s\n' "$PROCESS_ID"
    kill -TERM "$PROCESS_ID" 2>/dev/null || true
    WAIT_COUNT=0
    while kill -0 "$PROCESS_ID" 2>/dev/null && [ "$WAIT_COUNT" -lt 5 ]; do
      sleep 1
      WAIT_COUNT=$((WAIT_COUNT + 1))
    done
    if kill -0 "$PROCESS_ID" 2>/dev/null; then
      kill -KILL "$PROCESS_ID" 2>/dev/null || true
    fi
  done
  sleep 1
else
  echo "  未发现本项目的残留服务进程。"
fi

PORT_PIDS="$(lsof -nP -t -iTCP:"$PORT_NUMBER" -sTCP:LISTEN 2>/dev/null || true)"
if [ -n "$PORT_PIDS" ]; then
  echo "端口 $PORT_NUMBER 已被其他进程占用，未停止该进程。请修改 PORT 或先处理端口冲突。"
  printf '%s\n' "$PORT_PIDS" | while IFS= read -r PROCESS_ID; do
    [ -n "$PROCESS_ID" ] || continue
    ps -p "$PROCESS_ID" -o pid=,command= 2>/dev/null || true
  done
  exit 1
fi

echo
echo "检查必需依赖"
NODE_BIN=""
if [ -x "$PROJECT_DIR/bin/node" ]; then NODE_BIN="$PROJECT_DIR/bin/node"; else NODE_BIN="$(command -v node 2>/dev/null || true)"; fi
NODE_VERSION=""
NODE_READY=0
if [ -n "$NODE_BIN" ]; then
  NODE_VERSION="$("$NODE_BIN" -p 'process.versions.node' 2>/dev/null || true)"
  NODE_MAJOR="${NODE_VERSION%%.*}"
  case "$NODE_MAJOR" in
    ''|*[!0-9]*) ;;
    *) if [ "$NODE_MAJOR" -ge 20 ] && "$NODE_BIN" -e 'require("ws"); require("jpeg-js")' >/dev/null 2>&1; then NODE_READY=1; fi ;;
  esac
fi
if [ "$NODE_READY" -eq 1 ]; then
  print_check "Node.js $NODE_VERSION 与项目 npm 模块" ok
else
  print_check "Node.js 20+ 与已安装的 ws、jpeg-js 模块" fail
fi

for TOOL in curl; do
  if command -v "$TOOL" >/dev/null 2>&1; then print_check "$TOOL 可用" ok; else print_check "$TOOL 可用" fail; fi
done

if [ -f "$SERVER_FILE" ] && [ -f "$PROJECT_DIR/public/index.html" ] && [ -f "$RENDER_FILE" ]; then
  print_check "服务、页面和照片渲染源码存在" ok
else
  print_check "服务、页面和照片渲染源码存在" fail
fi

GPHOTO_BIN=""
if [ -n "${GPHOTO2_BIN:-}" ]; then
  case "$GPHOTO2_BIN" in
    */*) [ -x "$GPHOTO2_BIN" ] && GPHOTO_BIN="$GPHOTO2_BIN" ;;
    *) GPHOTO_BIN="$(command -v "$GPHOTO2_BIN" 2>/dev/null || true)" ;;
  esac
elif [ -x "$VENDOR_BIN" ]; then
  GPHOTO_BIN="$VENDOR_BIN"
elif [ -x /opt/homebrew/bin/gphoto2 ]; then
  GPHOTO_BIN=/opt/homebrew/bin/gphoto2
elif [ -x /usr/local/bin/gphoto2 ]; then
  GPHOTO_BIN=/usr/local/bin/gphoto2
else
  GPHOTO_BIN="$(command -v gphoto2 2>/dev/null || true)"
fi

run_gphoto() {
  if [ -n "$GPHOTO_BIN" ] && [ "$(cd "$(dirname "$GPHOTO_BIN")" && pwd)/$(basename "$GPHOTO_BIN")" = "$VENDOR_BIN" ]; then
    VENDOR_DYLD_PATH="$VENDOR_ROOT/lib${DYLD_LIBRARY_PATH:+:$DYLD_LIBRARY_PATH}"
    if [ -d "$VENDOR_ROOT/lib/deps" ]; then
      VENDOR_DYLD_PATH="$VENDOR_ROOT/lib/deps:$VENDOR_DYLD_PATH"
    elif [ -d /opt/homebrew/lib ]; then
      VENDOR_DYLD_PATH="$VENDOR_DYLD_PATH:/opt/homebrew/lib"
    fi
    CAMLIBS="$VENDOR_ROOT/lib/libgphoto2/2.5.34.1" \
    IOLIBS="$VENDOR_ROOT/lib/libgphoto2_port/0.12.2" \
    DYLD_LIBRARY_PATH="$VENDOR_DYLD_PATH" \
      "$GPHOTO_BIN" "$@"
  else
    "$GPHOTO_BIN" "$@"
  fi
}

GPHOTO_VERSION=""
if [ -n "$GPHOTO_BIN" ] && GPHOTO_VERSION="$(run_gphoto --version 2>&1)"; then
  GPHOTO_VERSION_LINE="$(printf '%s\n' "$GPHOTO_VERSION" | head -n 1)"
  print_check "$GPHOTO_VERSION_LINE" ok
else
  print_check "可执行的 gphoto2（相机控制后端）" fail
fi

if [ -x "$PROJECT_DIR/bin/render-photo" ]; then
  print_check "内置 ImageIO 照片渲染器" ok
elif command -v swiftc >/dev/null 2>&1 && [ -f "$RENDER_FILE" ] \
  && swiftc -typecheck "$RENDER_FILE" >/dev/null 2>&1; then
  print_check "Swift / ImageIO 照片渲染依赖" ok
else
  print_check "内置照片渲染器或 Swift / ImageIO 开发依赖" fail
fi

if [ "$CHECKS_FAILED" -ne 0 ]; then
  echo
  echo "依赖检查失败，服务未启动。"
  exit 1
fi

echo
echo "检查 Canon EOS 700D 连接状态（仅检测，不修改相机设置）"
if DETECT_OUTPUT="$(run_gphoto --auto-detect 2>&1)"; then
  case "$DETECT_OUTPUT" in
    *"Canon EOS 700D"*)
      if run_gphoto --summary >/dev/null 2>&1; then
        echo "  Canon EOS 700D 已连接且可响应。"
      else
        echo "  提醒：检测到 Canon EOS 700D，但相机未能正常响应。服务仍会启动。"
      fi
      ;;
    *)
      echo "  提醒：未检测到 Canon EOS 700D。请检查相机、电量和 USB 连接。服务仍会启动。"
      if [ -n "$DETECT_OUTPUT" ]; then printf '%s\n' "$DETECT_OUTPUT" | sed 's/^/  /'; fi
      ;;
  esac
else
  echo "  提醒：无法完成相机连接检测。服务仍会启动。"
  if [ -n "$DETECT_OUTPUT" ]; then printf '%s\n' "$DETECT_OUTPUT" | sed 's/^/  /'; fi
fi

echo
echo "启动 EOS 700D Bridge：http://127.0.0.1:$PORT_NUMBER"
export CAMERA_AUTOSTART="${CAMERA_AUTOSTART:-1}"
exec "$NODE_BIN" "$SERVER_FILE"
