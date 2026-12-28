import io
import json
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
            log = Path(folder) / 'commands.jsonl'
            fake = Path(folder) / 'gphoto-no-download'
            fake.write_text(f'''#!{os.sys.executable}
import json, sys
from pathlib import Path
log = Path({str(log)!r})
args = sys.argv[1:]
with log.open('a', encoding='utf-8') as stream:
    stream.write(json.dumps(args) + "\\n")
if '--capture-image-and-download' in args:
    target = args[args.index('--filename') + 1].replace('%C', 'cr2')
    print('New file is in location /capt0000.cr2 on the camera')
    print(f'Saving file as {{target}}')
    print('Keeping file /capt0000.cr2 on the camera')
elif '--get-config' in args:
    print('Current: Internal RAM')
    print('Choice: 0 Internal RAM')
    print('Choice: 1 Memory card')
''')
            fake.chmod(0o755)
            camera = GphotoCamera(str(fake))
            with self.assertRaisesRegex(RuntimeError, '电脑端没有找到照片文件.*相机原片仍保留'):
                camera.capture(Path(folder))
            commands = [json.loads(line) for line in log.read_text(encoding='utf-8').splitlines()]
            self.assertFalse(any(any(arg.startswith('--delete-file=') for arg in command) for command in commands))
            self.assertEqual(commands[-1], ['--set-config', '/main/settings/capturetarget=Internal RAM'])

    @unittest.skipIf(os.name == 'nt', 'gphoto2 executable fixture uses a POSIX shebang')
    def test_gphoto_capture_verifies_local_raw_before_deleting_camera_original(self):
        with tempfile.TemporaryDirectory() as folder:
            log = Path(folder) / 'commands.jsonl'
            fake = Path(folder) / 'gphoto-capture'
            fake.write_text(f'''#!{os.sys.executable}
import json, sys
from pathlib import Path
log = Path({str(log)!r})
args = sys.argv[1:]
with log.open('a', encoding='utf-8') as stream:
    stream.write(json.dumps(args) + "\\n")
if '--capture-image-and-download' in args:
    target = Path(args[args.index('--filename') + 1].replace('%C', 'cr2'))
    target.write_bytes(b'camera raw bytes')
    print('New file is in location /capt0000.cr2 on the camera')
    print(f'Saving file as {{target}}')
    print('Keeping file /capt0000.cr2 on the camera')
elif '--get-config' in args:
    print('Current: Internal RAM')
    print('Choice: 0 Internal RAM')
    print('Choice: 1 Memory card')
''')
            fake.chmod(0o755)
            camera = GphotoCamera(str(fake))
            files = camera.capture(Path(folder))

            self.assertEqual(len(files), 1)
            saved = Path(files[0])
            self.assertEqual(saved.suffix, '.cr2')
            self.assertEqual(saved.read_bytes(), b'camera raw bytes')
            commands = [json.loads(line) for line in log.read_text(encoding='utf-8').splitlines()]
            capture_command = next(command for command in commands if '--capture-image-and-download' in command)
            delete_command = next(command for command in commands if any(arg.startswith('--delete-file=') for arg in command))
            self.assertIn('--keep', capture_command)
            self.assertNotIn('--no-keep', capture_command)
            self.assertTrue(capture_command[capture_command.index('--filename') + 1].endswith('.%C'))
            self.assertEqual(commands[1], ['--set-config', '/main/settings/capturetarget=Memory card'])
            self.assertIn('--folder=/', delete_command)
            self.assertIn('--delete-file=capt0000.cr2', delete_command)
            self.assertEqual(commands[-1], ['--set-config', '/main/settings/capturetarget=Internal RAM'])

    @unittest.skipIf(os.name == 'nt', 'gphoto2 executable fixture uses a POSIX shebang')
    def test_gphoto_capture_falls_back_to_explicit_download_before_camera_delete(self):
        with tempfile.TemporaryDirectory() as folder:
            log = Path(folder) / 'commands.jsonl'
            fake = Path(folder) / 'gphoto-explicit-download'
            fake.write_text(f'''#!{os.sys.executable}
import json, sys
from pathlib import Path
log = Path({str(log)!r})
args = sys.argv[1:]
with log.open('a', encoding='utf-8') as stream:
    stream.write(json.dumps(args) + "\\n")
if '--get-config' in args:
    print('Current: Internal RAM')
    print('Choice: 0 Internal RAM')
    print('Choice: 1 Memory card')
elif '--capture-image-and-download' in args:
    print('New file is in location /store_00020001/DCIM/100CANON/IMG_9402.CR2 on the camera')
    print('Saving file as ' + args[args.index('--filename') + 1].replace('%C', 'CR2'))
    print('Keeping file /store_00020001/DCIM/100CANON/IMG_9402.CR2 on the camera')
    print('Saving file as ' + args[args.index('--filename') + 1].replace('%C', 'CR2'))
elif any(arg.startswith('--get-file=') for arg in args):
    previous_downloads = [line for line in log.read_text(encoding='utf-8').splitlines() if '--get-file=' in line]
    if len(previous_downloads) == 1:
        print('File is still being written', file=sys.stderr)
        raise SystemExit(1)
    filename_arg = next((arg for arg in args if arg.startswith('--filename=')), None)
    target = Path(filename_arg.split('=', 1)[1] if filename_arg else args[args.index('--filename') + 1])
    target.write_bytes(b'explicit CR2 download')
''')
            fake.chmod(0o755)
            camera = GphotoCamera(str(fake))
            files = camera.capture(Path(folder))

            saved = Path(files[0])
            self.assertEqual(saved.suffix, '.CR2')
            self.assertEqual(saved.read_bytes(), b'explicit CR2 download')
            commands = [json.loads(line) for line in log.read_text(encoding='utf-8').splitlines()]
            download = next(command for command in commands if any(arg.startswith('--get-file=') for arg in command))
            delete = next(command for command in commands if any(arg.startswith('--delete-file=') for arg in command))
            self.assertIn('--folder=/store_00020001/DCIM/100CANON', download)
            self.assertIn('--get-file=IMG_9402.CR2', download)
            self.assertIn('--delete-file=IMG_9402.CR2', delete)
