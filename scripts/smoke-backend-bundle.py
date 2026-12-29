#!/usr/bin/env python3
"""Boot the frozen FastAPI sidecar against the mock camera and exercise core routes."""
from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

root = Path(__file__).resolve().parents[1]
executable = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else root / "backend/dist/eos700d-backend/eos700d-backend"
if os.name == "nt":
    executable = executable.with_suffix(".exe")
if not executable.is_file():
    raise SystemExit(f"packaged sidecar not found: {executable}")

with socket.socket() as server:
    server.bind(("127.0.0.1", 0))
    port = server.getsockname()[1]

with tempfile.TemporaryDirectory(prefix="eos700d-sidecar-smoke-") as directory:
    environment = {
        **os.environ,
        "EOS_CAMERA_BACKEND": "mock",
        "EOS_DOWNLOAD_DIR": directory,
        "EOS_SETTINGS_FILE": str(Path(directory) / "processing.json"),
        "HOST": "127.0.0.1",
        "PORT": str(port),
    }
    log_path = Path(directory) / "sidecar.log"
    log_file = log_path.open("wb")
    process = subprocess.Popen([str(executable)], env=environment, stdout=log_file, stderr=subprocess.STDOUT)
    base = f"http://127.0.0.1:{port}"

    def request(path: str, method: str = "GET", body: dict | None = None) -> dict:
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(base + path, data=data, method=method, headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=8) as response:
            return json.loads(response.read())

    try:
        deadline = time.monotonic() + 60
        healthy = False
        while time.monotonic() < deadline:
            if process.poll() is not None:
                log_file.flush()
                details = log_path.read_text(encoding="utf-8", errors="replace")
                raise SystemExit(f"packaged sidecar exited early:\n{details}")
            try:
                if request("/api/health").get("status") == "ok":
                    healthy = True
                    break
            except (OSError, urllib.error.URLError):
                time.sleep(0.15)
        if not healthy:
            log_file.flush()
            details = log_path.read_text(encoding="utf-8", errors="replace")
            raise SystemExit(f"packaged sidecar health check timed out:\n{details}")
        state = request("/api/stream/start", "POST")
        if not state["status"]["streaming"]:
            raise SystemExit("packaged mock stream did not start")
        sample = request("/api/sample?x=0&y=0&width=10&height=10")
        if not sample.get("hex"):
            raise SystemExit("packaged color sample failed")
        capture = request("/api/camera/capture", "POST", {"mode": "wysiwyg"})
        if not capture.get("files") or not capture.get("processedFiles"):
            raise SystemExit("packaged WYSIWYG mock capture failed")
        request("/api/stream/stop", "POST")
        print("Packaged FastAPI sidecar smoke test passed")
    finally:
        process.terminate()
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)
        log_file.close()
