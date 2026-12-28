from __future__ import annotations

import io
import os
import subprocess
import threading
import time
from pathlib import Path
from typing import Any

from PIL import Image, ImageDraw

SETTINGS_CHOICES = {
    "shutter": ["Bulb", "30", "15", "8", "4", "2", "1", "1/2", "1/4", "1/8", "1/15", "1/30", "1/60", "1/125", "1/250", "1/500", "1/1000", "1/2000", "1/4000"],
    "iso": ["Auto", "100", "200", "400", "800", "1600", "3200", "6400", "12800"],
    "aperture": ["Auto", "1.4", "2", "2.8", "4", "5.6", "8", "11", "16", "22"],
    "exposureCompensation": [f"{value / 10:+.1f}" for value in range(-30, 31)],
}
FOCUS_CHOICES = {
    "focusMode": ["Manual", "AF-S", "AF-C"],
    "autofocus": ["On", "Off"],
    "manualFocusDrive": ["Near 3", "Near 2", "Near 1", "Stop", "Far 1", "Far 2", "Far 3"],
}


class CameraAdapter:
    backend = "camera"

    def __init__(self) -> None:
        self.settings = {key: values[0] for key, values in SETTINGS_CHOICES.items()}
        self.focus = {key: values[0] for key, values in FOCUS_CHOICES.items()}
        self.streaming = False

    def start(self) -> None:
        self.streaming = True

    def stop(self) -> None:
        self.streaming = False

    def frame(self) -> Image.Image:
        raise NotImplementedError

    def capture(self, directory: Path, frame: Image.Image | None = None) -> list[str]:
        raise NotImplementedError

    def set_settings(self, values: dict[str, Any]) -> dict[str, str]:
        for key, value in values.items():
            if key not in SETTINGS_CHOICES:
                continue
            value = str(value)
            if value not in SETTINGS_CHOICES[key]:
                raise ValueError(f"{key} must be selected from the camera choices")
            self.settings[key] = value
        return dict(self.settings)

    def set_focus(self, values: dict[str, Any]) -> dict[str, str]:
        for key, value in values.items():
            if key not in FOCUS_CHOICES:
                continue
            value = str(value)
            if value not in FOCUS_CHOICES[key]:
                raise ValueError(f"{key} must be selected from the camera choices")
            self.focus[key] = value
        return dict(self.focus)

    def settings_payload(self) -> dict[str, Any]:
        return {key: {"value": self.settings[key], "choices": values} for key, values in SETTINGS_CHOICES.items()}

    def focus_payload(self) -> dict[str, Any]:
        return {key: {"value": self.focus[key], "choices": values} for key, values in FOCUS_CHOICES.items()}


class MockCamera(CameraAdapter):
    backend = "mock"

    def __init__(self, width: int = 640, height: int = 480) -> None:
        super().__init__()
        self.width = width
        self.height = height
        self.frame_index = 0

    def frame(self) -> Image.Image:
        image = Image.new("RGBA", (self.width, self.height), (18, 18, 22, 255))
        draw = ImageDraw.Draw(image)
        self.frame_index += 1
        for x in range(0, self.width, 32):
            color = (40 + (x * 3) % 150, 35 + (x * 5) % 100, 75 + (x * 7) % 140, 255)
            draw.rectangle((x, 0, x + 16, self.height), fill=color)
        draw.rectangle((40, 40, self.width - 40, self.height - 40), outline=(235, 235, 240, 255), width=3)
        draw.ellipse((self.width // 3, self.height // 4, self.width * 2 // 3, self.height * 3 // 4), outline=(255, 116, 75, 255), width=5)
        draw.text((20, 16), f"EOS 700D MOCK  ·  FRAME {self.frame_index}", fill=(255, 255, 255, 255))
        image.putpixel((0, 0), (self.frame_index % 255, (self.frame_index * 3) % 255, (self.frame_index * 7) % 255, 255))
        return image

    def capture(self, directory: Path, frame: Image.Image | None = None) -> list[str]:
        directory.mkdir(parents=True, exist_ok=True)
        path = directory / f"EOS700D_mock_{int(time.time() * 1000)}.jpg"
        (frame or self.frame()).convert("RGB").save(path, format="JPEG", quality=94)
        return [str(path)]


class GphotoCamera(CameraAdapter):
    backend = "gphoto2"

    def __init__(self, executable: str | None = None) -> None:
        super().__init__()
        self.executable = executable or os.getenv("GPHOTO2_BIN", "gphoto2")
        self.command_lock = threading.RLock()
        self.frame_lock = threading.Condition()
        self.latest_frame: Image.Image | None = None
        self.process: subprocess.Popen[bytes] | None = None
        self.reader: threading.Thread | None = None
        self.frame_error: str | None = None

    def _environment(self) -> dict[str, str]:
        environment = os.environ.copy()
        vendor_root = os.getenv("GPHOTO2_ROOT")
        if vendor_root:
            root = Path(vendor_root)
            environment["CAMLIBS"] = str(root / "lib/libgphoto2/2.5.34.1")
            environment["IOLIBS"] = str(root / "lib/libgphoto2_port/0.12.2")
            path_key = "DYLD_LIBRARY_PATH" if os.name == "posix" else "LD_LIBRARY_PATH"
            environment[path_key] = os.pathsep.join(filter(None, [str(root / "lib"), str(root / "lib/deps"), environment.get(path_key, "")]))
        return environment

    def _run(self, args: list[str], timeout: float = 30) -> subprocess.CompletedProcess[str]:
        with self.command_lock:
            return subprocess.run([self.executable, *args], capture_output=True, text=True, timeout=timeout, check=False, env=self._environment())

    def _release_stream(self) -> bool:
        was_streaming = self.streaming
        self.stop()
        return was_streaming

    def _resume_stream(self, was_streaming: bool) -> None:
        if was_streaming:
            self.start()

    def start(self) -> None:
        with self.command_lock:
            if self.process and self.process.poll() is None:
                self.streaming = True
                return
            self.latest_frame = None
            self.frame_error = None
            try:
                self.process = subprocess.Popen([self.executable, "--stdout", "--capture-movie"], stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=self._environment())
            except OSError as error:
                self.frame_error = str(error)
                raise
            self.streaming = True
            self.reader = threading.Thread(target=self._read_frames, args=(self.process,), name="gphoto2-liveview", daemon=True)
            self.reader.start()
            if self.process.stderr:
                threading.Thread(target=self._read_stderr, args=(self.process,), name="gphoto2-stderr", daemon=True).start()

    def _read_stderr(self, process: subprocess.Popen[bytes]) -> None:
        if process.stderr:
            detail = process.stderr.read().decode("utf-8", "replace").strip()
            if detail and self.process is process:
                self.frame_error = detail[-2000:]

    def _read_frames(self, process: subprocess.Popen[bytes]) -> None:
        buffer = bytearray()
        assert process.stdout is not None
        while self.streaming and process.poll() is None:
            chunk = process.stdout.read1(64 * 1024)
            if not chunk:
                break
            buffer.extend(chunk)
            while True:
                start = buffer.find(b"\xff\xd8")
                if start < 0:
                    if len(buffer) > 1:
                        del buffer[:-1]
                    break
                end = buffer.find(b"\xff\xd9", start + 2)
                if end < 0:
                    if start > 0:
                        del buffer[:start]
                    break
                frame = bytes(buffer[start:end + 2])
                del buffer[:end + 2]
                try:
                    image = Image.open(io.BytesIO(frame)).convert("RGBA")
                    with self.frame_lock:
                        self.latest_frame = image
                        self.frame_lock.notify_all()
                except Exception as error:
                    self.frame_error = str(error)
        if self.streaming and process.poll() not in (None, 0):
            self.frame_error = self.frame_error or f"gphoto2 live view exited with {process.returncode}"

    def stop(self) -> None:
        with self.command_lock:
            self.streaming = False
            process = self.process
            self.process = None
            if process and process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=2)
            with self.frame_lock:
                self.frame_lock.notify_all()

    def frame(self) -> Image.Image:
        process = self.process
        if self.streaming and (process is None or process.poll() is not None):
            self.start()
        with self.frame_lock:
            if self.latest_frame is None:
                self.frame_lock.wait(timeout=5)
            if self.latest_frame is None:
                raise RuntimeError(self.frame_error or "等待 gphoto2 Live View 帧超时")
            return self.latest_frame.copy()

    def _get_config(self, path: str) -> dict[str, Any]:
        result = self._run(["--get-config", path])
        if result.returncode != 0:
            raise RuntimeError(result.stderr.strip() or f"gphoto2 could not read {path}")
        current = ""
        choices: list[str] = []
        for line in result.stdout.splitlines():
            if line.startswith("Current:"):
                current = line.partition(":")[2].strip()
            elif line.startswith("Choice:"):
                choice = line.partition(":")[2].strip()
                if " " in choice:
                    index, value = choice.split(" ", 1)
                    if index.isdigit():
                        choice = value
                choices.append(choice)
        return {"value": current, "choices": choices or ([current] if current else [])}

    def _set_config(self, path: str, value: str) -> None:
        result = self._run(["--set-config", f"{path}={value}"])
        if result.returncode != 0:
            raise RuntimeError(result.stderr.strip() or f"gphoto2 could not write {path}")

    def settings_payload(self) -> dict[str, Any]:
        paths = {"shutter": "/main/capturesettings/shutterspeed", "iso": "/main/imgsettings/iso",
                 "aperture": "/main/capturesettings/aperture", "exposureCompensation": "/main/capturesettings/exposurecompensation"}
        was_streaming = self._release_stream()
        try:
            result = {}
            for key, path in paths.items():
                try: result[key] = self._get_config(path)
                except RuntimeError: result[key] = {"value": self.settings[key], "choices": SETTINGS_CHOICES[key]}
            return result
        finally:
            self._resume_stream(was_streaming)

    def focus_payload(self) -> dict[str, Any]:
        paths = {"focusMode": "/main/capturesettings/focusmode", "autofocus": "/main/settings/autofocus",
                 "manualFocusDrive": "/main/actions/manualfocusdrive"}
        was_streaming = self._release_stream()
        try:
            result = {}
            for key, path in paths.items():
                try: result[key] = self._get_config(path)
                except RuntimeError: result[key] = {"value": self.focus[key], "choices": FOCUS_CHOICES[key]}
            return result
        finally:
            self._resume_stream(was_streaming)

    def set_settings(self, values: dict[str, Any]) -> dict[str, str]:
        paths = {"shutter": "/main/capturesettings/shutterspeed", "iso": "/main/imgsettings/iso",
                 "aperture": "/main/capturesettings/aperture", "exposureCompensation": "/main/capturesettings/exposurecompensation"}
        was_streaming = self._release_stream()
        try:
            for key, value in values.items():
                if key not in paths:
                    continue
                self._set_config(paths[key], str(value))
                self.settings[key] = str(value)
            return dict(self.settings)
        finally:
            self._resume_stream(was_streaming)

    def set_focus(self, values: dict[str, Any]) -> dict[str, str]:
        paths = {"focusMode": "/main/capturesettings/focusmode", "autofocus": "/main/settings/autofocus",
                 "manualFocusDrive": "/main/actions/manualfocusdrive"}
        was_streaming = self._release_stream()
        try:
            for key, value in values.items():
                if key not in paths:
                    continue
                result = self._run(["--set-config", f"{paths[key]}={value}"])
                if result.returncode != 0:
                    raise RuntimeError(result.stderr.strip() or f"gphoto2 could not write {paths[key]}")
                self.focus[key] = str(value)
            return dict(self.focus)
        finally:
            self._resume_stream(was_streaming)

    def capture(self, directory: Path, frame: Image.Image | None = None) -> list[str]:
        directory.mkdir(parents=True, exist_ok=True)
        capture_id = int(time.time() * 1000)
        target = directory / f"EOS700D_{capture_id}_%C"
        was_streaming = self._release_stream()
        try:
            result = self._run(["--capture-image-and-download", "--no-keep", "--force-overwrite", "--filename", str(target)], timeout=90)
            if result.returncode != 0:
                raise RuntimeError(result.stderr.strip() or "gphoto2 capture failed")
            files = [path for path in directory.glob(f"EOS700D_{capture_id}_*") if path.is_file() and path.stat().st_size > 0]
            if not files:
                details = (result.stderr.strip() or result.stdout.strip())[-1200:]
                suffix = f"\n{details}" if details else ""
                raise RuntimeError(f"gphoto2 已返回拍摄完成，但保存目录中没有找到照片文件。{suffix}")
            return [str(path) for path in files]
        finally:
            self._resume_stream(was_streaming)


def create_camera() -> CameraAdapter:
    backend = os.getenv("EOS_CAMERA_BACKEND", "mock").lower()
    if backend in {"gphoto2", "real", "camera"}:
        return GphotoCamera()
    return MockCamera()
