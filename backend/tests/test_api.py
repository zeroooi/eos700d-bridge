import tempfile
import unittest
from pathlib import Path

from fastapi.testclient import TestClient

from backend.app.camera import MockCamera
from backend.app.main import BridgeState, create_app


class ApiTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        self.state = BridgeState(MockCamera(320, 240), root, root / 'processing.json')
        self.client = TestClient(create_app(self.state))

    def tearDown(self):
        self.temp.cleanup()

    def test_camera_failure_leaves_service_running_and_reports_reconnect(self):
        class UnavailableCamera(MockCamera):
            def frame(self):
                raise RuntimeError('mock camera disconnected')
        failed = BridgeState(UnavailableCamera(120, 90), Path(self.temp.name))
        client = TestClient(create_app(failed))
        response = client.post('/api/stream/start')
        self.assertEqual(response.status_code, 503)
        status = client.get('/api/status').json()
        self.assertTrue(status['streamWanted'])
        self.assertFalse(status['streaming'])
        self.assertTrue(status['streamRetryScheduled'])
        self.assertIn('disconnected', status['lastError'])

    def test_websocket_reports_initial_status(self):
        with self.client.websocket_connect('/ws') as socket:
            message = socket.receive_json()
            self.assertEqual(message['type'], 'status')
            self.assertEqual(message['status']['backend'], 'mock')

    def test_health_and_status_work_without_camera(self):
        self.assertEqual(self.client.get('/api/health').json(), {'status': 'ok'})
        response = self.client.get('/api/status')
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()['backend'], 'mock')
        self.assertFalse(response.json()['streaming'])

    def test_capture_directory_is_selected_per_shot_and_remembers_opt_in(self):
        selected = Path(self.temp.name) / 'selected photos'
        selected.mkdir()
        initial = self.client.get('/api/capture-directory').json()['defaultDirectory']
        self.assertEqual(initial, self.temp.name)

        capture = self.client.post('/api/camera/capture', json={
            'mode': 'original', 'directory': str(selected), 'rememberDirectory': False,
        })
        self.assertEqual(capture.status_code, 200, capture.text)
        saved_file = Path(capture.json()['files'][0])
        self.assertEqual(saved_file.parent, selected.resolve())
        self.assertTrue(saved_file.is_file())
        self.assertEqual(self.client.get('/api/capture-directory').json()['defaultDirectory'], initial)

        remembered = self.client.post('/api/camera/capture', json={
            'mode': 'original', 'directory': str(selected), 'rememberDirectory': True,
        })
        self.assertEqual(remembered.status_code, 200, remembered.text)
        self.assertEqual(self.client.get('/api/capture-directory').json()['defaultDirectory'], str(selected.resolve()))
        restored = BridgeState(MockCamera(120, 90), Path(self.temp.name), self.state.settings_path)
        self.assertEqual(restored.download_dir, selected.resolve())

    def test_capture_rejects_missing_save_directory_before_shutter(self):
        missing = Path(self.temp.name) / 'does-not-exist'
        response = self.client.post('/api/camera/capture', json={
            'mode': 'original', 'directory': str(missing),
        })
        self.assertEqual(response.status_code, 400)
        self.assertEqual(self.state.camera.frame_index, 0)

    def test_mock_stream_and_region_sampling(self):
        response = self.client.post('/api/stream/start')
        self.assertEqual(response.status_code, 200)
        status = response.json()['status']
        self.assertTrue(status['streaming'])
        self.assertGreater(status['frameCount'], 0)
        sampled = self.client.get('/api/sample?x=0&y=0&width=20&height=20')
        self.assertEqual(sampled.status_code, 200)
        self.assertIn('hex', sampled.json())

    def test_fixed_camera_choices_and_auto_write(self):
        settings = self.client.get('/api/camera/settings').json()['settings']
        self.assertIn('-3.0', settings['exposureCompensation']['choices'])
        self.assertIn('+3.0', settings['exposureCompensation']['choices'])
        response = self.client.post('/api/camera/settings', json={'values': {'iso': '800'}})
        self.assertEqual(response.json()['settings']['iso'], '800')
        self.assertEqual(self.client.post('/api/camera/settings', json={'values': {'iso': 'not-a-choice'}}).status_code, 400)

    def test_curve_sampling_uses_requested_preview_pixel(self):
        self.client.post('/api/stream/start')
        response = self.client.post('/api/curve/sample?target=black&x=10&y=10&width=5&height=5')
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()['target'], 'black')
        self.assertIsNotNone(response.json()['processing']['curvePoints']['black'])

    def test_processing_configuration_persists_for_next_app_instance(self):
        response = self.client.post('/api/processing', json={'invert': True, 'curveMode': 'luminance'})
        self.assertEqual(response.status_code, 200)
        next_state = BridgeState(MockCamera(120, 90), Path(self.temp.name), self.state.settings_path)
        restored = BridgeState(MockCamera(120, 90), Path(self.temp.name), self.state.settings_path)
        self.assertEqual(restored.settings_path, next_state.settings_path)
        self.assertTrue(restored.processing['invert'])
        self.assertEqual(restored.processing['curveMode'], 'luminance')

    def test_processing_and_capture_use_mock_camera(self):
        self.client.post('/api/stream/start')
        response = self.client.post('/api/processing', json={'invert': True, 'curveMode': 'luminance'})
        self.assertEqual(response.status_code, 200)
        self.assertTrue(response.json()['processing']['invert'])
        capture = self.client.post('/api/camera/capture', json={'mode': 'wysiwyg'})
        self.assertEqual(capture.status_code, 200, capture.text)
        self.assertEqual(len(capture.json()['files']), 1)
        self.assertEqual(len(capture.json()['processedFiles']), 1)
        self.assertTrue(Path(capture.json()['files'][0]).exists())
        self.assertEqual(Path(capture.json()['files'][0]).parent, Path(self.temp.name).resolve())
        self.assertTrue(Path(capture.json()['processedFiles'][0]).exists())
        self.assertNotEqual(Path(capture.json()['files'][0]).read_bytes(), Path(capture.json()['processedFiles'][0]).read_bytes())
