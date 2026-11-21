"""Exercise input clock handling with real FFmpeg containers, not mocked metadata."""

import json
import pathlib
import sys
import unittest
import numpy as np

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from recording.processors import repair


class FormatTests(unittest.TestCase):
    def fixture(self, name, offset=0, live=False, sar="1/1"):
        folder = ROOT / "tests/output/formats" / name
        folder.mkdir(parents=True, exist_ok=True)
        args = [
            repair.FFMPEG,
            "-y",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=navy:s=160x120:r=25:d=3",
            "-itsoffset",
            str(offset),
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=220:duration=2.5:sample_rate=48000",
            "-map",
            "0:v",
            "-map",
            "1:a",
            "-vf",
            f"setsar={sar}",
        ]
        args += (
            ["-c:v", "libvpx", "-c:a", "libopus", "-live", "1", "-f", "webm"]
            if live
            else ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-f", "mp4"]
        )
        repair.run(args + ["source.bin"], folder)
        return folder

    def test_live_webm_without_duration_is_accepted(self):
        folder = self.fixture("live-webm", live=True)
        metadata = repair.probe("source.bin", folder)
        self.assertNotIn("duration", metadata["format"])
        repair.prepare(folder)
        analysis = json.loads((folder / "analysis.json").read_text("utf8"))
        self.assertAlmostEqual(analysis["duration"], 3, delta=0.08)

    def test_delayed_audio_preserves_event_position(self):
        folder = self.fixture("audio-offset", offset=0.4)
        repair.prepare(folder)
        samples, rate = repair.read_wav(folder / "analysis.wav")
        hop = int(rate * 0.01)
        rms = np.sqrt(
            np.mean(
                samples[: len(samples) // hop * hop].astype(float).reshape(-1, hop)
                ** 2,
                axis=1,
            )
        )
        audible = np.flatnonzero(rms > 500)
        self.assertGreater(len(audible), 0)
        self.assertAlmostEqual(audible[0] * 0.01, 0.4, delta=0.05)

    def test_local_preview_and_export_keep_anamorphic_display_ratio(self):
        folder = self.fixture("anamorphic", sar="4/3")
        repair.prepare(folder)
        analysis = json.loads((folder / "analysis.json").read_text("utf8"))
        (folder / "request.json").write_text('{"options": {}}', encoding="utf8")
        repair.render(folder)
        for name in ("source.bin", "original.mp4", "result.mp4"):
            with self.subTest(name=name):
                video = repair.probe(name, folder)["streams"][0]
                self.assertEqual(video["display_aspect_ratio"], "16:9")
        self.assertEqual((analysis["width"], analysis["height"]), (214, 120))


if __name__ == "__main__":
    unittest.main(verbosity=2)
