import json
import pathlib
import sys
import unittest
import numpy as np

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from recording.processors import cloud


class CloudAssemblyTests(unittest.TestCase):
    def test_audio_changes_only_inside_selected_sentence(self):
        original = np.full(cloud.RATE * 6, 2000, dtype="<i2")
        replacement = np.full(cloud.RATE * 3, -2000, dtype="<i2")
        out = cloud.blend_audio(original, replacement, 1, 4)
        np.testing.assert_array_equal(out[: cloud.RATE], original[: cloud.RATE])
        np.testing.assert_array_equal(out[cloud.RATE * 4 :], original[cloud.RATE * 4 :])
        self.assertEqual(out[cloud.RATE * 2], -2000)
        self.assertEqual(out[cloud.RATE], 2000)

    def test_real_ffmpeg_fit_and_insert_keep_timeline(self):
        folder = ROOT / "tests/output/cloud"
        folder.mkdir(parents=True, exist_ok=True)
        edit = {
            "start": 1.04,
            "end": 4.04,
            "text": "Synthetic test, not a cloned voice.",
        }
        (folder / "analysis.json").write_text(
            json.dumps({"duration": 6, "width": 320, "height": 240}), encoding="utf-8"
        )
        (folder / "cloud-edit.json").write_text(
            json.dumps(
                {
                    "edit": edit,
                    "estimate": {"tts": 0.1, "sync": 1},
                    "providerJobId": "mock-only",
                }
            ),
            encoding="utf-8",
        )
        cloud.run(
            [
                cloud.FFMPEG,
                "-y",
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=320x240:rate=25:duration=6",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=400:duration=6",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-t",
                "6",
                "original.mp4",
            ],
            folder,
        )
        cloud.run(
            [
                cloud.FFMPEG,
                "-y",
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=600:duration=3",
                "-c:a",
                "libmp3lame",
                "cloud-tts.mp3",
            ],
            folder,
        )
        cloud.preview(folder, edit)
        self.assertFalse(
            any(
                s["codec_type"] == "audio"
                for s in cloud.probe("cloud-input.mp4", folder)["streams"]
            )
        )
        cloud.run(
            [
                cloud.FFMPEG,
                "-y",
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=green:size=320x240:rate=25:duration=3",
                "-an",
                "-c:v",
                "libx264",
                "cloud-generated.mp4",
            ],
            folder,
        )
        cloud.assemble(folder, edit)
        report = json.loads((folder / "cloud-report.json").read_text(encoding="utf-8"))
        self.assertLessEqual(report["durationDifferenceMs"], 40)
        self.assertAlmostEqual(
            cloud.duration("cloud-result.mp4", folder), 6, delta=0.05
        )
        original, _ = cloud.read_wav(folder / "cloud-original.wav")
        output, _ = cloud.read_wav(folder / "cloud-result.wav")
        np.testing.assert_array_equal(
            original[: round(edit["start"] * cloud.RATE)],
            output[: round(edit["start"] * cloud.RATE)],
        )
        np.testing.assert_array_equal(
            original[round(edit["end"] * cloud.RATE) :],
            output[round(edit["end"] * cloud.RATE) :],
        )
        self.assertFalse(report["generatedGestures"])
        print(
            "Synthetic AV test duration difference (ms):",
            report["durationDifferenceMs"],
        )


if __name__ == "__main__":
    unittest.main()
