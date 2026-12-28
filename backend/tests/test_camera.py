import io
import os
import tempfile
import unittest
from pathlib import Path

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

    @unittest.skipIf(os.name == 'nt', 'gphoto2 executable fixture uses a POSIX shebang')
    def test_gphoto_capture_reports_success_without_a_downloaded_file(self):
        with tempfile.TemporaryDirectory() as folder:
            fake = Path(folder) / 'gphoto-no-download'
            fake.write_text('#!/bin/sh\nprintf "capture completed without saving output\\n"\n')
            fake.chmod(0o755)
            camera = GphotoCamera(str(fake))
            with self.assertRaisesRegex(RuntimeError, '没有找到照片文件'):
                camera.capture(Path(folder))
