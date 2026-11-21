"""Shared local media I/O and cancellation; no repair or cloud business logic.

Both processors use the same subprocess semantics and 48 kHz PCM helpers.
"""

import json
import os
import subprocess
import wave

import numpy as np

FFMPEG = os.environ.get("STAGECUE_FFMPEG", "ffmpeg")
FFPROBE = os.environ.get("STAGECUE_FFPROBE", "ffprobe")
FLAGS = getattr(subprocess, "CREATE_NO_WINDOW", 0)
FPS = 25
RATE = 48000


def emit(progress, message):
    print(
        json.dumps({"progress": progress, "message": message}, ensure_ascii=False),
        flush=True,
    )


def check_cancel(folder):
    if (folder / "cancel").exists():
        raise RuntimeError("处理已取消")


def run(args, folder, capture=False):
    check_cancel(folder)
    process = subprocess.Popen(
        [str(x) for x in args],
        cwd=str(folder),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        creationflags=FLAGS,
    )
    try:
        while True:
            try:
                out, err = process.communicate(timeout=0.3)
                break
            except subprocess.TimeoutExpired:
                check_cancel(folder)
    except BaseException:
        process.kill()
        process.communicate()
        raise
    if process.returncode:
        raise RuntimeError(err.decode("utf8", "replace")[-1800:])
    return out if capture else None


def probe(file, folder):
    return json.loads(
        run(
            [
                FFPROBE,
                "-v",
                "error",
                "-show_streams",
                "-show_format",
                "-of",
                "json",
                file,
            ],
            folder,
            True,
        )
    )


def video_geometry(file, folder):
    stream = next(s for s in probe(file, folder)["streams"] if s["codec_type"] == "video")
    ratio = stream.get("sample_aspect_ratio", "1:1").split(":")
    if len(ratio) != 2 or not all(value.isdecimal() and int(value) > 0 for value in ratio):
        ratio = ["1", "1"]
    return stream["width"], stream["height"], "/".join(ratio)


def read_wav(file):
    with wave.open(str(file), "rb") as stream:
        if stream.getsampwidth() != 2:
            raise ValueError("Expected 16-bit PCM")
        data = np.frombuffer(stream.readframes(stream.getnframes()), dtype="<i2").copy()
        return data, stream.getframerate()


def write_wav(file, samples, rate=RATE):
    with wave.open(str(file), "wb") as stream:
        stream.setnchannels(1)
        stream.setsampwidth(2)
        stream.setframerate(rate)
        stream.writeframes(np.asarray(samples, dtype="<i2").tobytes())
