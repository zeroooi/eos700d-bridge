from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import numpy as np
import math
from PIL import Image

DEFAULTS: dict[str, Any] = {
    "invert": False,
    "curveEnabled": False,
    "curveMode": "rgb",
    "curvePoints": {"black": None, "gray": None, "white": None},
    "focusPeaking": False,
    "focusThreshold": 36,
    "focusStrength": 1.0,
}
TARGETS = {"black": 0, "gray": 128, "white": 255}
CHANNELS = ("r", "g", "b")


def _js_round(value: float) -> int:
    return math.floor(value + 0.5)


def _number(value: Any, fallback: float) -> float:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return fallback
    return number if np.isfinite(number) else fallback


def normalize_processing(source: dict[str, Any] | None = None) -> dict[str, Any]:
    source = source or {}
    mode = source.get("curveMode", DEFAULTS["curveMode"])
    if mode not in {"rgb", "luminance"}:
        raise ValueError("curveMode must be rgb or luminance")
    points: dict[str, dict[str, int] | None] = {}
    raw_points = source.get("curvePoints") or {}
    for name in TARGETS:
        point = raw_points.get(name)
        if point is None:
            points[name] = None
            continue
        if not isinstance(point, dict):
            raise ValueError(f"{name} point must contain RGB values")
        normalized: dict[str, int] = {}
        for channel in CHANNELS:
            value = _number(point.get(channel), -1)
            if value < 0 or value > 255:
                raise ValueError(f"{name} {channel.upper()} must be between 0 and 255")
            normalized[channel] = _js_round(value)
        points[name] = normalized
    threshold = _js_round(min(255, max(1, _number(source.get("focusThreshold"), 36))))
    strength = round(min(2, max(0.25, _number(source.get("focusStrength"), 1.0))), 2)
    return {
        "invert": bool(source.get("invert", DEFAULTS["invert"])),
        "curveEnabled": bool(source.get("curveEnabled", DEFAULTS["curveEnabled"])),
        "curveMode": mode,
        "curvePoints": points,
        "focusPeaking": bool(source.get("focusPeaking", DEFAULTS["focusPeaking"])),
        "focusThreshold": threshold,
        "focusStrength": strength,
    }


def _luma(point: dict[str, int]) -> float:
    return 0.2126 * point["r"] + 0.7152 * point["g"] + 0.0722 * point["b"]


def _endpoint_slope(first_span: float, second_span: float, first_secant: float, second_secant: float) -> float:
    slope = ((2 * first_span + second_span) * first_secant - first_span * second_secant) / (first_span + second_span)
    if np.sign(slope) != np.sign(first_secant):
        return 0.0
    if np.sign(first_secant) != np.sign(second_secant) and abs(slope) > abs(3 * first_secant):
        slope = 3 * first_secant
    return float(slope)


def _monotone_slopes(points: list[tuple[float, float]]) -> list[float]:
    spans = [points[i + 1][0] - points[i][0] for i in range(len(points) - 1)]
    secants = [(points[i + 1][1] - points[i][1]) / spans[i] for i in range(len(spans))]
    if len(points) == 2:
        return [secants[0], secants[0]]
    slopes = [0.0] * len(points)
    slopes[0] = _endpoint_slope(spans[0], spans[1], secants[0], secants[1])
    slopes[-1] = _endpoint_slope(spans[-1], spans[-2], secants[-1], secants[-2])
    for index in range(1, len(points) - 1):
        previous, next_value = secants[index - 1], secants[index]
        if previous == 0 or next_value == 0 or np.sign(previous) != np.sign(next_value):
            slopes[index] = 0.0
            continue
        previous_weight = 2 * spans[index] + spans[index - 1]
        next_weight = spans[index] + 2 * spans[index - 1]
        slopes[index] = (previous_weight + next_weight) / (previous_weight / previous + next_weight / next_value)
    return slopes


def _hermite(x: float, left: tuple[float, float], right: tuple[float, float], slope0: float, slope1: float) -> float:
    x0, y0 = left
    x1, y1 = right
    span = x1 - x0
    t = (x - x0) / span
    t2, t3 = t * t, t * t * t
    return (2 * t3 - 3 * t2 + 1) * y0 + (t3 - 2 * t2 + t) * span * slope0 + (-2 * t3 + 3 * t2) * y1 + (t3 - t2) * span * slope1


def build_lut(points: dict[str, dict[str, int] | None], channel: str, mode: str) -> list[int]:
    anchors: list[tuple[float, float, str | None]] = [(0, 0, None), (255, 255, None)]
    for name, target in TARGETS.items():
        point = points.get(name)
        if point is None:
            continue
        value = _luma(point) if mode == "luminance" else point[channel]
        anchors.append((_js_round(value), target, name))
    anchors.sort(key=lambda item: item[0])
    unique: list[tuple[float, float]] = []
    names: list[str | None] = []
    for x, y, name in anchors:
        if unique and unique[-1][0] == x:
            if unique[-1][1] != y:
                label = names[-1] or "curve endpoint"
                raise ValueError(f"{channel.upper()} channel samples conflict at input {x}: {label} and {name or 'curve endpoint'}")
            if name:
                names[-1] = f"{names[-1]} / {name}" if names[-1] else name
            continue
        unique.append((x, y))
        names.append(name)
    if any(unique[index][1] < unique[index - 1][1] for index in range(1, len(unique))):
        raise ValueError(f"{channel.upper()} channel samples must increase")
    slopes = _monotone_slopes(unique)
    lut: list[int] = []
    segment = 0
    for value in range(256):
        while segment < len(unique) - 2 and value > unique[segment + 1][0]:
            segment += 1
        left, right = unique[segment], unique[segment + 1]
        output = left[1] if value <= left[0] else right[1] if value >= right[0] else _hermite(value, left, right, slopes[segment], slopes[segment + 1])
        lut.append(_js_round(max(0, min(255, output))))
    return lut


def build_curve(points: dict[str, dict[str, int] | None], mode: str = "rgb") -> dict[str, Any]:
    if mode not in {"rgb", "luminance"}:
        raise ValueError("curve mode must be rgb or luminance")
    if mode == "luminance":
        lut = build_lut(points, "luma", mode)
        luts = {channel: lut for channel in CHANNELS}
    else:
        luts = {channel: build_lut(points, channel, mode) for channel in CHANNELS}
    return {
        "version": 1,
        "mode": mode,
        "grayTarget": 128,
        "points": points,
        "hasEffect": any(lut[value] != value for lut in luts.values() for value in range(256)),
        "lut": luts,
        "luminanceLut": luts["r"] if mode == "luminance" else None,
    }


def _array(image: Image.Image) -> np.ndarray:
    rgb = image.convert("RGBA")
    return np.asarray(rgb, dtype=np.uint8).copy()


def _from_array(data: np.ndarray) -> Image.Image:
    return Image.fromarray(np.ascontiguousarray(data), "RGBA")


def invert_image(image: Image.Image) -> Image.Image:
    data = _array(image)
    data[:, :, :3] = 255 - data[:, :, :3]
    return _from_array(data)


def apply_curve(image: Image.Image, curve: dict[str, Any]) -> Image.Image:
    data = _array(image)
    for index, channel in enumerate(CHANNELS):
        data[:, :, index] = np.asarray(curve["lut"][channel], dtype=np.uint8)[data[:, :, index]]
    return _from_array(data)


def apply_focus_peaking(image: Image.Image, threshold: int, strength: float) -> Image.Image:
    data = _array(image).astype(np.float32)
    luma = data[:, :, 0] * 0.2126 + data[:, :, 1] * 0.7152 + data[:, :, 2] * 0.0722
    padded = np.pad(luma, 1, mode="edge")
    top_left, top, top_right = padded[:-2, :-2], padded[:-2, 1:-1], padded[:-2, 2:]
    left, right = padded[1:-1, :-2], padded[1:-1, 2:]
    bottom_left, bottom, bottom_right = padded[2:, :-2], padded[2:, 1:-1], padded[2:, 2:]
    gx = -top_left + top_right - 2 * left + 2 * right - bottom_left + bottom_right
    gy = -top_left - 2 * top - top_right + bottom_left + 2 * bottom + bottom_right
    magnitude = np.sqrt(gx * gx + gy * gy)
    mask = magnitude >= max(1, threshold) * 4
    alpha = np.clip(0.66 + magnitude * strength / 1024, 0, 1)
    red = np.clip(220 + 35 * strength, 0, 255)
    data[:, :, 0][mask] = red
    data[:, :, 1][mask] = luma[mask] * (1 - alpha[mask]) * 0.22
    data[:, :, 2][mask] = luma[mask] * (1 - alpha[mask]) * 0.22
    return _from_array(np.clip(data, 0, 255).astype(np.uint8))


def process_image(image: Image.Image, settings: dict[str, Any]) -> tuple[Image.Image, Image.Image, dict[str, Any], Image.Image]:
    options = normalize_processing(settings)
    calibration = invert_image(image) if options["invert"] else image.convert("RGBA")
    sample = calibration
    curve = build_curve(options["curvePoints"], options["curveMode"])
    if options["curveEnabled"] and curve["hasEffect"]:
        sample = apply_curve(calibration, curve)
    display = apply_focus_peaking(sample, options["focusThreshold"], options["focusStrength"]) if options["focusPeaking"] else sample
    options["toneCurve"] = curve
    return sample, display, options, calibration


def sample_region(image: Image.Image, x: int, y: int, width: int, height: int) -> dict[str, Any]:
    if width < 1 or height < 1 or x < 0 or y < 0 or x >= image.width or y >= image.height:
        raise ValueError("sample region must be positive and inside the frame")
    width = min(width, image.width - x)
    height = min(height, image.height - y)
    data = np.asarray(image.convert("RGB"), dtype=np.uint64)[y:y + height, x:x + width]
    r, g, b = [_js_round(float(data[:, :, index].mean())) for index in range(3)]
    maximum, minimum = max(r, g, b) / 255, min(r, g, b) / 255
    delta = maximum - minimum
    if delta == 0:
        hue = 0.0
    elif maximum == r / 255:
        hue = 60 * (((g - b) / 255 / delta) % 6)
    elif maximum == g / 255:
        hue = 60 * ((b - r) / 255 / delta + 2)
    else:
        hue = 60 * ((r - g) / 255 / delta + 4)
    return {"x": x, "y": y, "width": width, "height": height, "pixels": width * height,
            "rgb": {"r": r, "g": g, "b": b}, "hex": f"#{r:02x}{g:02x}{b:02x}",
            "hsv": {"h": round(hue, 1), "s": round(0 if maximum == 0 else delta / maximum * 100, 1), "v": round(maximum * 100, 1)},
            "frame": {"width": image.width, "height": image.height}}


def process_captured_file(path: "Path", settings: dict[str, Any]) -> "Path":
    from pathlib import Path
    source = Path(path)
    suffix = source.suffix.lower()
    exif_data = b""
    profile = None
    if suffix in {".cr2", ".cr3", ".nef", ".arw", ".dng", ".rw2"}:
        try:
            import rawpy
        except ImportError as error:
            raise RuntimeError("所见即所得处理 RAW 文件需要 rawpy/LibRaw 支持。相机原片已保留。") from error
        with rawpy.imread(str(source)) as raw:
            rgb = raw.postprocess(output_bps=8, output_color=rawpy.ColorSpace.sRGB, use_camera_wb=True, no_auto_bright=True)
        image = Image.fromarray(rgb, "RGB")
    else:
        source_image = Image.open(source)
        source_image.load()
        exif_data = source_image.getexif().tobytes()
        profile = source_image.info.get("icc_profile")
        image = source_image.convert("RGBA")
    _, processed, _, _ = process_image(image, settings)
    target = source.with_name(f"{source.stem}_processed.jpg")
    index = 2
    while target.exists():
        target = source.with_name(f"{source.stem}_processed_{index}.jpg")
        index += 1
    output = processed.convert("RGB")
    save_options: dict[str, Any] = {"format": "JPEG", "quality": 96, "subsampling": 0}
    if suffix in {".cr2", ".cr3", ".nef", ".arw", ".dng", ".rw2"}:
        from PIL import ImageCms
        save_options["icc_profile"] = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()
    else:
        if exif_data:
            save_options["exif"] = exif_data
        if profile:
            save_options["icc_profile"] = profile
    output.save(target, **save_options)
    return target
