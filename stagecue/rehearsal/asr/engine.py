"""English rehearsal recognition. Models are shared; recognition streams are not."""

import math
import os
from pathlib import Path
import re
import time

import numpy as np

from .casing import CASING_NAME, DisplayCasing, load_casing_model

SAMPLE_RATE = 16000
MODEL_ROOT = Path(__file__).resolve().parents[2] / "models" / "rehearsal"
ZIPFORMER_NAME = "sherpa-onnx-streaming-zipformer-en-2023-06-21"


def token_words(tokens, timestamps, offset, audio_end):
    """Join space-prefixed English subwords; token starts are not word ends."""
    words = []
    current = None
    boundary = True
    for index, token in enumerate(tokens):
        stamp = timestamps[index] if index < len(timestamps) else None
        start = offset + stamp if stamp is not None and math.isfinite(stamp) else None
        if start is not None and not offset <= start <= audio_end:
            start = None
        for part in re.split(r"(\s+)", token.replace("▁", " ")):
            if not part:
                continue
            if part.isspace():
                boundary = True
            elif boundary or current is None:
                current = {
                    "text": part,
                    "start": start,
                    "end": None,
                    "timingSource": "zipformer-token-start",
                }
                words.append(current)
                boundary = False
            else:
                current["text"] += part
    return words


def common_prefix(previous, current):
    count = 0
    for old, new in zip(previous, current):
        if old["text"].strip().casefold() != new["text"].strip().casefold():
            break
        count += 1
    return count


def repeated_context_prefix(committed, current, boundary):
    """Identify a re-decoded overlap, without deleting newly spoken repetitions.

    Match only a suffix of the committed context against the new leading words.
    Text alone is insufficient: each pair must predominantly cover the same
    audio interval, and the new word must begin before the committed boundary.
    """

    def same_audio_word(old, new):
        key = lambda text: re.sub(r"^\W+|\W+$", "", text).casefold()
        if key(old["text"]) != key(new["text"]) or new["start"] >= boundary:
            return False
        overlap = min(old["end"], new["end"]) - max(old["start"], new["start"])
        duration = min(old["end"] - old["start"], new["end"] - new["start"])
        return duration > 0 and overlap >= duration / 2

    for count in range(min(len(committed), len(current)), 0, -1):
        if all(
            same_audio_word(old, new)
            for old, new in zip(committed[-count:], current[:count])
        ):
            return count
    return 0


class ResultSession:
    def __init__(self, session_id, audio_origin):
        if not math.isfinite(audio_origin) or audio_origin < 0:
            raise ValueError("audioOrigin must be a nonnegative session time")
        self.session_id = session_id
        self.origin = audio_origin
        self.samples = 0
        self.closed = False
        self.ordinal = 0
        self.segment_start = audio_origin
        self._new_result()

    @property
    def audio_end(self):
        return self.origin + self.samples / SAMPLE_RATE

    def _new_result(self):
        self.ordinal += 1
        self.revision = 0
        self.previous = []
        self.last_signature = None

    def _accept(self, audio, start_sample):
        if self.closed:
            raise ValueError("Recognition session is closed")
        if type(start_sample) is not int or start_sample != self.samples:
            raise ValueError(
                f"Audio gap or overlap: expected startSample {self.samples}"
            )
        audio = np.asarray(audio, dtype=np.float32)
        if audio.ndim != 1 or not 0 < audio.size <= SAMPLE_RATE:
            raise ValueError(
                "Audio must contain up to one second of mono 16 kHz samples"
            )
        if not np.isfinite(audio).all() or np.max(np.abs(audio)) > 1.01:
            raise ValueError("Audio samples must be finite and normalized to [-1, 1]")
        self.samples += audio.size
        return audio

    def _event(
        self, words, text, inference_ms, timing_source, *, final=False, end=None
    ):
        # Agreement is an application rule, not a model confidence score. Keep the
        # last word provisional because a later subword can still extend it.
        stable_count = (
            len(words)
            if final
            else min(common_prefix(self.previous, words), max(0, len(words) - 1))
        )
        stable_text = " ".join(word["text"].strip() for word in words[:stable_count])
        state = "final" if final else "stable" if stable_count else "partial"
        signature = (text, stable_text, state)
        self.previous = [dict(word) for word in words]
        if not final and (not text or signature == self.last_signature):
            return []
        self.last_signature = signature
        self.revision += 1
        return [
            {
                "sessionId": self.session_id,
                "resultId": f"{self.session_id}:{self.ordinal}",
                "revision": self.revision,
                "state": state,
                "start": self.segment_start,
                "end": self.audio_end if end is None else end,
                "text": text,
                "displayText": text,
                "stableText": stable_text,
                "stableWordCount": stable_count,
                "words": words,
                "audioEnd": self.audio_end,
                "inferenceMs": inference_ms,
                "timingSource": timing_source,
            }
        ]

    def close(self):
        self.closed = True
        self.previous = []


class ZipformerEngine:
    def __init__(self, model_dir=None, threads=2):
        import sherpa_onnx

        directory = Path(model_dir) if model_dir else MODEL_ROOT / ZIPFORMER_NAME
        files = {
            "tokens": "tokens.txt",
            "encoder": "encoder-epoch-99-avg-1.int8.onnx",
            "decoder": "decoder-epoch-99-avg-1.onnx",
            "joiner": "joiner-epoch-99-avg-1.int8.onnx",
        }
        missing = [
            filename
            for filename in files.values()
            if not (directory / filename).is_file()
        ]
        if missing:
            raise FileNotFoundError(
                f"Missing Zipformer files: {', '.join(missing)}. Run rehearsal/asr/setup_models.py --engine zipformer"
            )
        self.casing_model = load_casing_model(MODEL_ROOT)
        self.recognizer = sherpa_onnx.OnlineRecognizer.from_transducer(
            **{name: str(directory / filename) for name, filename in files.items()},
            num_threads=threads,
            sample_rate=SAMPLE_RATE,
            provider="cpu",
            decoding_method="greedy_search",
            enable_endpoint_detection=True,
            rule1_min_trailing_silence=2.4,
            rule2_min_trailing_silence=0.8,
            # A time-only endpoint can cut a still-growing BPE word (ENG/LAND).
            # Natural pauses finalize speech; the application's round limit is
            # also 30 minutes, so no earlier hard reset interrupts the decoder.
            rule3_min_utterance_length=1800,
        )
        self.info = {
            "engine": "zipformer",
            "model": ZIPFORMER_NAME,
            "device": "cpu",
            "computeType": "int8 encoder/joiner; fp32 decoder",
            "threads": threads,
            "runtime": f"sherpa-onnx {sherpa_onnx.__version__}",
            "sampleRate": SAMPLE_RATE,
            "displayCasing": {"model": CASING_NAME, "threads": 1, "windowWords": 128},
            "endpoint": {
                "silenceSeconds": 2.4,
                "speechTrailingSilenceSeconds": 0.8,
                "maxUtteranceSeconds": 1800,
            },
        }

    def create_session(self, session_id, audio_origin=0):
        return ZipformerSession(self, session_id, audio_origin)

    def warmup(self):
        self.casing_model.add_punctuation_with_case("how are you i am fine thank you")
        session = self.create_session("warmup")
        session.accept(np.zeros(SAMPLE_RATE, dtype=np.float32), 0)
        session.finish()


class ZipformerSession(ResultSession):
    def __init__(self, engine, session_id, audio_origin):
        super().__init__(session_id, audio_origin)
        self.recognizer = engine.recognizer
        self.casing = DisplayCasing(engine.casing_model)
        self.display_warning = None
        self.stream = self.recognizer.create_stream()

    def _decode(self):
        count = 0
        while self.recognizer.is_ready(self.stream):
            self.recognizer.decode_stream(self.stream)
            count += 1
        return count

    def _result(self, result, elapsed, final=False, end=None):
        words = token_words(
            result.tokens,
            result.timestamps,
            self.origin + result.start_time,
            self.audio_end,
        )
        events = self._event(
            words,
            result.text.strip(),
            elapsed,
            "zipformer-token-start",
            final=final,
            end=end,
        )
        for event in events:
            before = time.perf_counter()
            if self.display_warning is None:
                try:
                    event["displayText"] = self.casing.render(event["text"])
                except Exception:
                    self.display_warning = "大小写整理暂不可用，本轮保留识别原文。"
                    self.casing.reset()
            if self.display_warning is not None:
                event["displayText"] = event["text"]
                event["displayWarning"] = self.display_warning
            event["inferenceMs"] += (time.perf_counter() - before) * 1000
        return events

    def accept(self, audio, start_sample):
        audio = self._accept(audio, start_sample)
        before = time.perf_counter()
        self.stream.accept_waveform(SAMPLE_RATE, audio)
        decoded = self._decode()
        if not decoded:
            return []
        result = self.recognizer.get_result_all(self.stream)
        elapsed = (time.perf_counter() - before) * 1000
        if self.recognizer.is_endpoint(self.stream):
            self.recognizer.reset(self.stream)
            # reset retains unprocessed audio and encoder context. Its segment
            # offset is the consumed model-frame boundary, not callback arrival.
            boundary = min(
                self.audio_end,
                self.origin + self.recognizer.get_result_all(self.stream).start_time,
            )
            events = self._result(result, elapsed, final=True, end=boundary)
            self.segment_start = boundary
            self._new_result()
            self.casing.reset()
            return events
        return self._result(result, elapsed)

    def finish(self):
        if self.closed:
            return []
        before = time.perf_counter()
        # Right context is needed by streaming inference but is not user audio.
        self.stream.accept_waveform(
            SAMPLE_RATE, np.zeros(int(0.66 * SAMPLE_RATE), dtype=np.float32)
        )
        self.stream.input_finished()
        self._decode()
        result = self.recognizer.get_result_all(self.stream)
        events = (
            self._result(result, (time.perf_counter() - before) * 1000, final=True)
            if self.audio_end > self.segment_start
            else []
        )
        self.close()
        return events

    def close(self):
        super().close()
        self.stream = None
        self.casing.reset()


class WhisperEngine:
    def __init__(self, model_dir=None, threads=2, device="cuda"):
        # CTranslate2 4.4 needs cuBLAS 12 and cuDNN 8. CUDA_PATH is set by the
        # Windows toolkit installer; do not modify system PATH or recording setup.
        self.dll_directory = None
        if os.name == "nt" and os.environ.get("CUDA_PATH"):
            directory = Path(os.environ["CUDA_PATH"]) / "bin"
            self.dll_directory = os.add_dll_directory(str(directory))
            os.environ["PATH"] = (
                str(directory) + os.pathsep + os.environ.get("PATH", "")
            )
        import ctranslate2
        import faster_whisper
        from faster_whisper import WhisperModel

        if device not in ("cuda", "cpu"):
            raise ValueError("Whisper device must be explicitly cuda or cpu")
        if device == "cuda" and ctranslate2.get_cuda_device_count() < 1:
            raise RuntimeError(
                "small.en CUDA requested, but no CUDA device is available"
            )
        directory = (
            Path(model_dir) if model_dir else MODEL_ROOT / "faster-whisper-small.en"
        )
        self.model = WhisperModel(
            str(directory),
            device=device,
            compute_type="float16" if device == "cuda" else "int8",
            cpu_threads=threads,
            local_files_only=True,
        )
        self.info = {
            "engine": "small.en",
            "model": "Systran/faster-whisper-small.en",
            "device": device,
            "computeType": "float16" if device == "cuda" else "int8",
            "threads": threads,
            "runtime": f"faster-whisper {faster_whisper.__version__}; CTranslate2 {ctranslate2.__version__}",
            "sampleRate": SAMPLE_RATE,
        }

    def transcribe(self, audio):
        segments, _ = self.model.transcribe(
            audio,
            language="en",
            task="transcribe",
            beam_size=5,
            temperature=0,
            word_timestamps=True,
            condition_on_previous_text=False,
            vad_filter=False,
        )
        return [word for segment in segments for word in segment.words or []]

    def create_session(self, session_id, audio_origin=0):
        return WhisperSession(self, session_id, audio_origin)

    def warmup(self):
        self.transcribe(np.zeros(SAMPLE_RATE, dtype=np.float32))


class WhisperSession(ResultSession):
    """Comparison adapter: 0.8 s updates, 8 s windows, 0.5 s overlap context."""

    def __init__(self, engine, session_id, audio_origin):
        super().__init__(session_id, audio_origin)
        self.engine = engine
        self.buffer = np.empty(0, dtype=np.float32)
        self.buffer_start = 0
        self.last_inferred = 0
        self.last_voice = 0
        self.has_voice = False
        self.committed_context = []

    def _infer(self, final=False, split=False):
        before = time.perf_counter()
        offset = self.origin + self.buffer_start / SAMPLE_RATE
        if self.has_voice:
            raw_words = self.engine.transcribe(self.buffer)
            words = [
                {
                    "text": word.word.strip(),
                    "start": offset + word.start,
                    "end": offset + word.end,
                    "timingSource": "whisper-word-estimate",
                }
                for word in raw_words
                if word.word.strip() and offset + word.start < self.audio_end
            ]
            # A window can begin inside a previous word. Discard wholly committed
            # words/fragments before matching the remaining boundary overlap.
            words = [word for word in words if word["end"] > self.segment_start + 0.01]
            overlap = repeated_context_prefix(
                self.committed_context, words, self.segment_start
            )
            words = words[overlap:]
            for word in words:
                word["start"] = max(
                    self.segment_start, min(word["start"], self.audio_end)
                )
                word["end"] = max(word["start"], min(word["end"], self.audio_end))
        else:
            words = []
        elapsed = (time.perf_counter() - before) * 1000
        boundary = self.audio_end
        if split and words:
            # Prefer a previously agreeing prefix; retain a second of unfinished
            # speech and half a second of earlier context for the next window.
            agreed = common_prefix(self.previous, words)
            candidates = [
                word for word in words[:agreed] if word["end"] <= self.audio_end - 1
            ]
            if not candidates:
                candidates = [
                    word for word in words if word["end"] <= self.audio_end - 1
                ]
            if candidates:
                boundary = candidates[-1]["end"]
                words = [word for word in words if word["end"] <= boundary]
        text = " ".join(word["text"] for word in words)
        events = self._event(
            words, text, elapsed, "whisper-word-estimate", final=final, end=boundary
        )
        self.last_inferred = self.samples
        if final:
            self.segment_start = boundary
            # Preserve audio context only for a forced window boundary. A silence
            # endpoint starts at the actual sample boundary, without time removal.
            keep_from = max(
                self.buffer_start,
                round((boundary - self.origin - (0.5 if split else 0)) * SAMPLE_RATE),
            )
            trim = keep_from - self.buffer_start
            retained = self.buffer[trim:].copy()
            self.buffer.fill(0)
            self.buffer = retained
            self.buffer_start = keep_from
            self.committed_context = (
                [
                    dict(word)
                    for word in words
                    if word["end"] > self.origin + keep_from / SAMPLE_RATE
                ]
                if split
                else []
            )
            self.has_voice = split and self.last_voice > round(
                (boundary - self.origin) * SAMPLE_RATE
            )
            self._new_result()
        return events

    def accept(self, audio, start_sample):
        audio = self._accept(audio, start_sample)
        self.buffer = np.concatenate((self.buffer, audio))
        if float(np.sqrt(np.mean(audio * audio))) > 0.008:
            self.last_voice = self.samples
            self.has_voice = True
        duration = self.audio_end - self.segment_start
        pause = self.has_voice and (self.samples - self.last_voice) / SAMPLE_RATE >= 0.8
        split = duration >= 8
        if pause or split:
            return self._infer(final=True, split=split and not pause)
        if duration >= 1 and self.samples - self.last_inferred >= int(
            0.8 * SAMPLE_RATE
        ):
            return self._infer()
        return []

    def finish(self):
        if self.closed:
            return []
        events = self._infer(final=True) if self.audio_end > self.segment_start else []
        self.close()
        return events

    def close(self):
        super().close()
        self.buffer.fill(0)
        self.buffer = np.empty(0, dtype=np.float32)
        self.committed_context = []


def create_engine(name="zipformer", model_dir=None, threads=2, device="cuda"):
    if not isinstance(threads, int) or not 1 <= threads <= 16:
        raise ValueError("threads must be between 1 and 16")
    if name == "zipformer":
        return ZipformerEngine(model_dir, threads)
    if name == "small.en":
        return WhisperEngine(model_dir, threads, device)
    raise ValueError(f"Unknown rehearsal engine: {name}")
