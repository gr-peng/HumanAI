import json
import math
import pathlib
import sys
import subprocess
import unittest
from unittest import mock

import cv2
import numpy as np

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from recording.processors import repair

OUT = ROOT / "tests/output/repair"


class PlanTests(unittest.TestCase):
    def analysis(self):
        return {
            "spans": [
                {
                    "id": 0,
                    "start": 0.0,
                    "end": 4.0,
                    "kind": "speech",
                    "pitch": {"flatCandidate": True},
                },
                {
                    "id": 1,
                    "start": 4.0,
                    "end": 7.0,
                    "kind": "pause",
                    "pitch": None,
                    "pauseReliable": True,
                },
                {
                    "id": 2,
                    "start": 7.0,
                    "end": 12.0,
                    "kind": "speech",
                    "pitch": {"flatCandidate": False},
                },
            ]
        }

    def test_preserves_timeline_and_bounds_tempo(self):
        plan = repair.make_plan(
            self.analysis(),
            {
                "options": {"targetRate": 140},
                "segments": [
                    {"id": 0, "text": "word " * 16, "transcriptConfirmed": True},
                    {"id": 2, "text": "word " * 5, "transcriptConfirmed": True},
                ],
            },
        )
        self.assertEqual(plan[0]["tempo"], 0.92)
        self.assertEqual(plan[1]["tempo"], 2)
        self.assertEqual(plan[2]["tempo"], 1.08)
        self.assertEqual(plan[0]["outputEnd"], plan[1]["outputStart"])
        self.assertEqual(plan[1]["outputEnd"], plan[2]["outputStart"])
        values = [
            repair.output_to_source(plan, t)
            for t in np.linspace(0, plan[-1]["outputEnd"], 300)
        ]
        self.assertTrue(all(a <= b for a, b in zip(values, values[1:])))
        self.assertAlmostEqual(values[-1], 12)

    def test_untrusted_target_nan_is_rejected(self):
        with self.assertRaises(ValueError):
            repair.make_plan(self.analysis(), {"options": {"targetRate": float("nan")}})

    def test_user_exclusion_disables_tempo_and_tone(self):
        plan = repair.make_plan(
            self.analysis(),
            {
                "options": {"tone": True},
                "segments": [{"id": 0, "text": "word " * 30, "include": False}],
            },
        )
        self.assertEqual(plan[0]["tempo"], 1)
        self.assertFalse(plan[0]["tone"])

    def test_absent_transcript_does_not_guess_speaking_rate(self):
        plan = repair.make_plan(self.analysis(), {"segments": []})
        self.assertEqual(plan[0]["tempo"], 1)
        self.assertIsNone(plan[0]["measuredRate"])

    def test_partial_unverified_transcript_is_not_accelerated(self):
        plan = repair.make_plan(
            self.analysis(), {"segments": [{"id": 0, "text": "I think that is a very"}]}
        )
        self.assertEqual(plan[0]["tempo"], 1)
        self.assertFalse(plan[0]["paceEligible"])

    def test_energy_only_gaps_are_not_automatically_shortened(self):
        a = self.analysis()
        a["spans"][1].pop("pauseReliable")
        self.assertEqual(repair.make_plan(a, {})[1]["tempo"], 1)

    def test_quiet_speech_below_old_threshold_is_preserved(self):
        samples = (
            0.001 * np.sin(2 * np.pi * 180 * np.arange(16000 * 8) / 16000) * 32768
        ).astype(np.int16)
        analysis = repair.audio_analysis(samples, 16000, 8)
        self.assertTrue(all(s["kind"] == "speech" for s in analysis["spans"]))

    def test_vad_and_word_ranges_protect_low_energy_speech(self):
        samples = np.zeros(16000 * 8, dtype=np.int16)
        speech = {
            "speechRanges": [[1, 3]],
            "words": [
                {
                    "text": " quiet",
                    "timestamp": [4, 6],
                    "probability": 0.9,
                    "avgLogprob": -0.2,
                    "noSpeechProb": 0.01,
                }
            ],
        }
        analysis = repair.audio_analysis(samples, 16000, 8, speech)
        for s in analysis["spans"]:
            if s["kind"] == "pause":
                self.assertFalse(s["start"] < 3 and s["end"] > 1)
                self.assertFalse(s["start"] < 6 and s["end"] > 4)

    def test_opposite_phase_channels_are_not_averaged_to_silence(self):
        x = np.sin(np.arange(16000) / 10) * 0.1
        self.assertIsNotNone(repair.choose_downmix(np.column_stack([x, -x]))["channel"])
        self.assertIsNone(repair.choose_downmix(np.column_stack([x, x]))["channel"])

    def test_pitch_stat_identifies_constant_voiced_tone(self):
        x = 0.2 * np.sin(2 * np.pi * 180 * np.arange(16000 * 3) / 16000)
        stats = repair.pitch_stats(x, 16000)
        self.assertTrue(stats["flatCandidate"])
        self.assertLess(abs(stats["medianHz"] - 180), 5)

    def test_missing_pose_does_not_create_movement(self):
        self.assertIsNone(repair.motion_profile([], 320, 240, 12, 0.6))
        frame = np.zeros((240, 320, 3), np.uint8)
        transformed, amount = repair.warp_body(frame, None, 1)
        self.assertTrue(np.array_equal(frame, transformed))
        self.assertEqual(amount, 0)

    def test_tilt_correction_opposes_tilt(self):
        poses = make_poses()
        profile = repair.motion_profile(poses, 320, 240, 12, 0.6)
        self.assertIsNotNone(profile)
        a = profile["samples"]
        difference = a[:, 6] - profile["baselineAngle"]
        self.assertTrue(np.all(profile["rotation"] * difference <= 1e-9))

    def test_stale_pose_is_not_warped(self):
        profile = repair.motion_profile(make_poses(), 320, 240, 12, 0.6)
        frame = np.zeros((240, 320, 3), np.uint8)
        _, amount = repair.warp_body(frame, profile, 30)
        self.assertEqual(amount, 0)

    def test_user_cuts_remove_both_sides_of_the_shared_timeline(self):
        analysis = self.analysis()
        plan = repair.make_plan(
            analysis,
            {
                "options": {"pace": False, "pauses": False},
                "cuts": [{"start": 1.0, "end": 2.0}, {"start": 3.5, "end": 7.5}],
            },
        )
        self.assertEqual(
            [(p["start"], p["end"]) for p in plan],
            [(0.0, 1.0), (2.0, 3.5), (7.5, 12.0)],
        )
        self.assertAlmostEqual(plan[-1]["outputEnd"], 7.0)
        self.assertEqual(repair.output_to_source(plan, 1.0), 2.0)
        self.assertEqual(repair.output_to_source(plan, 2.5), 7.5)
        for a, b in zip(plan, plan[1:]):
            self.assertEqual(a["outputEnd"], b["outputStart"])

    def test_cut_validation_rejects_invalid_or_empty_output(self):
        for cuts in [
            [{"start": float("nan"), "end": 2}],
            [{"start": -1, "end": 2}],
            [{"start": 2, "end": 1}],
            [{"start": 0, "end": 12}],
        ]:
            with self.assertRaises(ValueError):
                repair.make_plan(self.analysis(), {"cuts": cuts})
        merged = repair.validated_cuts(
            self.analysis(), {"cuts": [{"start": 1, "end": 3}, {"start": 2, "end": 4}]}
        )
        self.assertEqual(len(merged), 1)
        self.assertEqual(merged[0]["end"], 4)


def make_poses():
    poses = []
    for t in np.arange(0, 12, 0.2):
        shift = 0.045 * math.sin(t * 2)
        points = [[0.5, 0.5, 0.0] for _ in range(33)]
        for i, x, y in [
            (11, 0.37 + shift, 0.3),
            (12, 0.63 + shift, 0.3),
            (23, 0.40, 0.68),
            (24, 0.60, 0.68),
        ]:
            points[i] = [x, y, 0.95]
        poses.append({"time": float(t), "points": points})
    return poses


def integration():
    OUT.mkdir(parents=True, exist_ok=True)
    cancel = OUT / "cancel"
    if cancel.exists():
        cancel.unlink()
    samples = np.arange(12 * 48000) / 48000
    sound = 0.05 * np.sin(2 * np.pi * 180 * samples)
    sound[(samples >= 4) & (samples < 7)] = 0
    for mark in [2, 9]:
        selected = (samples >= mark) & (samples < mark + 0.12)
        sound[selected] += 0.6 * np.sin(2 * np.pi * 900 * samples[selected])
    repair.write_wav(OUT / "markers.wav", np.int16(sound * 32767))
    writer = cv2.VideoWriter(
        str(OUT / "markers.avi"), cv2.VideoWriter_fourcc(*"MJPG"), 25, (320, 240)
    )
    for i in range(300):
        t = i / 25
        frame = np.full((240, 320, 3), 35, np.uint8)
        for x in range(0, 320, 20):
            cv2.line(frame, (x, 0), (x, 239), (65, 65, 65), 1)
        for y in range(0, 240, 20):
            cv2.line(frame, (0, y), (319, y), (65, 65, 65), 1)
        x = 160 + int(14 * math.sin(t * 2))
        cv2.circle(frame, (x, 55), 20, (140, 190, 160), -1)
        cv2.line(frame, (x, 75), (160, 170), (140, 190, 160), 8)
        cv2.line(frame, (x - 40, 90), (x + 40, 90), (140, 190, 160), 5)
        if any(mark <= t < mark + 0.12 for mark in [2, 9]):
            frame[5:25, 5:25] = 255
        writer.write(frame)
    writer.release()
    repair.run(
        [
            repair.FFMPEG,
            "-y",
            "-v",
            "error",
            "-i",
            "markers.avi",
            "-i",
            "markers.wav",
            "-c:v",
            "libx264",
            "-crf",
            "18",
            "-c:a",
            "aac",
            "-f",
            "mp4",
            "source.bin",
        ],
        OUT,
    )
    with mock.patch.object(repair, "offline_speech", return_value=None):
        repair.prepare(OUT)
    analysis = json.loads((OUT / "analysis.json").read_text())
    # Synthetic silence is known ground truth, not a claim about VAD accuracy.
    for span in analysis["spans"]:
        if span["kind"] == "pause":
            span["pauseReliable"] = True
    (OUT / "analysis.json").write_text(json.dumps(analysis))
    segments = [
        {
            "id": s["id"],
            "text": "word " * round((s["end"] - s["start"]) * 3),
            "include": True,
            "transcriptConfirmed": True,
        }
        for s in analysis["spans"]
        if s["kind"] == "speech"
    ]
    request = {
        "options": {
            "pace": True,
            "pauses": True,
            "level": False,
            "motion": True,
            "tone": True,
            "targetRate": 140,
        },
        "segments": segments,
        "poses": make_poses(),
        "cuts": [
            {"start": 3.0, "end": 3.4, "reason": "test user-confirmed retake cut"}
        ],
    }
    (OUT / "request.json").write_text(json.dumps(request))
    repair.render(OUT)
    report = json.loads((OUT / "report.json").read_text())
    assert report["durationDifferenceMs"] <= 40, report
    assert report["motionApplied"] and report["video"]["warpedFrames"] > 0
    assert report["toneAppliedSegments"] > 0
    assert report["removedSourceSeconds"] == 0.4
    assert report["generatedWords"] is False
    output, rate = repair.read_wav(OUT / "result.wav")
    assert len(output) == sum(s["outputSamples"] for s in report["timeMap"])
    # Independent AV event check: detect visible pulses and audible pulses after repair.
    video = cv2.VideoCapture(str(OUT / "result.mp4"))
    video_peaks = []
    idx = 0
    last = False
    while True:
        ok, frame = video.read()
        if not ok:
            break
        bright = np.mean(frame[8:20, 8:20]) > 180
        if bright and not last:
            video_peaks.append(idx / 25)
        last = bright
        idx += 1
    video.release()
    hop = 240
    energy = np.sqrt(
        np.mean(
            np.pad(output.astype(float) / 32768, (0, (-len(output)) % hop)).reshape(
                -1, hop
            )
            ** 2,
            axis=1,
        )
    )
    flags = energy > 0.20
    audio_peaks = []
    for i in range(len(flags)):
        if flags[i] and (i == 0 or not flags[i - 1]):
            t = i * hop / rate
            if not audio_peaks or t - audio_peaks[-1] > 0.30:
                audio_peaks.append(t)
    assert len(video_peaks) == 2 and len(audio_peaks) == 2, (video_peaks, audio_peaks)
    errors = [abs(v - a) * 1000 for v, a in zip(video_peaks, audio_peaks)]
    assert max(errors) < 80, errors
    evidence = {
        "fixture": "Synthetic grid + figure + 180 Hz voiced tone with AV marker pulses; not a human-quality test",
        "audioPulseTimes": audio_peaks,
        "videoPulseTimes": video_peaks,
        "eventSyncErrorsMs": errors,
        "durationDifferenceMs": report["durationDifferenceMs"],
        "toneSegments": report["toneAppliedSegments"],
        "warpedFrames": report["video"]["warpedFrames"],
    }
    (OUT / "verification.json").write_text(json.dumps(evidence, indent=2))
    print(json.dumps(evidence, indent=2))


if __name__ == "__main__":
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(PlanTests)
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    if not result.wasSuccessful():
        raise SystemExit(1)
    integration()
