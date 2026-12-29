import io
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from PIL import Image

from backend.app.camera import GphotoCamera, MockCamera


class CameraAdapterTests(unittest.TestCase):
    def test_mock_camera_produces_frames_and_preserves_downloads(self):
        camera = MockCamera(120, 90)
        first = camera.frame()
        second = camera.frame()
        self.assertEqual(first.size, (120, 90))
        self.assertNotEqual(first.tobytes(), second.tobytes())
        with tempfile.TemporaryDirectory() as folder:
            files = camera.capture(Path(folder), first)
            self.assertTrue(Path(files[0]).exists())
            self.assertEqual(Path(files[0]).suffix, '.jpg')

    @unittest.skipIf(os.name == 'nt', 'gphoto2 executable fixture uses a POSIX shebang')
    def test_gphoto_settings_use_camera_reported_choices(self):
        with tempfile.TemporaryDirectory() as folder:
            log = Path(folder) / 'args.log'
            fake = Path(folder) / 'gphoto-fake'
            fake.write_text(f'''#!/usr/bin/env python3
import os, sys
with open({str(log)!r}, 'a') as stream: stream.write(' '.join(sys.argv[1:]) + "\\n")
if '--get-config' in sys.argv:
 print('Current: 1/125')
 print('Choice: 0 1/60')
 print('Choice: 1 1/125')
''')
            fake.chmod(0o755)
            camera = GphotoCamera(str(fake))
            result = camera.settings_payload()
            self.assertEqual(result['shutter'], {'value': '1/125', 'choices': ['1/60', '1/125']})
            camera.set_settings({'shutter': '1/60'})
            self.assertIn('--set-config /main/capturesettings/shutterspeed=1/60', log.read_text())

    def test_gphoto_liveview_reader_decodes_jpeg_frames(self):
        frame_buffer = io.BytesIO()
        Image.new('RGB', (32, 24), (30, 120, 210)).save(frame_buffer, format='JPEG')
        jpeg = frame_buffer.getvalue()

        class FiniteProcess:
            def __init__(self):
                self.stdout = io.BytesIO(b'noise' + jpeg)
                self.returncode = None

            def poll(self):
                if self.stdout.tell() >= len(self.stdout.getvalue()):
                    self.returncode = 0
                return self.returncode

        camera = GphotoCamera('unused')
        camera.streaming = True
        process = FiniteProcess()
        camera._read_frames(process)
        self.assertIsNotNone(camera.latest_frame)
        self.assertEqual(camera.latest_frame.size, (32, 24))
        self.assertIsNone(camera.frame_error)

    def test_binary_download_ignores_logs_and_rejects_invalid_photos(self):
        for reply in (b"Saving file as /tmp/old.CR2\n", b"0\n", b"4\nabc", b"2\nabc", b"3\nabc"):
            with self.subTest(reply=reply), self.assertRaises(ValueError):
                GphotoCamera._photo_bytes(reply, ".CR2")
        with self.assertRaises(ValueError):
            GphotoCamera._photo_bytes(b"4\n\xff\xd8xx", ".JPG")

    @unittest.skipIf(os.name == "nt", "POSIX executable fixture")
    def test_download_uses_writable_scratch_directory_and_preserves_binary_output(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            executable = root / "gphoto-stub"
            executable.write_text(f"""#!{os.sys.executable}
import sys
from pathlib import Path
if Path.cwd() != Path({str(root)!r}) or '--stdout-size' not in sys.argv:
    print('Saving file as example.JPG')
else:
    sys.stdout.buffer.write(bytes.fromhex('36 0a ff d8 0d 0a ff d9'))
""")
            executable.chmod(0o755)
            staged = root / "example.JPG"
            camera = GphotoCamera(str(executable))
            self.assertEqual(camera._download_remote_file("/DCIM/example.JPG", staged), 6)
            self.assertEqual(staged.read_bytes(), bytes.fromhex("ff d8 0d 0a ff d9"))

    def test_directory_write_failure_prevents_shutter(self):
        with tempfile.TemporaryDirectory() as folder:
            camera = GphotoCamera("unused")
            with patch("backend.app.camera.tempfile.TemporaryDirectory", side_effect=PermissionError("denied")), \
                 patch.object(camera, "_run") as run, self.assertRaisesRegex(RuntimeError, "未触发快门"):
                camera.capture(Path(folder))
            run.assert_not_called()


class TransferTests(unittest.TestCase):
    raw = b"II*\x00\x10\x00\x00\x00CR\x02\x00\xff\r\n\x00RAW"
    jpg = b"\xff\xd8\xff\xe1\r\n\x00jpeg\xff\xd9"
    folder = "/store_00020001/DCIM/100CANON"

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dest = Path(tmp.name).resolve() / "底片 100%"
        self.dest.mkdir()
        self.camera = GphotoCamera("fake-gphoto2")
        self.objects = {"_MG_9413.CR2": self.raw}
        self.downloads = []
        self.deleted = []
        self.shutters = 0
        self.settings = []
        self.replies = []
        self.start_patch("backend.app.camera.time.sleep")
        self.start_patch("backend.app.camera.time.time", return_value=1234)
        self.start_patch("backend.app.camera.subprocess.run", side_effect=self.run_camera)

    def start_patch(self, target, **kwargs):
        mock = patch(target, **kwargs)
        self.addCleanup(mock.stop)
        return mock.start()

    def run_camera(self, args, **kwargs):
        self.assertEqual(args[0], self.camera.executable)
        self.assertEqual(kwargs["env"]["LC_ALL"], "C")
        stdout = ""
        if "--get-config" in args:
            stdout = "Current: Internal RAM\nChoice: 0 Internal RAM\nChoice: 1 Memory card"
        elif "--set-config" in args:
            self.settings.append(args[-1])
        elif "--capture-image" in args:
            self.shutters += 1
            for name in self.objects:
                stdout += f"New file is in location {self.folder}/{name} on the camera\n"
                stdout += f"Keeping file {self.folder}/{name} on the camera\n"
        elif any(arg.startswith("--get-file=") for arg in args):
            self.assertFalse(kwargs.get("text"))
            self.assertIn("--stdout", args)
            self.assertIn("--stdout-size", args)
            self.assertIn(f"--folder={self.folder}", args)
            self.assertFalse(any(arg.startswith("--filename") for arg in args))
            cwd = Path(kwargs["cwd"])
            self.assertEqual(cwd.parent, self.dest)
            self.assertTrue(cwd.is_dir())
            name = next(arg.split("=", 1)[1] for arg in args if arg.startswith("--get-file="))
            self.downloads.append(name)
            data = self.objects[name]
            if self.replies:
                return self.replies.pop(0)
            stdout = str(len(data)).encode() + b"\n" + data
        elif any(arg.startswith("--delete-file=") for arg in args):
            self.assertIn(f"--folder={self.folder}", args)
            for name, data in self.objects.items():
                self.assertIn(data, [p.read_bytes() for p in self.dest.glob("*" + Path(name).suffix)])
            self.deleted.append(next(arg.split("=", 1)[1] for arg in args if arg.startswith("--delete-file=")))
        else:
            self.fail(f"Unexpected command {args}")
        return subprocess.CompletedProcess(args, 0, stdout, b"" if isinstance(stdout, bytes) else "")

    def test_raw_and_jpeg_are_both_saved_before_any_camera_delete(self):
        self.objects["_MG_9413.JPG"] = self.jpg
        files = self.camera.capture(self.dest)
        self.assertEqual(self.shutters, 1)
        self.assertEqual(self.downloads, list(self.objects))
        self.assertEqual(self.deleted, list(self.objects))
        self.assertEqual([Path(p).read_bytes() for p in files], [self.raw, self.jpg])
        self.assertEqual(set(self.dest.iterdir()), set(map(Path, files)))
        self.assertEqual(self.settings, ["/main/settings/capturetarget=Memory card", "/main/settings/capturetarget=Internal RAM"])

    def test_download_retries_without_repeating_capture_or_reusing_an_existing_file(self):
        old = self.dest / "EOS700D_1234000.CR2"
        old.write_bytes(b"existing photo")
        self.replies = [subprocess.CompletedProcess([], 1, b"", b"busy"),
                        subprocess.CompletedProcess([], 0, b"42\ntruncated", b"")]
        files = self.camera.capture(self.dest)
        self.assertEqual(self.shutters, 1)
        self.assertEqual(self.downloads, ["_MG_9413.CR2"] * 3)
        self.assertEqual(old.read_bytes(), b"existing photo")
        self.assertEqual(Path(files[0]).read_bytes(), self.raw)
        self.assertEqual(self.deleted, list(self.objects))

    def test_truncated_second_file_keeps_both_on_card(self):
        self.objects["_MG_9413.JPG"] = self.jpg
        self.replies = [subprocess.CompletedProcess([], 0, str(len(self.raw)).encode() + b"\n" + self.raw, b"")]
        self.replies += [subprocess.CompletedProcess([], 0, b"1200\n\xff\xd8\xff\xd9", b"")] * 8
        with self.assertRaisesRegex(RuntimeError, "_MG_9413.JPG.*传输不完整.*未执行相机端删除"):
            self.camera.capture(self.dest)
        self.assertEqual(self.shutters, 1)
        self.assertFalse(self.deleted)
        self.assertFalse(list(self.dest.iterdir()))
        self.assertEqual(self.settings[-1], "/main/settings/capturetarget=Internal RAM")

    def test_success_exit_and_filename_log_are_not_an_image(self):
        self.replies = [subprocess.CompletedProcess([], 0, b"Saving file as /tmp/old.CR2\n", b"")] * 8
        with self.assertRaisesRegex(RuntimeError, "文件长度.*未执行相机端删除"):
            self.camera.capture(self.dest)
        self.assertFalse(self.deleted)
        self.assertFalse(list(self.dest.iterdir()))

    def test_failed_sync_preserves_camera_copy_and_cleans_staging(self):
        with patch("backend.app.camera.os.fsync", side_effect=OSError("disk full")), \
             self.assertRaisesRegex(RuntimeError, "disk full.*未执行相机端删除"):
            self.camera.capture(self.dest)
        self.assertFalse(self.deleted)
        self.assertFalse(list(self.dest.iterdir()))

    def test_missing_object_path_never_deletes(self):
        self.objects.clear()
        with self.assertRaisesRegex(RuntimeError, "未返回本次拍摄的文件路径"):
            self.camera.capture(self.dest)
        self.assertFalse(self.deleted)
        self.assertFalse(self.downloads)
