import unittest

from PIL import Image

from backend.app.processing import build_curve, build_lut, invert_image, normalize_processing, process_image, sample_region


class ProcessingTests(unittest.TestCase):
    def test_normalization_clamps_focus_controls(self):
        result = normalize_processing({'focusThreshold': 999, 'focusStrength': 0.01})
        self.assertEqual(result['focusThreshold'], 255)
        self.assertEqual(result['focusStrength'], 0.25)

    def test_invert_preserves_alpha(self):
        image = Image.new('RGBA', (2, 1), (12, 34, 56, 77))
        inverted = invert_image(image)
        self.assertEqual(inverted.getpixel((0, 0)), (243, 221, 199, 77))
        self.assertEqual(image.getpixel((0, 0)), (12, 34, 56, 77))

    def test_curve_lut_matches_existing_monotone_spline_reference(self):
        points = {'black': {'r': 14, 'g': 28, 'b': 42}, 'gray': {'r': 100, 'g': 128, 'b': 150}, 'white': {'r': 220, 'g': 230, 'b': 245}}
        self.assertEqual([build_lut(points, 'r', 'rgb')[value] for value in [0, 10, 14, 64, 100, 128, 220, 255]], [0, 0, 0, 64, 128, 166, 255, 255])
        curve = build_curve(points, 'luminance')
        self.assertEqual([curve['luminanceLut'][value] for value in [0, 42, 100, 128, 220, 245, 255]], [0, 6, 92, 133, 253, 255, 255])

    def test_luminance_curve_uses_one_lut_for_all_channels(self):
        points = {'black': {'r': 20, 'g': 20, 'b': 20}, 'gray': {'r': 120, 'g': 120, 'b': 120}, 'white': None}
        curve = build_curve(points, 'luminance')
        self.assertEqual(curve['lut']['r'], curve['lut']['g'])
        self.assertEqual(curve['lut']['g'], curve['lut']['b'])

    def test_processing_keeps_sample_before_peaking(self):
        image = Image.new('RGBA', (12, 12), (30, 60, 90, 255))
        for y in range(12):
            for x in range(6, 12): image.putpixel((x, y), (220, 210, 200, 255))
        sample, display, _, calibration = process_image(image, {'focusPeaking': True, 'focusThreshold': 1})
        self.assertEqual(sample.getpixel((3, 3)), (30, 60, 90, 255))
        self.assertEqual(display.size, image.size)
        self.assertEqual(calibration.getpixel((3, 3)), sample.getpixel((3, 3)))
        self.assertNotEqual(display.getpixel((5, 5)), sample.getpixel((5, 5)))

    def test_processed_jpeg_keeps_full_dimensions_and_embedded_profile(self):
        from PIL import ImageCms
        from backend.app.processing import process_captured_file
        import tempfile
        from pathlib import Path
        image = Image.new('RGB', (80, 60), (80, 100, 140))
        profile = ImageCms.ImageCmsProfile(ImageCms.createProfile('sRGB')).tobytes()
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / 'source.jpg'
            image.save(source, format='JPEG', icc_profile=profile)
            result = process_captured_file(source, {'invert': True})
            with Image.open(result) as processed:
                self.assertEqual(processed.size, (80, 60))
                self.assertTrue(processed.info.get('icc_profile'))

    def test_sample_region_returns_rgb_hex_hsv(self):
        image = Image.new('RGB', (4, 4), (10, 20, 30))
        result = sample_region(image, 1, 1, 2, 2)
        self.assertEqual(result['rgb'], {'r': 10, 'g': 20, 'b': 30})
        self.assertEqual(result['hex'], '#0a141e')
        self.assertEqual(result['frame'], {'width': 4, 'height': 4})
