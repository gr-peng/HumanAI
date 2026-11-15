"""Optional offline recording ASR. Separate Python runtime keeps DSP dependencies isolated."""

import json
import os
import pathlib
import sys
import wave

if not __package__:
    sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2]))
    __package__ = "recording.processors"

from .paths import ROOT

sys.path.insert(0, str(ROOT / "vendor/python312"))
os.environ["HF_HUB_OFFLINE"] = "1"


def analyze(source, destination, language="en"):
    import numpy as np
    from faster_whisper import WhisperModel
    from faster_whisper.vad import get_speech_timestamps, VadOptions

    with wave.open(str(source), "rb") as stream:
        if (
            stream.getframerate() != 16000
            or stream.getnchannels() != 1
            or stream.getsampwidth() != 2
        ):
            raise ValueError("Recognition expects mono 16 kHz PCM16")
        audio = (
            np.frombuffer(stream.readframes(stream.getnframes()), dtype="<i2").astype(
                np.float32
            )
            / 32768
        )
    # Recognition-only gain; never change the source waveform here.
    rms = float(np.sqrt(np.mean(audio * audio)))
    peak = float(np.max(np.abs(audio)))
    gain = min(16.0, 0.06 / max(rms, 1e-8), 0.95 / max(peak, 1e-8))
    audio = audio * max(1.0, gain)
    vad = get_speech_timestamps(
        audio,
        VadOptions(threshold=0.35, min_silence_duration_ms=500, speech_pad_ms=280),
    )
    model = WhisperModel(
        str(ROOT / "models/faster-whisper-small"),
        device="cpu",
        compute_type="int8",
        cpu_threads=6,
        local_files_only=True,
    )
    segments, info = model.transcribe(
        audio,
        language=language,
        beam_size=5,
        word_timestamps=True,
        vad_filter=True,
        vad_parameters={"threshold": 0.35, "speech_pad_ms": 280},
        condition_on_previous_text=False,
    )
    words, utterances = [], []
    for segment in segments:
        utterances.append(
            {
                "start": segment.start,
                "end": segment.end,
                "text": segment.text,
                "avgLogprob": segment.avg_logprob,
                "noSpeechProb": segment.no_speech_prob,
            }
        )
        for word in segment.words or []:
            words.append(
                {
                    "text": word.word,
                    "timestamp": [word.start, word.end],
                    "probability": word.probability,
                    "avgLogprob": segment.avg_logprob,
                    "noSpeechProb": segment.no_speech_prob,
                }
            )
    result = {
        "model": "faster-whisper-small / CPU int8",
        "vadModel": "Silero VAD",
        "language": info.language,
        "languageProbability": info.language_probability,
        "words": words,
        "utterances": utterances,
        "speechRanges": [[s["start"] / 16000, s["end"] / 16000] for s in vad],
        "recognitionGain": gain,
        "localOnly": True,
    }
    pathlib.Path(destination).write_text(
        json.dumps(result, ensure_ascii=False, indent=2), encoding="utf8"
    )


def main():
    analyze(sys.argv[1], sys.argv[2], sys.argv[3] if len(sys.argv) > 3 else "en")


if __name__ == "__main__":
    main()
