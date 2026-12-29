from __future__ import annotations

import io
import os
import subprocess
import tempfile
import threading
import time
from pathlib import Path
from posixpath import basename, dirname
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
        environment["LC_ALL"] = "C"  # gphoto2 config and capture messages are parsed in English.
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

    @staticmethod
    def _photo_bytes(output: bytes, suffix: str) -> memoryview:
        # --stdout-size prefixes the unmodified file with a decimal length and LF.
        end = output.find(b"\n", 0, 24)
        if end <= 0 or not output[:end].isdigit():
            raise ValueError("gphoto2 未返回有效的文件长度")
        size = int(output[:end])
        data = memoryview(output)[end + 1:]
        if not size or len(data) != size:
            raise ValueError(f"传输不完整，预期 {size} 字节，收到 {len(data)} 字节")
        if suffix.lower() == ".cr2" and (data[:4] != b"II*\x00" or data[8:12] != b"CR\x02\x00"):
            raise ValueError("CR2 文件头无效")
        if suffix.lower() in {".jpg", ".jpeg"} and (data[:2] != b"\xff\xd8" or data[-2:] != b"\xff\xd9"):
            raise ValueError("JPEG 文件头或结尾无效")
        return data

    def _download_remote_file(self, remote_path: str, staged: Path) -> int:
        # Finder starts the app in /, where gphoto2 cannot create its scratch file.
        # Use a private writable cwd and receive bytes, never a "Saving file" log.
        args = [self.executable, f"--folder={dirname(remote_path)}", "--stdout", "--stdout-size",
                f"--get-file={basename(remote_path)}"]
        for attempt in range(8):
            try:
                result = subprocess.run(args, cwd=staged.parent, env=self._environment(),
                                        capture_output=True, timeout=90, check=False)
                if result.returncode:
                    detail = result.stderr.decode("utf-8", "replace").strip()
                    raise ValueError(detail[-600:] or f"gphoto2 退出码 {result.returncode}")
                data = self._photo_bytes(result.stdout, staged.suffix)
                break
            except subprocess.TimeoutExpired as error:
                raise RuntimeError(f"读取 {remote_path} 超时") from error
            except ValueError as error:
                if attempt == 7:
                    raise RuntimeError(f"读取 {remote_path} 失败，{error}") from error
                time.sleep(0.5)

        with staged.open("xb") as output:
            output.write(data)
            output.flush()
            os.fsync(output.fileno())
        if staged.stat().st_size != len(data):
            raise OSError(f"{staged.name} 写入后大小不匹配")
        return len(data)

    @staticmethod
    def _publish_photo(staged: Path, directory: Path) -> Path:
        # Reserve the final name exclusively, including on removable filesystems
        # without hard links. Never count an older photo as the new download.
        target = directory / staged.name
        index = 1
        while True:
            try:
                target.touch(exist_ok=False)
                break
            except FileExistsError:
                index += 1
                target = directory / f"{staged.stem}_{index}{staged.suffix}"
        try:
            staged.replace(target)
        except OSError:
            target.unlink(missing_ok=True)
            raise
        return target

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
        directory = directory.resolve()
        # Check actual write access before firing the shutter. Stage on the
        # selected volume so publishing a verified file is a local rename.
        try:
            work = tempfile.TemporaryDirectory(prefix=".eos700d-", dir=directory)
        except OSError as error:
            raise RuntimeError(f"无法写入 {directory}，未触发快门。{error}") from error
        with work, self.command_lock:
            return self._capture_to_directory(directory, Path(work.name))

    def _capture_to_directory(self, directory: Path, workdir: Path) -> list[str]:
        capture_id = int(time.time() * 1000)
        was_streaming = self._release_stream()
        capture_target_path = "/main/settings/capturetarget"
        original_capture_target: str | None = None
        capture_target_change_attempted = False
        try:
            try:
                capture_target = self._get_config(capture_target_path)
                original_capture_target = capture_target["value"]
                if original_capture_target != "Memory card" and "Memory card" in capture_target["choices"]:
                    capture_target_change_attempted = True
                    self._set_config(capture_target_path, "Memory card")
            except RuntimeError:
                pass

            # Only the shutter command creates photos. Retries read the same object.
            result = self._run(["--capture-image"], timeout=90)
            if result.returncode != 0:
                details = (result.stderr.strip() or result.stdout.strip())[-1200:]
                raise RuntimeError(details or "gphoto2 capture failed")

            output = f"{result.stdout}\n{result.stderr}"
            remote_paths: list[str] = []
            for line in output.splitlines():
                for marker in ("New file is in location ", "Keeping file "):
                    if marker in line and " on the camera" in line:
                        remote_path = line.split(marker, 1)[1].split(" on the camera", 1)[0].strip()
                        if remote_path and remote_path not in remote_paths:
                            remote_paths.append(remote_path)

            if not remote_paths:
                raise RuntimeError("相机未返回本次拍摄的文件路径，未执行删除。请检查存储卡。")

            staged_files: list[tuple[Path, int]] = []
            files: list[Path] = []
            try:
                for index, remote_path in enumerate(remote_paths):
                    suffix = Path(remote_path).suffix
                    if not remote_path.startswith("/") or not suffix:
                        raise RuntimeError(f"相机文件路径无效，{remote_path}")
                    sequence = f"_{index + 1}" if index else ""
                    staged = workdir / f"EOS700D_{capture_id}{sequence}{suffix}"
                    size = self._download_remote_file(remote_path, staged)
                    staged_files.append((staged, size))

                for staged, _ in staged_files:
                    files.append(self._publish_photo(staged, directory))
                # Verify the entire set again before deleting even one card file.
                for saved, (_, size) in zip(files, staged_files):
                    if not saved.is_file() or saved.stat().st_size != size:
                        raise OSError(f"{saved} 保存后校验失败")
            except (OSError, RuntimeError) as error:
                paths = ", ".join(remote_paths)
                raise RuntimeError(f"未能完整保存到 {directory}。{error}。未执行相机端删除，请保留卡内原片 {paths}") from error

            for remote_path in remote_paths:
                remote_folder = dirname(remote_path.rstrip("/")) or "/"
                remote_name = basename(remote_path.rstrip("/"))
                if not remote_name:
                    continue
                deletion = self._run([f"--folder={remote_folder}", f"--delete-file={remote_name}"], timeout=30)
                if deletion.returncode != 0:
                    details = (deletion.stderr.strip() or deletion.stdout.strip())[-800:]
                    suffix = f" {details}" if details else ""
                    saved = ", ".join(str(path) for path in files)
                    raise RuntimeError(f"照片已保存到电脑：{saved}，但相机原片未能删除。{suffix}")
            return [str(path) for path in files]
        finally:
            try:
                if capture_target_change_attempted and original_capture_target:
                    self._set_config(capture_target_path, original_capture_target)
            finally:
                self._resume_stream(was_streaming)


def create_camera() -> CameraAdapter:
    backend = os.getenv("EOS_CAMERA_BACKEND", "mock").lower()
    if backend in {"gphoto2", "real", "camera"}:
        return GphotoCamera()
    return MockCamera()
