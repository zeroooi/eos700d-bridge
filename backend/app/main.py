from __future__ import annotations

import asyncio
import io
import json
import os
import tempfile
import time
from pathlib import Path
from typing import Any, AsyncIterator

from fastapi import FastAPI, HTTPException, Query, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel, Field
from PIL import Image

from .camera import FOCUS_CHOICES, SETTINGS_CHOICES, CameraAdapter, create_camera
from .processing import DEFAULTS, build_curve, normalize_processing, process_image, sample_region

BOUNDARY = b"--eos700d-frame\r\n"


class ProcessingRequest(BaseModel):
    invert: bool | None = None
    curveEnabled: bool | None = None
    curveMode: str | None = None
    curvePoints: dict[str, dict[str, int] | None] | None = None
    focusPeaking: bool | None = None
    focusThreshold: float | None = Field(default=None, ge=1, le=255)
    focusStrength: float | None = Field(default=None, ge=0.25, le=2)


class CaptureModeRequest(BaseModel):
    mode: str


class CaptureRequest(BaseModel):
    mode: str
    directory: str | None = None
    rememberDirectory: bool = False


class SettingsRequest(BaseModel):
    values: dict[str, str]


class BridgeState:
    def __init__(
        self,
        camera: CameraAdapter | None = None,
        download_dir: Path | None = None,
        settings_path: Path | None = None,
    ) -> None:
        self.camera = camera or create_camera()
        self.download_dir = download_dir or Path(os.getenv("EOS_DOWNLOAD_DIR", Path.home() / "Downloads"))
        default_settings_path = Path(__file__).resolve().parents[1] / ".runtime" / "processing.json"
        self.settings_path = settings_path or Path(os.getenv("EOS_SETTINGS_FILE", default_settings_path))
        self.processing = normalize_processing(DEFAULTS)
        self.capture_mode = "original"
        try:
            stored = json.loads(self.settings_path.read_text(encoding="utf-8"))
            self.processing = normalize_processing(stored.get("processing", {}))
            self.capture_mode = stored.get("captureMode", "original") if stored.get("captureMode") in {"original", "wysiwyg"} else "original"
            saved_directory = stored.get("captureDirectory")
            if isinstance(saved_directory, str) and saved_directory:
                candidate = Path(saved_directory).expanduser()
                if candidate.is_dir():
                    self.download_dir = candidate
        except (OSError, ValueError, TypeError):
            pass
        self.started = False
        self.frame_count = 0
        self.last_frame_at: float | None = None
        self.last_error: str | None = None
        self.retry_after = 0.0
        self.latest_raw: Image.Image | None = None
        self.latest_sample: Image.Image | None = None
        self.latest_calibration: Image.Image | None = None
        self.latest_display: Image.Image | None = None
        self.clients: set[WebSocket] = set()
        self.lock = asyncio.Lock()
        self.capture_lock = asyncio.Lock()
        self.capture_busy = False

    def status(self) -> dict[str, Any]:
        active = bool(self.started and self.latest_raw is not None and self.last_frame_at is not None and time.time() - self.last_frame_at < 2)
        return {
            "streaming": active,
            "streamStarting": bool(self.started and not active and self.last_error is None),
            "streamRetryScheduled": bool(self.started and not active and self.last_error),
            "streamWanted": self.started,
            "framesThisStream": self.frame_count,
            "frameCount": self.frame_count,
            "lastFrameAt": self.last_frame_at,
            "width": self.latest_raw.width if self.latest_raw else None,
            "height": self.latest_raw.height if self.latest_raw else None,
            "lastError": self.last_error,
            "backend": self.camera.backend,
            "processing": self.processing,
            "captureMode": self.capture_mode,
            "captureBusy": self.capture_busy,
        }

    def save(self) -> None:
        self.settings_path.parent.mkdir(parents=True, exist_ok=True)
        payload = json.dumps({
            "processing": self.processing,
            "captureMode": self.capture_mode,
            "captureDirectory": str(self.download_dir),
        }, ensure_ascii=False, indent=2)
        descriptor, temporary = tempfile.mkstemp(prefix=".processing-", dir=self.settings_path.parent)
        try:
            with os.fdopen(descriptor, "w", encoding="utf-8") as output:
                output.write(payload + "\n")
                output.flush()
                os.fsync(output.fileno())
            os.replace(temporary, self.settings_path)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)

    def processing_payload(self) -> dict[str, Any]:
        result = dict(self.processing)
        result["toneCurve"] = build_curve(result["curvePoints"], result["curveMode"])
        return result

    async def update_frame(self) -> None:
        async with self.lock:
            if not self.started:
                return
            raw = await asyncio.to_thread(self.camera.frame)
            sample, display, options, calibration = await asyncio.to_thread(process_image, raw, self.processing)
            self.latest_raw, self.latest_sample, self.latest_calibration, self.latest_display = raw, sample, calibration, display
            self.frame_count += 1
            self.last_frame_at = time.time()
            self.last_error = None
            self.retry_after = 0.0

    async def notify(self, payload: dict[str, Any]) -> None:
        dead: list[WebSocket] = []
        for client in self.clients:
            try:
                await client.send_json(payload)
            except Exception:
                dead.append(client)
        for client in dead:
            self.clients.discard(client)


async def frame_generator(state: BridgeState) -> AsyncIterator[bytes]:
    while True:
        if state.started and time.monotonic() >= state.retry_after:
            try:
                await state.update_frame()
            except Exception as error:
                state.last_error = str(error)
                state.retry_after = time.monotonic() + 3
            image = state.latest_display
            if image is not None:
                stream = io.BytesIO()
                image.convert("RGB").save(stream, format="JPEG", quality=88)
                payload = stream.getvalue()
                yield BOUNDARY + b"Content-Type: image/jpeg\r\nContent-Length: " + str(len(payload)).encode() + b"\r\n\r\n" + payload + b"\r\n"
        await asyncio.sleep(0.1)


def create_app(state: BridgeState | None = None) -> FastAPI:
    state = state or BridgeState()
    app = FastAPI(title="EOS 700D Bridge API", version="0.2.1")
    app.state.bridge = state
    app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])

    @app.get("/api/health")
    async def health() -> dict[str, str]:
        return {"status": "ok"}

    @app.get("/api/status")
    async def status() -> dict[str, Any]:
        return state.status()

    @app.get("/api/processing")
    async def get_processing() -> dict[str, Any]:
        return {"processing": state.processing_payload()}

    @app.post("/api/processing")
    async def set_processing(request: ProcessingRequest) -> dict[str, Any]:
        patch = request.model_dump(exclude_none=True)
        try:
            state.processing = normalize_processing({**state.processing, **patch})
            await asyncio.to_thread(state.save)
            await state.notify({"type": "processing", "processing": state.processing_payload()})
            return {"processing": state.processing_payload()}
        except ValueError as error:
            raise HTTPException(status_code=400, detail=str(error)) from error

    @app.post("/api/curve/reset")
    async def reset_curve() -> dict[str, Any]:
        state.processing = normalize_processing({**state.processing, "curveEnabled": False, "curvePoints": DEFAULTS["curvePoints"]})
        await asyncio.to_thread(state.save)
        await state.notify({"type": "processing", "processing": state.processing_payload()})
        return {"processing": state.processing_payload()}

    @app.post("/api/curve/sample")
    async def sample_curve(target: str = Query(..., pattern="^(black|gray|white)$"), x: int = 0, y: int = 0, width: int = 5, height: int = 5) -> dict[str, Any]:
        if state.latest_calibration is None:
            raise HTTPException(status_code=409, detail="没有可取样的实时画面")
        try:
            center_x = max(0, min(state.latest_calibration.width - 1, round(x)))
            center_y = max(0, min(state.latest_calibration.height - 1, round(y)))
            result = sample_region(state.latest_calibration, max(0, center_x - width // 2), max(0, center_y - height // 2), width, height)
        except ValueError as error:
            raise HTTPException(status_code=400, detail=str(error)) from error
        points = dict(state.processing["curvePoints"])
        points[target] = result["rgb"]
        state.processing = normalize_processing({**state.processing, "curveEnabled": True, "curvePoints": points})
        await state.notify({"type": "processing", "processing": state.processing_payload()})
        return {"target": target, "rgb": result["rgb"], "processing": state.processing_payload()}

    @app.get("/api/capture-mode")
    async def get_capture_mode() -> dict[str, str]:
        return {"captureMode": state.capture_mode}

    @app.post("/api/capture-mode")
    async def set_capture_mode(request: CaptureModeRequest) -> dict[str, str]:
        if request.mode not in {"original", "wysiwyg"}:
            raise HTTPException(status_code=400, detail="mode must be original or wysiwyg")
        state.capture_mode = request.mode
        await asyncio.to_thread(state.save)
        return {"captureMode": state.capture_mode}

    @app.get("/api/capture-directory")
    async def get_capture_directory() -> dict[str, str]:
        return {"defaultDirectory": str(state.download_dir)}

    @app.post("/api/stream/start")
    async def start_stream() -> dict[str, Any]:
        state.started = True
        try:
            await asyncio.to_thread(state.camera.start)
            await state.update_frame()
            await state.notify({"type": "status", "status": state.status()})
            return {"status": state.status()}
        except Exception as error:
            state.last_error = str(error)
            raise HTTPException(status_code=503, detail=str(error)) from error

    @app.post("/api/stream/stop")
    async def stop_stream() -> dict[str, Any]:
        state.started = False
        await asyncio.to_thread(state.camera.stop)
        await state.notify({"type": "status", "status": state.status()})
        return {"status": state.status()}

    @app.get("/api/camera/settings")
    async def camera_settings() -> dict[str, Any]:
        return {"settings": state.camera.settings_payload()}

    @app.post("/api/camera/settings")
    async def write_camera_settings(request: SettingsRequest) -> dict[str, Any]:
        try:
            return {"settings": await asyncio.to_thread(state.camera.set_settings, request.values)}
        except ValueError as error:
            raise HTTPException(status_code=400, detail=str(error)) from error

    @app.get("/api/camera/focus")
    async def camera_focus() -> dict[str, Any]:
        return {"focus": state.camera.focus_payload()}

    @app.post("/api/camera/focus")
    async def write_camera_focus(request: SettingsRequest) -> dict[str, Any]:
        try:
            result = await asyncio.to_thread(state.camera.set_focus, request.values)
            await state.notify({"type": "status", "status": state.status()})
            return {"focus": result}
        except ValueError as error:
            raise HTTPException(status_code=400, detail=str(error)) from error

    @app.get("/api/sample")
    async def sample(x: int, y: int, width: int, height: int) -> dict[str, Any]:
        if state.latest_sample is None:
            raise HTTPException(status_code=409, detail="没有可取样的实时画面")
        try:
            return sample_region(state.latest_sample, x, y, width, height)
        except ValueError as error:
            raise HTTPException(status_code=400, detail=str(error)) from error

    @app.post("/api/camera/capture")
    async def capture(request: CaptureRequest) -> dict[str, Any]:
        if request.mode not in {"original", "wysiwyg"}:
            raise HTTPException(status_code=400, detail="mode must be original or wysiwyg")
        directory = Path(request.directory).expanduser() if request.directory else state.download_dir
        try:
            directory = directory.resolve(strict=True)
        except (OSError, RuntimeError) as error:
            raise HTTPException(status_code=400, detail="所选保存目录不存在或无法访问") from error
        if not directory.is_dir():
            raise HTTPException(status_code=400, detail="所选保存位置不是文件夹")
        if not os.access(directory, os.W_OK):
            raise HTTPException(status_code=400, detail="当前用户没有权限写入所选文件夹")

        state.capture_mode = request.mode
        if request.rememberDirectory:
            state.download_dir = directory
        await asyncio.to_thread(state.save)
        async with state.capture_lock:
            state.capture_busy = True
            await state.notify({"type": "status", "status": state.status()})
            try:
                if not state.started:
                    await asyncio.to_thread(state.camera.start)
                    state.started = True
                await state.update_frame()
                files = await asyncio.to_thread(state.camera.capture, directory, state.latest_raw)
                files = [str(Path(filename).resolve()) for filename in files if Path(filename).is_file() and Path(filename).stat().st_size > 0]
                if not files:
                    raise RuntimeError("相机已触发拍摄，但没有收到照片文件。请检查相机连接、存储卡状态和 USB 传输权限后重试。")
                processed_files: list[str] = []
                if request.mode == "wysiwyg":
                    from .processing import process_captured_file
                    raw_files = [filename for filename in files if Path(filename).suffix.lower() in {".cr2", ".cr3", ".nef", ".arw", ".dng", ".rw2"}]
                    files_to_process = raw_files[:1] if raw_files else files
                    for filename in files_to_process:
                        processed_files.append(str(process_captured_file(Path(filename), state.processing)))
                return {"files": files, "processedFiles": processed_files, "directory": str(directory), "captureMode": state.capture_mode}
            except Exception as error:
                state.last_error = str(error)
                await state.notify({"type": "status", "status": state.status()})
                raise HTTPException(status_code=503, detail=str(error)) from error
            finally:
                state.capture_busy = False
                await state.notify({"type": "status", "status": state.status()})

    @app.get("/stream.mjpg")
    async def stream() -> StreamingResponse:
        return StreamingResponse(frame_generator(state), media_type="multipart/x-mixed-replace; boundary=eos700d-frame")

    @app.websocket("/ws")
    async def websocket(websocket: WebSocket) -> None:
        await websocket.accept()
        state.clients.add(websocket)
        await websocket.send_json({"type": "status", "status": state.status()})
        try:
            while True:
                message = await websocket.receive_text()
                if message:
                    await websocket.send_json({"type": "status", "status": state.status()})
        except WebSocketDisconnect:
            state.clients.discard(websocket)
        except Exception:
            state.clients.discard(websocket)

    return app


app = create_app()

if __name__ == "__main__":
    import uvicorn
    uvicorn.run("backend.app.main:app", host=os.getenv("HOST", "127.0.0.1"), port=int(os.getenv("PORT", "8787")), reload=False)
