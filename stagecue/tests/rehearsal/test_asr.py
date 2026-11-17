"""Rehearsal protocol/lifecycle tests; no model download or GPU is required."""

import base64
import os
from pathlib import Path
import subprocess
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import numpy as np

from stagecue.rehearsal.asr.engine import (
    ResultSession,
    SAMPLE_RATE,
    WhisperSession,
    ZipformerSession,
    token_words,
    repeated_context_prefix,
    create_engine,
)
from stagecue.rehearsal.asr.service import RecognitionService
from stagecue.rehearsal.asr.casing import DisplayCasing, project_case, load_casing_model


class CasingModel:
    def __init__(self):
        self.inputs = []

    def add_punctuation_with_case(self, text):
        self.inputs.append(text)
        return text[:1].upper() + text[1:] + "."


def mock_engine(recognizer=None):
    return SimpleNamespace(
        recognizer=recognizer or Recognizer(), casing_model=CasingModel()
    )


class Stream:
    def __init__(self):
        self.inputs = []
        self.finished = False

    def accept_waveform(self, rate, samples):
        self.inputs.append((rate, len(samples)))

    def input_finished(self):
        self.finished = True


class Recognizer:
    def __init__(self):
        self.result = SimpleNamespace(
            text="HELLO WORLD",
            tokens=[" HEL", "LO", " WORLD"],
            timestamps=[0.2, 0.3, 0.6],
            start_time=0,
        )
        self.endpoint = False
        self.ready = True

    def create_stream(self):
        return Stream()

    def is_ready(self, stream):
        return self.ready

    def decode_stream(self, stream):
        self.ready = False

    def get_result_all(self, stream):
        return self.result

    def is_endpoint(self, stream):
        return self.endpoint

    def reset(self, stream):
        self.result = SimpleNamespace(text="", tokens=[], timestamps=[], start_time=0.8)


class ASRTests(unittest.TestCase):
    def test_case_projection_preserves_punctuation_unicode_and_utf16_offsets(self):
        raw = "  I\tMET NASA, IN LONDON! 😀 ÉCOLE 2.0"
        display = project_case(raw, "I met NASA in London école 20.")
        self.assertEqual(display, "  I\tmet NASA, in London! 😀 École 2.0")
        self.assertEqual(len(raw.encode("utf-16-le")), len(display.encode("utf-16-le")))
        self.assertEqual(len(raw), len(display))
        with self.assertRaisesRegex(ValueError, "changed"):
            project_case("WE WE", "We.")

    def test_casing_cache_bounds_append_work_and_recases_old_revisions(self):
        model = CasingModel()
        casing = DisplayCasing(model)
        text = " ".join(["WORD"] * 4500)
        first = casing.render(text)
        self.assertEqual(len(text), len(first))
        before = len(model.inputs)
        self.assertEqual(casing.render(text), first)
        self.assertEqual(len(model.inputs), before)
        appended = casing.render(text + " NEXT")
        self.assertEqual(len(model.inputs) - before, 1)
        self.assertTrue(all(len(value.split()) <= 128 for value in model.inputs))
        self.assertEqual(appended.lower(), (text + " NEXT").lower())
        revised = casing.render("CHANGED " + text[5:] + " NEXT")
        self.assertTrue(revised.startswith("Changed "))
        self.assertEqual(revised.lower(), ("CHANGED " + text[5:] + " NEXT").lower())
        casing.reset()
        self.assertEqual(casing.render("NEXT RESULT"), "Next result")

    def test_casing_model_missing_files_explains_local_setup(self):
        with patch("stagecue.rehearsal.asr.casing.Path.is_file", return_value=False):
            with self.assertRaisesRegex(
                FileNotFoundError, "setup_models.py --engine zipformer"
            ):
                load_casing_model("unused-test-directory")

    @unittest.skipUnless(
        os.environ.get("STAGECUE_ASR_MODEL_TESTS") == "1",
        "explicit local-model regression",
    )
    def test_real_zipformer_does_not_cut_england_at_twenty_seconds(self):
        root = Path(__file__).resolve().parents[3]
        decoded = subprocess.run(
            [
                str(root / ".tools/ffmpeg/bin/ffmpeg.exe"),
                "-v",
                "error",
                "-i",
                str(root / "test-data/rehearsal/audio/asr-en-01.flac"),
                "-f",
                "f32le",
                "-ac",
                "1",
                "-ar",
                "16000",
                "pipe:1",
            ],
            capture_output=True,
            check=True,
        )
        audio = np.frombuffer(decoded.stdout, dtype="<f4")
        session = create_engine().create_session("long-english")
        events = []
        for start in range(0, len(audio), 3200):
            events.extend(session.accept(audio[start : start + 3200], start))
        events.extend(session.finish())
        finals = [event for event in events if event["state"] == "final"]
        self.assertEqual(
            len(finals), 1, "This speech has no 0.8-second pause before its end"
        )
        self.assertGreater(finals[0]["end"], 23)
        words = finals[0]["text"].upper().split()
        self.assertEqual(words.count("ENGLAND"), 2)
        self.assertNotIn("ENG", words)
        self.assertNotIn("LAND", words)

    def test_subwords_merge_without_inventing_word_ends(self):
        words = token_words(
            [" HE", "LLO", " ", "WOR", "LD", "▁AGAIN"],
            [0.1, 0.2, 0.3, 0.4, 0.5, 0.9],
            5,
            5.8,
        )
        self.assertEqual([w["text"] for w in words], ["HELLO", "WORLD", "AGAIN"])
        self.assertAlmostEqual(words[1]["start"], 5.4)
        self.assertIsNone(words[2]["start"])
        self.assertTrue(all(w["end"] is None for w in words))

    def test_revisions_and_stability_do_not_append_results(self):
        session = ResultSession("one", 0)
        words = [
            {"text": text, "start": None, "end": None} for text in ["hello", "world"]
        ]
        first = session._event(words, "hello world", 5, "test")[0]
        stable = session._event(words, "hello world", 5, "test")[0]
        self.assertEqual((first["state"], stable["state"]), ("partial", "stable"))
        self.assertEqual(first["resultId"], stable["resultId"])
        self.assertEqual(stable["revision"], 2)
        self.assertEqual(stable["stableText"], "hello")
        self.assertEqual(first["stableWordCount"], 0)
        self.assertEqual(stable["stableWordCount"], 1)
        self.assertEqual(session._event(words, "hello world", 5, "test"), [])
        final = session._event(words, "hello world", 5, "test", final=True)[0]
        self.assertEqual(final["stableText"], "hello world")
        self.assertEqual(final["stableWordCount"], len(final["words"]))

    def test_stable_word_count_tracks_revisions_and_preserves_true_repeated_words(self):
        session = ResultSession("one", 0)
        words = [
            {"text": text, "start": None, "end": None} for text in ["we", "we", "agree"]
        ]
        session._event(words, "we we agree", 0, "test")
        stable = session._event(words, "we we agree", 0, "test")[0]
        self.assertEqual(stable["stableWordCount"], 2)
        cased_words = [{**word, "text": word["text"].upper()} for word in words]
        cased = session._event(cased_words, "WE WE AGREE", 0, "test")[0]
        self.assertEqual(cased["resultId"], stable["resultId"])
        self.assertEqual(cased["stableWordCount"], 2)
        revised = [{**words[0]}, {**words[1], "text": "all"}, {**words[2]}]
        changed = session._event(revised, "we all agree", 0, "test")[0]
        self.assertEqual(changed["stableWordCount"], 1)
        final = session._event(revised, "we all agree", 0, "test", final=True)[0]
        self.assertEqual(final["stableWordCount"], 3)

    def test_gap_overlap_and_invalid_audio_are_rejected_without_advancing(self):
        session = ResultSession("one", 0)
        session._accept(np.zeros(1600), 0)
        for position in [0, 1700]:
            with self.assertRaisesRegex(ValueError, "gap or overlap"):
                session._accept(np.zeros(1600), position)
        with self.assertRaises(ValueError):
            session._accept(np.array([np.nan]), 1600)
        self.assertEqual(session.samples, 1600)

    def test_endpoint_keeps_unprocessed_audio_boundary_and_unique_result_id(self):
        recognizer = Recognizer()
        recognizer.endpoint = True
        session = ZipformerSession(mock_engine(recognizer), "one", 3)
        final = session.accept(np.zeros(16000), 0)[0]
        self.assertEqual(final["state"], "final")
        self.assertEqual(final["start"], 3)
        self.assertAlmostEqual(final["end"], 3.8)
        self.assertEqual(final["audioEnd"], 4)
        self.assertEqual(final["text"], "HELLO WORLD")
        self.assertEqual(final["displayText"], "Hello world")
        self.assertEqual([word["text"] for word in final["words"]], ["HELLO", "WORLD"])
        recognizer.endpoint = False
        recognizer.ready = True
        recognizer.result = SimpleNamespace(
            text="NEXT", tokens=[" NEXT"], timestamps=[0.3], start_time=0.8
        )
        next_event = session.accept(np.zeros(16000), 16000)[0]
        self.assertNotEqual(next_event["resultId"], final["resultId"])
        self.assertAlmostEqual(next_event["start"], final["end"])
        self.assertAlmostEqual(next_event["words"][0]["start"], 4.1)
        self.assertEqual(next_event["displayText"], "Next")

    def test_finish_padding_does_not_extend_session_audio(self):
        recognizer = Recognizer()
        session = ZipformerSession(mock_engine(recognizer), "one", 2)
        session.accept(np.zeros(16000), 0)
        stream = session.stream
        final = session.finish()[0]
        self.assertTrue(stream.finished)
        self.assertGreater(sum(n for _, n in stream.inputs), 16000)
        self.assertEqual(final["end"], 3)
        self.assertEqual(final["audioEnd"], 3)
        self.assertIsNone(session.stream)
        self.assertEqual(session.finish(), [])
        with self.assertRaisesRegex(ValueError, "closed"):
            session.accept(np.zeros(1600), 16000)

    def test_whisper_window_overlap_does_not_duplicate_final_words(self):
        class Model:
            def transcribe(model, audio):
                offset = session.buffer_start / SAMPLE_RATE
                end = offset + len(audio) / SAMPLE_RATE
                return [
                    SimpleNamespace(
                        word=f"word{i}", start=i - 0.8 - offset, end=i - 0.2 - offset
                    )
                    for i in range(1, 11)
                    if i - 0.8 >= offset and i - 0.2 <= end
                ]

        session = WhisperSession(Model(), "one", 0)
        events = []
        for index in range(10):
            events.extend(
                session.accept(
                    np.full(SAMPLE_RATE, 0.1, dtype=np.float32), index * SAMPLE_RATE
                )
            )
        events.extend(session.finish())
        finals = [event for event in events if event["state"] == "final"]
        self.assertGreaterEqual(len(finals), 2)
        self.assertEqual(
            " ".join(event["text"] for event in finals),
            " ".join(f"word{i}" for i in range(1, 11)),
        )
        self.assertEqual(finals[0]["end"], finals[1]["start"])
        self.assertEqual(finals[-1]["audioEnd"], 10)
        self.assertEqual(session.buffer.size, 0)

    def test_whisper_overlap_uses_audio_intervals_and_retains_a_real_repeat(self):
        old = [
            {"text": "with", "start": 6.0, "end": 6.4},
            {"text": "which", "start": 6.4, "end": 6.72},
        ]
        current = [
            {"text": "Which,", "start": 6.3, "end": 6.78},
            {"text": "which", "start": 6.8, "end": 7.1},
            {"text": "she", "start": 7.1, "end": 7.3},
        ]
        self.assertEqual(repeated_context_prefix(old, current, 6.72), 1)
        self.assertEqual(repeated_context_prefix(old, current[1:], 6.72), 0)
        # A new word with slight timestamp jitter across the old boundary is
        # retained when it occupies different audio, despite identical spelling.
        current[1]["start"] = 6.70
        self.assertEqual(repeated_context_prefix(old, current[1:], 6.72), 0)

    def test_whisper_inference_drops_old_context_but_commits_true_boundary_repeat(self):
        class Model:
            def transcribe(self, audio):
                return [
                    SimpleNamespace(word="which", start=0.08, end=0.56),
                    SimpleNamespace(word="which", start=0.58, end=0.88),
                    SimpleNamespace(word="she", start=0.88, end=1.08),
                ]

        session = WhisperSession(Model(), "one", 0)
        session.segment_start = 6.72
        session.buffer_start = round(6.22 * SAMPLE_RATE)
        session.samples = 8 * SAMPLE_RATE
        session.buffer = np.full(
            session.samples - session.buffer_start, 0.1, dtype=np.float32
        )
        session.has_voice = True
        session.committed_context = [{"text": "which", "start": 6.4, "end": 6.72}]
        final = session.finish()[0]
        self.assertEqual(final["text"], "which she")
        self.assertAlmostEqual(final["words"][0]["start"], 6.8)

    def test_whisper_partial_context_word_does_not_block_boundary_matching(self):
        class Model:
            def transcribe(self, audio):
                return [
                    SimpleNamespace(word="tribe", start=0.0, end=0.32),
                    SimpleNamespace(word="of", start=0.32, end=0.52),
                    SimpleNamespace(word="of", start=0.54, end=0.8),
                    SimpleNamespace(word="a", start=0.8, end=1.0),
                ]

        session = WhisperSession(Model(), "one", 0)
        session.segment_start = 13.48
        session.buffer_start = round(12.98 * SAMPLE_RATE)
        session.samples = 15 * SAMPLE_RATE
        session.buffer = np.full(
            session.samples - session.buffer_start, 0.1, dtype=np.float32
        )
        session.has_voice = True
        session.committed_context = [
            {"text": "diatribe", "start": 12.54, "end": 13.3},
            {"text": "of", "start": 13.3, "end": 13.48},
        ]
        final = session.finish()[0]
        self.assertEqual(final["text"], "of a")
        self.assertAlmostEqual(final["words"][0]["start"], 13.52)

    def test_service_sessions_cancel_finish_and_limit(self):
        class Engine:
            def create_session(self, session_id, audio_origin=0):
                return ZipformerSession(mock_engine(), session_id, audio_origin)

        service = RecognitionService(Engine())
        for index in range(4):
            service.handle({"id": index, "type": "start", "sessionId": str(index)})
        with self.assertRaisesRegex(ValueError, "four"):
            service.handle({"type": "start", "sessionId": "fifth"})
        original = service.sessions["0"]
        service.handle({"type": "cancel", "sessionId": "0"})
        self.assertTrue(original.closed)
        service.handle({"type": "start", "sessionId": "new", "audioOrigin": 4})
        reply = service.handle(
            {
                "id": 9,
                "type": "audio",
                "sessionId": "new",
                "startSample": 0,
                "audio": base64.b64encode(
                    np.zeros(16000, dtype="<f4").tobytes()
                ).decode(),
            }
        )
        self.assertEqual(reply["id"], 9)
        self.assertEqual(reply["events"][0]["start"], 4)
        service.handle({"type": "finish", "sessionId": "new"})
        with self.assertRaisesRegex(ValueError, "closed"):
            service.handle({"type": "audio", "sessionId": "new"})
        service.close()
        self.assertEqual(service.sessions, {})

    def test_service_casing_failure_preserves_asr_until_finish_and_new_session(self):
        for failure in ("changed-letters", "exception"):
            with self.subTest(failure=failure):

                class Model:
                    calls = 0

                    def add_punctuation_with_case(self, text):
                        self.calls += 1
                        if self.calls == 1:
                            if failure == "exception":
                                raise RuntimeError("casing inference failed")
                            return "Hello."
                        return "Hello world."

                model = Model()

                class Engine:
                    def create_session(self, session_id, audio_origin=0):
                        return ZipformerSession(
                            SimpleNamespace(
                                recognizer=Recognizer(), casing_model=model
                            ),
                            session_id,
                            audio_origin,
                        )

                service = RecognitionService(Engine())
                audio = base64.b64encode(
                    np.zeros(SAMPLE_RATE, dtype="<f4").tobytes()
                ).decode()
                service.handle({"type": "start", "sessionId": "one"})
                session = service.sessions["one"]
                session.recognizer.endpoint = True
                original_result = session.recognizer.result
                first = service.handle(
                    {
                        "type": "audio",
                        "sessionId": "one",
                        "startSample": 0,
                        "audio": audio,
                    }
                )["events"]
                self.assertIs(service.sessions["one"], session)
                self.assertFalse(session.closed)
                # An endpoint resets the display cache but must not retry the
                # failed model during the same rehearsal session.
                session.recognizer.endpoint = False
                session.recognizer.ready = True
                original_result.start_time = 0.8
                session.recognizer.result = original_result
                second = service.handle(
                    {
                        "type": "audio",
                        "sessionId": "one",
                        "startSample": SAMPLE_RATE,
                        "audio": audio,
                    }
                )["events"]
                self.assertIs(service.sessions["one"], session)
                final = service.handle(
                    {
                        "type": "finish",
                        "sessionId": "one",
                    }
                )["events"]
                for events in (first, second, final):
                    self.assertEqual(len(events), 1)
                    event = events[0]
                    self.assertEqual(event["text"], "HELLO WORLD")
                    self.assertEqual(event["displayText"], event["text"])
                    self.assertEqual(
                        event["displayWarning"],
                        "大小写整理暂不可用，本轮保留识别原文。",
                    )
                self.assertEqual(final[0]["state"], "final")
                self.assertEqual(model.calls, 1)
                self.assertTrue(session.closed)
                self.assertIsNone(session.stream)
                self.assertNotIn("one", service.sessions)
                service.handle({"type": "start", "sessionId": "two"})
                resumed = service.handle(
                    {
                        "type": "audio",
                        "sessionId": "two",
                        "startSample": 0,
                        "audio": audio,
                    }
                )["events"][0]
                self.assertEqual(resumed["text"], "HELLO WORLD")
                self.assertEqual(resumed["displayText"], "Hello world")
                self.assertNotIn("displayWarning", resumed)
                self.assertEqual(model.calls, 2)
                service.close()

    def test_service_audio_failure_closes_stream_instead_of_continuing_after_gap(self):
        class Engine:
            def create_session(self, session_id, audio_origin=0):
                return ZipformerSession(mock_engine(), session_id, audio_origin)

        service = RecognitionService(Engine())
        service.handle({"type": "start", "sessionId": "one"})
        stream = service.sessions["one"]
        with self.assertRaisesRegex(ValueError, "gap or overlap"):
            service.handle(
                {
                    "type": "audio",
                    "sessionId": "one",
                    "startSample": 1600,
                    "audio": base64.b64encode(
                        np.zeros(1600, dtype="<f4").tobytes()
                    ).decode(),
                }
            )
        self.assertTrue(stream.closed)
        self.assertNotIn("one", service.sessions)


if __name__ == "__main__":
    unittest.main()
