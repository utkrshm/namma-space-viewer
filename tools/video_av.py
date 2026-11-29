"""Video helpers on PyAV, used by build_scene.py when no `ffmpeg` binary is installed.

Same output as the ffmpeg commands there: autorotated, at most 30 fps on the source's
timeline (presentation times kept), long side 1280, H.264 with a keyframe every second,
`+faststart` is done by the muxer option below. PyAV is not a dependency of the project:
run the builder with an interpreter that has it (`import av`) if ffmpeg is missing.
"""

from __future__ import annotations

from fractions import Fraction
from pathlib import Path

import av
import numpy as np


def probe(path: Path) -> dict:
    """Upright size, frame rate and duration of the first video stream."""
    with av.open(str(path)) as container:
        stream = container.streams.video[0]
        width, height = stream.codec_context.width, stream.codec_context.height
        frame = next(container.decode(video=0))
        if frame.rotation % 180 != 0:
            width, height = height, width
        return {
            "width": width,
            "height": height,
            "fps": round(float(stream.average_rate), 3),
            "duration_s": round(float(container.duration) / av.time_base, 3),
        }


def _upright(frame: av.VideoFrame, long_side: int) -> np.ndarray:
    """RGB array with the display rotation applied and the long side scaled to `long_side`."""
    quarter_turns = (-frame.rotation // 90) % 4  # display matrix angle is counter-clockwise
    width, height = frame.width, frame.height
    if quarter_turns % 2:
        width, height = height, width
    scale = long_side / max(width, height)
    # Scale before rotating: the rotation is then a cheap view of a smaller array.
    src_w, src_h = frame.width, frame.height
    out_w, out_h = round(src_w * scale / 2) * 2, round(src_h * scale / 2) * 2
    rgb = frame.reformat(width=out_w, height=out_h, format="rgb24").to_ndarray()
    return np.ascontiguousarray(np.rot90(rgb, k=-quarter_turns))


def write_video(source: Path, out: Path, long_side: int = 1280) -> None:
    with (
        av.open(str(source)) as src,
        av.open(str(out), "w", options={"movflags": "+faststart"}) as dst,
    ):
        in_stream = src.streams.video[0]
        in_stream.thread_type = "AUTO"
        stream = None
        next_index = 0
        for frame in src.decode(in_stream):
            if frame.pts is None:
                continue
            index = round(float(frame.pts * in_stream.time_base) * 30)  # fps=30 filter
            if index < next_index:
                continue
            rgb = _upright(frame, long_side)
            if stream is None:
                stream = dst.add_stream("libx264", rate=30)
                stream.height, stream.width = rgb.shape[:2]
                stream.pix_fmt = "yuv420p"
                stream.time_base = Fraction(1, 30)
                stream.codec_context.time_base = Fraction(1, 30)
                stream.options = {
                    "preset": "medium", "crf": "23", "maxrate": "3M", "bufsize": "6M",
                    "g": "30", "keyint_min": "30", "sc_threshold": "0",
                }  # fmt: skip
            out_frame = av.VideoFrame.from_ndarray(rgb, format="rgb24")
            out_frame.pts = index
            out_frame.time_base = Fraction(1, 30)
            for packet in stream.encode(out_frame):
                dst.mux(packet)
            next_index = index + 1
        if stream is not None:
            for packet in stream.encode():
                dst.mux(packet)


def write_poster(video: Path, t: float, out: Path) -> None:
    with av.open(str(video)) as container:
        container.seek(int(t * av.time_base))
        for frame in container.decode(video=0):
            if frame.time is not None and frame.time >= t - 0.05:
                break
        image = frame.to_image()
    image.thumbnail((360, 2000))
    image.convert("RGB").save(out, quality=82)


def write_video_from_images(frames: list[tuple[float, Path]], out: Path, long_side: int = 1280) -> None:
    """H.264 video from still images: each (time s, path) is shown from its time until the next
    one, at 30 fps on the same timeline (1 s keyframes, +faststart), like write_video."""
    from PIL import Image

    frames = sorted(frames)
    with av.open(str(out), "w", options={"movflags": "+faststart"}) as dst:
        stream = None
        last_index = -1
        for t, path in frames:
            image = Image.open(path).convert("RGB")
            scale = min(1.0, long_side / max(image.size))
            size = (round(image.width * scale / 2) * 2, round(image.height * scale / 2) * 2)
            rgb = np.asarray(image.resize(size, Image.LANCZOS) if size != image.size else image)
            if stream is None:
                stream = dst.add_stream("libx264", rate=30)
                stream.height, stream.width = rgb.shape[:2]
                stream.pix_fmt = "yuv420p"
                stream.time_base = Fraction(1, 30)
                stream.codec_context.time_base = Fraction(1, 30)
                stream.options = {"preset": "medium", "crf": "23", "g": "30", "keyint_min": "30", "sc_threshold": "0"}
            index = max(last_index + 1, round(t * 30))
            frame = av.VideoFrame.from_ndarray(np.ascontiguousarray(rgb[: stream.height, : stream.width]), format="rgb24")
            frame.pts = index
            frame.time_base = Fraction(1, 30)
            for packet in stream.encode(frame):
                dst.mux(packet)
            last_index = index
        if stream is not None:
            for packet in stream.encode():
                dst.mux(packet)
