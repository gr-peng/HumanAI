"""Local conservative AV repair. Original samples + shared time map; no identity synthesis."""

import bisect
import hashlib
import json
import math
import os
import pathlib
import re
import subprocess
import sys

import cv2
import numpy as np

if not __package__:
    sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2]))
    __package__ = "recording.processors"

from .media import (
    FFMPEG,
    FFPROBE,
    FLAGS,
    FPS,
    RATE,
    emit,
    check_cancel,
    run,
    probe,
    video_geometry,
    read_wav,
    write_wav,
)
from .paths import ROOT, SPEECH_SCRIPT


def choose_downmix(stereo):
    """Avoid destructive averaging of sustained anti-correlated stereo."""
    energy = np.sqrt(np.mean(stereo**2, axis=0))
    mono = np.sqrt(np.mean(stereo.mean(axis=1) ** 2))
    correlation = float(np.corrcoef(stereo.T)[0, 1]) if min(energy) > 1e-6 else 0.0
    cancellation = float(mono / max(max(energy), 1e-9))
    channel = (
        int(np.argmax(energy)) if correlation < -0.2 and cancellation < 0.65 else None
    )
    return {
        "channel": channel,
        "correlation": round(correlation, 4),
        "mixEnergyRatio": round(cancellation, 4),
        "method": (
            "single channel to avoid phase cancellation"
            if channel is not None
            else "standard mono mix"
        ),
    }


def offline_speech(folder):
    config = ROOT / "local-speech-config.json"
    if not config.exists() or os.environ.get("STAGECUE_SKIP_ASR") == "1":
        return None
    try:
        settings = json.loads(config.read_text(encoding="utf8"))
        emit(73, "本机 Whisper small 转写与 Silero 语音检测（首次分析可能需几分钟）…")
        run(
            [
                settings["python"],
                SPEECH_SCRIPT,
                folder / "analysis.wav",
                folder / "speech.json",
            ],
            folder,
        )
        return json.loads((folder / "speech.json").read_text(encoding="utf8"))
    except Exception:
        check_cancel(folder)
        emit(90, "增强识别不可用，保留原速并仅标记低音量候选…")
        return None


def pitch_stats(samples, rate):
    pitches = []
    for start in range(0, max(0, len(samples) - 1024), 640):
        x = samples[start : start + 1024].astype(np.float64)
        if np.sqrt(np.mean(x * x)) < 0.008:
            continue
        x -= np.mean(x)
        x *= np.hanning(len(x))
        spectrum = np.fft.rfft(x, n=2048)
        ac = np.fft.irfft(spectrum * np.conj(spectrum))[:1024]
        lo, hi = int(rate / 400), int(rate / 70)
        lag = lo + int(np.argmax(ac[lo:hi]))
        if ac[0] > 1e-9 and ac[lag] / ac[0] > 0.58:
            pitches.append(rate / lag)
    if len(pitches) < 10:
        return {
            "medianHz": None,
            "rangeSemitones": None,
            "voicedFrames": len(pitches),
            "flatCandidate": False,
        }
    st = 12 * np.log2(np.asarray(pitches) / np.median(pitches))
    spread = float(np.percentile(st, 90) - np.percentile(st, 10))
    return {
        "medianHz": round(float(np.median(pitches)), 1),
        "rangeSemitones": round(spread, 2),
        "voicedFrames": len(pitches),
        "flatCandidate": spread < 2.0,
    }


def audio_analysis(samples, rate, duration, speech=None):
    signal = samples.astype(np.float32) / 32768
    hop = int(rate * 0.02)
    padded = np.pad(signal, (0, (-len(signal)) % hop))
    rms = np.sqrt(np.mean(padded.reshape(-1, hop) ** 2, axis=1))
    # Relative to the recording, without the old .006 floor that swallowed quiet speech.
    threshold = max(
        0.00003,
        min(
            0.003,
            float(np.percentile(rms, 20)) * 1.5,
            float(np.percentile(rms, 80)) * 0.20,
        ),
    )
    quiet = rms < threshold
    protected = list((speech or {}).get("speechRanges", []))
    protected += [
        [max(0, w["timestamp"][0] - 0.2), w["timestamp"][1] + 0.2]
        for w in (speech or {}).get("words", [])
        if w["timestamp"][1] > w["timestamp"][0]
    ]
    for a, b in protected:
        quiet[max(0, int(a / 0.02)) : min(len(quiet), math.ceil(b / 0.02))] = False
    gaps = []
    start = None
    for i in range(len(quiet) + 1):
        silent = i < len(quiet) and quiet[i]
        if silent and start is None:
            start = i
        elif not silent and start is not None:
            a, b = start * 0.02, min(duration, i * 0.02)
            if b - a >= 1.4:
                # Leave speech onsets and offsets untouched.
                a = 0 if a < 0.1 else a + 0.10
                b = duration if duration - b < 0.1 else b - 0.10
                if b - a > 0.4:
                    gaps.append((a, b))
            start = None
    spans = []

    def append(a, b, kind):
        while b - a > 14 and kind == "speech":
            low, high = int((a + 10) / 0.02), min(len(rms), int((a + 13) / 0.02))
            cut = (low + int(np.argmin(rms[low:high]))) * 0.02 if high > low else a + 12
            spans.append({"start": a, "end": cut, "kind": kind})
            a = cut
        if b - a > 0.01:
            spans.append({"start": a, "end": b, "kind": kind})

    cursor = 0
    for a, b in gaps:
        append(cursor, a, "speech")
        append(a, b, "pause")
        cursor = b
    append(cursor, duration, "speech")
    for i, span in enumerate(spans):
        span["id"] = i
        span["pitch"] = (
            pitch_stats(
                signal[int(span["start"] * rate) : int(span["end"] * rate)], rate
            )
            if span["kind"] == "speech"
            else None
        )
        span["pauseReliable"] = bool(speech) if span["kind"] == "pause" else False
        assigned = [
            w
            for w in (speech or {}).get("words", [])
            if span["start"] <= sum(w["timestamp"]) / 2 < span["end"]
        ]
        span["transcript"] = "".join(w["text"] for w in assigned).strip()
        coverage = (
            (assigned[-1]["timestamp"][1] - assigned[0]["timestamp"][0])
            / (span["end"] - span["start"])
            if assigned
            else 0
        )
        confidence = (
            float(np.mean([w["probability"] for w in assigned])) if assigned else 0
        )
        span["transcriptQuality"] = {
            "coverage": round(coverage, 3),
            "meanProbability": round(confidence, 3),
            "reliable": bool(
                len(assigned) >= 5
                and coverage >= 0.6
                and confidence >= 0.65
                and all(
                    w["avgLogprob"] > -1 and w["noSpeechProb"] < 0.6 for w in assigned
                )
            ),
        }
    return {
        "spans": spans,
        "silenceThreshold": threshold,
        "speechRecognition": speech,
        "pauseMethod": (
            "relative energy intersected with VAD and word protection"
            if speech
            else "energy candidates only; automatic shortening disabled"
        ),
        "pitchMethod": "autocorrelation; exploratory, not semantic intonation assessment",
    }


def prepare(folder):
    emit(5, "读取原始音视频…")
    info = probe("source.bin", folder)
    video = next((s for s in info["streams"] if s["codec_type"] == "video"), None)
    audio = next((s for s in info["streams"] if s["codec_type"] == "audio"), None)
    if not video or not audio:
        raise ValueError("请选择同时包含画面和声音的视频，或使用录制功能。")
    duration = float(video.get("duration") or info["format"].get("duration") or 0)
    if not duration:
        # MediaRecorder WebM often has no finalized duration header.
        packets = json.loads(
            run(
                [
                    FFPROBE,
                    "-v",
                    "error",
                    "-select_streams",
                    "v:0",
                    "-show_packets",
                    "-show_entries",
                    "packet=pts_time,duration_time",
                    "-of",
                    "json",
                    "source.bin",
                ],
                folder,
                True,
            )
        )["packets"]
        if packets:
            first = float(packets[0].get("pts_time", 0))
            duration = (
                max(
                    float(p.get("pts_time", 0))
                    + float(p.get("duration_time") or 1 / FPS)
                    for p in packets
                )
                - first
            )
    if not math.isfinite(duration) or not 1 <= duration <= 120.5:
        raise ValueError("当前原型支持 1–120 秒片段，请先选取短片段。")
    if int(video.get("width", 0)) * int(video.get("height", 0)) > 4096 * 2304:
        raise ValueError("请使用不超过 4K 的视频。")
    duration = math.ceil(duration * FPS) / FPS
    offset = float(audio.get("start_time") or 0) - float(video.get("start_time") or 0)
    channel_info = {"method": "source mono", "channel": None}
    if int(audio.get("channels", 1)) == 2:
        raw = run(
            [
                FFMPEG,
                "-v",
                "error",
                "-i",
                "source.bin",
                "-vn",
                "-ac",
                "2",
                "-ar",
                "16000",
                "-f",
                "f32le",
                "pipe:1",
            ],
            folder,
            True,
        )
        channel_info = choose_downmix(np.frombuffer(raw, dtype="<f4").reshape(-1, 2))
    af = "asetpts=PTS-STARTPTS,"
    if channel_info["channel"] is not None:
        af += f"pan=mono|c0=c{channel_info['channel']},"
    if offset > 0:
        af += f"adelay={round(offset*1000)}:all=1,"
    elif offset < 0:
        af += f"atrim=start={-offset:.6f},asetpts=PTS-STARTPTS,"
    af += f"aresample={RATE},apad,atrim=duration={duration:.6f}"
    # DAR includes pixel shape after FFmpeg applies any camera rotation.
    # The scale filter retains the exact DAR in its output SAR if even rounding is needed.
    vf = (
        "setpts=PTS-STARTPTS,"
        "scale=w='max(2,round(min(960,ih*dar)/2)*2)':h='max(2,round(ow/dar/2)*2)',"
        f"fps={FPS},tpad=stop_mode=clone:stop_duration=0.08,trim=duration={duration:.6f}"
    )
    emit(15, "统一音画时间基准，保留原始音画偏移…")
    run(
        [
            FFMPEG,
            "-y",
            "-v",
            "error",
            "-i",
            "source.bin",
            "-filter_complex",
            f"[0:v:0]{vf}[v];[0:a:0]{af}[a]",
            "-map",
            "[v]",
            "-map",
            "[a]",
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-crf",
            "19",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-b:a",
            "160k",
            "-ac",
            "1",
            "-t",
            str(duration),
            "-movflags",
            "+faststart",
            "original.mp4",
        ],
        folder,
    )
    run(
        [
            FFMPEG,
            "-y",
            "-v",
            "error",
            "-i",
            "original.mp4",
            "-vn",
            "-ar",
            "16000",
            "-ac",
            "1",
            "-c:a",
            "pcm_s16le",
            "analysis.wav",
        ],
        folder,
    )
    wav, rate = read_wav(folder / "analysis.wav")
    original = probe("original.mp4", folder)
    vs = next(s for s in original["streams"] if s["codec_type"] == "video")
    duration = int(vs.get("nb_frames") or round(float(vs["duration"]) * FPS)) / FPS
    emit(70, "分析停顿、声音强弱与音高变化…")
    speech = offline_speech(folder)
    analysis = audio_analysis(wav, rate, duration, speech)
    analysis.update(
        {
            "duration": duration,
            "width": vs["width"],
            "height": vs["height"],
            "fps": FPS,
            "sourceAudioOffsetSeconds": offset,
            "audioSamples": len(wav),
            "audioSampleRate": rate,
            "channelSelection": channel_info,
        }
    )
    (folder / "analysis.json").write_text(
        json.dumps(analysis, ensure_ascii=False, indent=2), encoding="utf8"
    )
    emit(100, "原始片段已准备好")


def count_units(text, language):
    return (
        len(re.findall(r"[\u3400-\u4dbf\u4e00-\u9fff]", text))
        if language == "chinese"
        else len(re.findall(r"[^\W_]+(?:['’][^\W_]+)*", text, re.UNICODE))
    )


def validated_cuts(analysis, request):
    cuts = request.get("cuts", [])
    if not isinstance(cuts, list) or len(cuts) > 100:
        raise ValueError("剪除列表无效或超过 100 段")
    duration = analysis.get("duration", analysis["spans"][-1]["end"])
    ranges = []
    for cut in cuts:
        if not isinstance(cut, dict):
            raise ValueError("无效剪除片段")
        a, b = float(cut.get("start", -1)), float(cut.get("end", -1))
        if not math.isfinite(a + b) or not 0 <= a < b <= duration or b - a < 0.08:
            raise ValueError("剪除范围必须位于原片内，且至少 0.08 秒")
        ranges.append(
            {
                "start": a,
                "end": b,
                "reason": str(cut.get("reason", "用户确认剪除"))[:300],
            }
        )
    merged = []
    for cut in sorted(ranges, key=lambda x: x["start"]):
        if merged and cut["start"] <= merged[-1]["end"]:
            merged[-1]["end"] = max(merged[-1]["end"], cut["end"])
        else:
            merged.append(dict(cut))
    if duration - sum(c["end"] - c["start"] for c in merged) < 0.25:
        raise ValueError("请至少保留 0.25 秒内容")
    return merged


def make_plan(analysis, request):
    options = request.get("options") or {}
    language = options.get("language", "english")
    if language not in ["english", "chinese"]:
        raise ValueError("不支持的语言")
    target = float(options.get("targetRate", 140))
    if not math.isfinite(target) or not 50 <= target <= 400:
        raise ValueError("目标语速需要在 50–400 之间")
    edits = {
        int(s["id"]): s
        for s in request.get("segments", [])
        if isinstance(s, dict) and "id" in s
    }
    cursor = 0
    plan = []
    for span in analysis["spans"]:
        item = edits.get(span["id"], {})
        text = str(item.get("text", ""))[:2500]
        duration = span["end"] - span["start"]
        units = count_units(text, language)
        measured = units * 60 / duration if units else None
        speed = 1.0
        trusted = bool(
            item.get("transcriptConfirmed")
            or (
                (span.get("transcriptQuality") or {}).get("reliable")
                and text.strip() == span.get("transcript", "").strip()
            )
        )
        pace_eligible = (
            trusted
            and units >= 5
            and duration >= 2
            and measured
            and 60 <= measured <= 280
        )
        if (
            span["kind"] == "speech"
            and options.get("pace", True)
            and pace_eligible
            and item.get("include", True)
        ):
            if abs(measured - target) / target > 0.08:
                speed = max(0.92, min(1.08, target / measured))
        if (
            span["kind"] == "pause"
            and span.get("pauseReliable")
            and options.get("pauses", True)
            and duration > 1.5
        ):
            speed = min(2, duration / 1.1)
        samples = round(duration / speed * RATE)
        tone = bool(
            options.get("tone", False)
            and span["kind"] == "speech"
            and (span.get("pitch") or {}).get("flatCandidate")
            and duration >= 2
            and item.get("include", True)
        )
        plan.append(
            {
                **span,
                "text": text,
                "measuredRate": round(measured, 1) if measured else None,
                "tempo": speed,
                "paceEligible": bool(pace_eligible),
                "paceSkippedReason": (
                    None
                    if pace_eligible
                    else "unverified, incomplete or implausible transcript"
                ),
                "outputStart": cursor / RATE,
                "outputEnd": (cursor + samples) / RATE,
                "outputSamples": samples,
                "tone": tone,
            }
        )
        cursor += samples
    cuts = validated_cuts(analysis, request)
    if not cuts:
        return plan
    kept, cursor = [], 0
    for item in plan:
        intervals = [(item["start"], item["end"])]
        for cut in cuts:
            pieces = []
            for a, b in intervals:
                if cut["end"] <= a or cut["start"] >= b:
                    pieces.append((a, b))
                else:
                    if cut["start"] > a:
                        pieces.append((a, cut["start"]))
                    if cut["end"] < b:
                        pieces.append((cut["end"], b))
            intervals = pieces
        for a, b in intervals:
            samples = round((b - a) / item["tempo"] * RATE)
            if samples < 1:
                continue
            kept.append(
                {
                    **item,
                    "start": a,
                    "end": b,
                    "outputStart": cursor / RATE,
                    "outputEnd": (cursor + samples) / RATE,
                    "outputSamples": samples,
                    "tone": item["tone"] and b - a >= 2,
                    "transcriptScope": "original analysis span; may include words removed by a cut",
                }
            )
            cursor += samples
    if not kept:
        raise ValueError("剪除后没有可输出的内容")
    return kept


def output_to_source(plan, t):
    index = min(len(plan) - 1, bisect.bisect_right([p["outputEnd"] for p in plan], t))
    item = plan[index]
    return min(
        item["end"],
        item["start"]
        + (t - item["outputStart"])
        * (item["end"] - item["start"])
        / (item["outputEnd"] - item["outputStart"]),
    )


def denoise_audio(folder, source="result.wav", destination="denoised.wav"):
    """Pinned RNNoise model, modest wet/dry blend, measured 10 ms delay compensation."""
    model = ROOT / "models/denoise-bd.rnnn"
    if not model.exists():
        run(
            [
                FFMPEG,
                "-y",
                "-v",
                "error",
                "-i",
                source,
                "-af",
                "afftdn=nr=6:nf=-45",
                "-c:a",
                "pcm_s16le",
                destination,
            ],
            folder,
        )
        return {
            "model": "FFT fallback",
            "neuralModelAvailable": False,
            "delayCompensationMs": 0,
        }
    data = model.read_bytes()
    if (
        hashlib.sha256(data).hexdigest()
        != "ae3f7411e1e6a884f839a4a145c394408398f09854dbc1216ee02faafc98a17b"
    ):
        raise ValueError("降噪模型校验失败，请重新安装受支持的模型")
    (folder / "denoise-model.rnnn").write_bytes(data)
    original, rate = read_wav(folder / source)
    if rate != RATE:
        raise ValueError("降噪输入必须是 48 kHz")
    filters = f"highpass=f=70,apad=pad_len=480,arnndn=m=denoise-model.rnnn:mix=0.85,atrim=start_sample=480,apad,atrim=end_sample={len(original)},asetpts=N/SR/TB"
    run(
        [
            FFMPEG,
            "-y",
            "-v",
            "error",
            "-i",
            source,
            "-af",
            filters,
            "-ar",
            str(RATE),
            "-ac",
            "1",
            "-c:a",
            "pcm_s16le",
            "denoise-raw.wav",
        ],
        folder,
    )
    clean, _ = read_wav(folder / "denoise-raw.wav")
    x = original.astype(np.float64) / 32768
    y = clean.astype(np.float64) / 32768
    hop = 2400
    n = len(x) // hop
    before = np.sqrt(np.mean(x[: n * hop].reshape(-1, hop) ** 2, axis=1))
    after = np.sqrt(np.mean(y[: n * hop].reshape(-1, hop) ** 2, axis=1))
    nonzero = before[before > 0.0001]
    strong = (
        before > np.percentile(nonzero, 70)
        if len(nonzero)
        else np.zeros(len(before), dtype=bool)
    )
    rms = lambda a: float(np.sqrt(np.mean(a * a)))
    gain = (
        min(
            2.0,
            rms(before[strong]) / max(rms(after[strong]), 1e-9),
            0.85 / max(float(np.max(np.abs(y))), 1e-9),
        )
        if strong.any()
        else 1.0
    )
    write_wav(folder / destination, np.round(np.clip(y * gain, -1, 1) * 32767))
    return {
        "model": "RNNoise bd via FFmpeg arnndn",
        "neuralModelAvailable": True,
        "mix": 0.85,
        "highpassHz": 70,
        "delayCompensationMs": 10,
        "levelMatchGainDb": round(20 * math.log10(max(gain, 1e-9)), 2),
        "preservedSamples": len(original),
        "limitations": "May leave background voices and reverb; can alter voice detail.",
    }


def repair_audio(folder, plan, options):
    assembled = []
    # Internal analysis boundaries must not insert fades into an unchanged phrase.
    audio_plan = []
    for item in plan:
        previous = audio_plan[-1] if audio_plan else None
        if (
            previous
            and not item["tone"]
            and not previous["tone"]
            and abs(previous["end"] - item["start"]) < 1e-7
            and abs(previous["tempo"] - item["tempo"]) < 1e-7
        ):
            previous["end"] = item["end"]
            previous["outputSamples"] += item["outputSamples"]
        else:
            audio_plan.append(dict(item))
    for index, item in enumerate(audio_plan):
        check_cancel(folder)
        duration = item["end"] - item["start"]
        filters = []
        if item["tone"]:
            commands = []
            for t in np.arange(0, duration, 0.2):
                # A small phrase-level example contour, not learned semantic prosody.
                u = float(t / duration)
                semitones = 0.65 * math.sin(2 * math.pi * u) * math.sin(math.pi * u)
                commands.append(f"{t:.4f} rubberband pitch {2**(semitones/12):.7f};")
            command_file = f"pitch-{index}.txt"
            (folder / command_file).write_text("\n".join(commands), encoding="ascii")
            filters.append(f"asendcmd=f={command_file}")
        if abs(item["tempo"] - 1) > 0.0001 or item["tone"]:
            filters.append(
                f"rubberband=tempo={item['tempo']:.8f}:pitch=1:formant=preserved:transients=smooth:detector=soft:pitchq=consistency"
            )
        seconds = item["outputSamples"] / RATE
        filters.extend(
            [
                f"aresample={RATE}",
                "apad",
                f"atrim=end_sample={item['outputSamples']}",
                "asetpts=N/SR/TB",
                "afade=t=in:st=0:d=0.008",
                f"afade=t=out:st={max(0,seconds-.008):.8f}:d=0.008",
            ]
        )
        name = f"audio-{index}.wav"
        run(
            [
                FFMPEG,
                "-y",
                "-v",
                "error",
                "-ss",
                f"{item['start']:.8f}",
                "-t",
                f"{duration:.8f}",
                "-i",
                "original.mp4",
                "-vn",
                "-ac",
                "1",
                "-af",
                ",".join(filters),
                "-ar",
                str(RATE),
                "-c:a",
                "pcm_s16le",
                name,
            ],
            folder,
        )
        samples, _ = read_wav(folder / name)
        if len(samples) != item["outputSamples"]:
            raise RuntimeError("音频长度校验失败，已停止导出")
        assembled.append(samples)
        emit(
            5 + round(30 * (index + 1) / len(audio_plan)),
            f"保留原声，修复第 {index+1}/{len(audio_plan)} 段…",
        )
    write_wav(folder / "assembled.wav", np.concatenate(assembled))
    filters = []
    if options.get("level", True):
        # Constant bounded gain avoids pumping and preserves the original voice.
        samples, _ = read_wav(folder / "assembled.wav")
        signal = samples.astype(np.float64) / 32768
        hop = 2400
        frame_rms = np.sqrt(
            np.mean(
                np.pad(signal, (0, (-len(signal)) % hop)).reshape(-1, hop) ** 2, axis=1
            )
        )
        active = frame_rms[
            frame_rms > max(0.0001, float(np.percentile(frame_rms, 85)) * 0.2)
        ]
        rms = float(np.sqrt(np.mean(active**2))) if len(active) else 0
        peak = float(np.max(np.abs(signal)))
        gain = max(1.0, min(16.0, 0.10 / max(rms, 1e-9), 0.85 / max(peak, 1e-9)))
        filters.append(f"volume={gain:.8f}")
        (folder / "audio-level.json").write_text(
            json.dumps(
                {
                    "method": "constant gain with peak headroom",
                    "gainDb": round(20 * math.log10(gain), 2),
                    "inputActiveRmsDbFS": round(20 * math.log10(max(rms, 1e-9)), 2),
                }
            )
        )
    filters.extend(
        [
            "alimiter=limit=0.94:level=disabled:latency=1",
            "apad",
            f"atrim=end_sample={sum(p['outputSamples'] for p in plan)}",
        ]
    )
    run(
        [
            FFMPEG,
            "-y",
            "-v",
            "error",
            "-i",
            "assembled.wav",
            "-af",
            ",".join(filters),
            "-c:a",
            "pcm_s16le",
            "result.wav",
        ],
        folder,
    )
    if options.get("denoise", False):
        denoise_report = denoise_audio(folder)
        (folder / "result.wav").write_bytes((folder / "denoised.wav").read_bytes())
        (folder / "denoise-report.json").write_text(
            json.dumps(denoise_report, indent=2), encoding="utf8"
        )


def motion_profile(poses, width, height, duration, strength):
    rows = []
    for frame in poses:
        try:
            t = float(frame["time"])
            points = frame["points"]
            if not 0 <= t <= duration + 0.1 or len(points) != 33:
                continue
            if any(
                len(points[i]) < 3 or float(points[i][2]) < 0.65
                for i in [11, 12, 23, 24]
            ):
                continue
            p = np.asarray(points, dtype=np.float64)
            if (
                p.shape != (33, 3)
                or not np.isfinite(p).all()
                or (p[:, :2] < -1).any()
                or (p[:, :2] > 2).any()
            ):
                continue
            shoulder = (p[11, :2] + p[12, :2]) / 2
            hip = (p[23, :2] + p[24, :2]) / 2
            sw = float(np.linalg.norm((p[11, :2] - p[12, :2]) * [width, height]))
            if sw < width * 0.08 or hip[1] - shoulder[1] < 0.08:
                continue
            angle = math.atan2(
                (shoulder[0] - hip[0]) * width, (hip[1] - shoulder[1]) * height
            )
            rows.append(
                [
                    t,
                    shoulder[0] * width,
                    shoulder[1] * height,
                    hip[0] * width,
                    hip[1] * height,
                    sw,
                    angle,
                ]
            )
        except (ValueError, TypeError, KeyError, IndexError):
            continue
    if len(rows) < 10:
        return None
    a = np.asarray(sorted(rows, key=lambda r: r[0]))
    a = a[np.r_[True, np.diff(a[:, 0]) > 0.01]]
    if len(a) < 10:
        return None
    base = float(np.median(a[:, 6]))
    dx = np.zeros(len(a))
    rotation = np.zeros(len(a))
    for i, row in enumerate(a):
        distance = a[:, 0] - row[0]
        weights = np.exp(-0.5 * (distance / 0.75) ** 2)
        weights[np.abs(distance) > 2] = 0
        smooth = float(np.sum(a[:, 1] * weights) / sum(weights))
        local = a[np.abs(distance) < 2, 1]
        movement = (
            float(np.percentile(local, 90) - np.percentile(local, 10))
            if len(local) > 2
            else 0
        )
        dx[i] = (
            np.clip((smooth - row[1]) * strength, -width * 0.025, width * 0.025)
            if movement > row[5] * 0.25
            else 0
        )
        rotation[i] = (
            np.clip(-(row[6] - base) * strength, -math.radians(4), math.radians(4))
            if abs(row[6] - base) > math.radians(4)
            else 0
        )
    # Fade at track gaps and clip edges rather than carrying stale landmarks.
    valid = np.ones(len(a))
    for i, row in enumerate(a):
        if (i > 0 and row[0] - a[i - 1, 0] > 0.6) or (
            i + 1 < len(a) and a[i + 1, 0] - row[0] > 0.6
        ):
            valid[i] = 0
        valid[i] *= min(1, row[0] / 0.4, max(0, (duration - row[0]) / 0.4))
    return {
        "samples": a,
        "dx": dx * valid,
        "rotation": rotation * valid,
        "baselineAngle": base,
    }


def warp_body(frame, profile, t):
    if profile is None:
        return frame, 0.0
    a = profile["samples"]
    nearest = int(np.argmin(np.abs(a[:, 0] - t)))
    if abs(a[nearest, 0] - t) > 0.35:
        return frame, 0.0
    h, w = frame.shape[:2]
    values = [float(np.interp(t, a[:, 0], a[:, i])) for i in range(1, 7)]
    sx, sy, hx, hy, sw, _ = values
    dx = float(np.interp(t, a[:, 0], profile["dx"]))
    angle = float(np.interp(t, a[:, 0], profile["rotation"]))
    # A bounded, smoothly blended image deformation. No invented body pixels/gestures.
    gy, gx = np.mgrid[0:h:24j, 0:w:36j].astype(np.float32)
    rx, ry = gx - hx, gy - hy
    forward_x = math.cos(angle) * rx - math.sin(angle) * ry + hx + dx
    forward_y = math.sin(angle) * rx + math.cos(angle) * ry + hy
    torso = max(40, hy - sy)
    influence = np.exp(-(((gx - sx) / (sw * 1.1)) ** 4)) * np.exp(
        -(((gy - (sy + hy) / 2) / (torso * 1.5)) ** 4)
    )
    influence *= (
        np.clip(gx / 30, 0, 1)
        * np.clip((w - gx) / 30, 0, 1)
        * np.clip(gy / 30, 0, 1)
        * np.clip((h - gy) / 30, 0, 1)
    )
    flowx = cv2.resize(
        (forward_x - gx) * influence, (w, h), interpolation=cv2.INTER_CUBIC
    )
    flowy = cv2.resize(
        (forward_y - gy) * influence, (w, h), interpolation=cv2.INTER_CUBIC
    )
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    corrected = cv2.remap(
        frame,
        xx - flowx,
        yy - flowy,
        cv2.INTER_LINEAR,
        borderMode=cv2.BORDER_REFLECT_101,
    )
    return corrected, float(np.max(np.abs(flowx)))


def render_video(folder, analysis, plan, profile):
    w, h, sar = video_geometry("original.mp4", folder)
    capture = cv2.VideoCapture(str(folder / "original.mp4"))
    duration = plan[-1]["outputEnd"]
    count = round(duration * FPS)
    if not capture.isOpened():
        raise RuntimeError("无法解码视频")
    log = open(folder / "encoder.log", "wb")
    encoder = subprocess.Popen(
        [
            FFMPEG,
            "-y",
            "-v",
            "error",
            "-f",
            "rawvideo",
            "-pixel_format",
            "bgr24",
            "-video_size",
            f"{w}x{h}",
            "-framerate",
            str(FPS),
            "-i",
            "pipe:0",
            "-an",
            "-vf",
            f"setsar=ratio={sar}:max=65535",
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-crf",
            "19",
            "-pix_fmt",
            "yuv420p",
            "silent.mp4",
        ],
        cwd=str(folder),
        stdin=subprocess.PIPE,
        stdout=subprocess.DEVNULL,
        stderr=log,
        creationflags=FLAGS,
    )
    source_index = -1
    frame = None
    changed = 0
    max_shift = 0
    try:
        for index in range(count):
            check_cancel(folder)
            source_t = output_to_source(plan, index / FPS)
            wanted = min(round(source_t * FPS), round(analysis["duration"] * FPS) - 1)
            while source_index < wanted:
                ok, candidate = capture.read()
                if not ok:
                    break
                frame = candidate
                source_index += 1
            if frame is None:
                raise RuntimeError("视频帧读取失败")
            output, shift = warp_body(frame, profile, source_t)
            changed += int(shift > 0.1)
            max_shift = max(max_shift, shift)
            cv2.putText(
                output,
                "StageCue | edited practice preview",
                (12, h - 14),
                cv2.FONT_HERSHEY_SIMPLEX,
                0.42,
                (219, 241, 200),
                1,
                cv2.LINE_AA,
            )
            encoder.stdin.write(output.tobytes())
            if index % 50 == 0:
                emit(38 + round(50 * index / count), "按共同时间轴生成画面与动作预览…")
        encoder.stdin.close()
        if encoder.wait(timeout=60):
            raise RuntimeError("视频编码失败")
    except BaseException:
        encoder.kill()
        encoder.wait()
        raise
    finally:
        capture.release()
        log.close()
    return {
        "frames": count,
        "fps": FPS,
        "duration": count / FPS,
        "warpedFrames": changed,
        "maximumHorizontalWarpPixels": round(max_shift, 2),
    }


def render(folder):
    analysis = json.loads((folder / "analysis.json").read_text(encoding="utf8"))
    request = json.loads((folder / "request.json").read_text(encoding="utf8"))
    options = request.get("options") or {}
    if len(request.get("poses", [])) > 800:
        raise ValueError("姿态样本超过限制")
    plan = make_plan(analysis, request)
    emit(2, "建立音频、视频共用的时间映射…")
    repair_audio(folder, plan, options)
    profile = (
        motion_profile(
            request.get("poses", []),
            analysis["width"],
            analysis["height"],
            analysis["duration"],
            0.6,
        )
        if options.get("motion", False)
        else None
    )
    video_stats = render_video(folder, analysis, plan, profile)
    emit(91, "合成音画并校验时长…")
    run(
        [
            FFMPEG,
            "-y",
            "-v",
            "error",
            "-i",
            "silent.mp4",
            "-i",
            "result.wav",
            "-map",
            "0:v:0",
            "-map",
            "1:a:0",
            "-c:v",
            "copy",
            "-c:a",
            "aac",
            "-b:a",
            "192k",
            "-movflags",
            "+faststart",
            "result.mp4",
        ],
        folder,
    )
    info = probe("result.mp4", folder)
    vs = next(s for s in info["streams"] if s["codec_type"] == "video")
    aus = next(s for s in info["streams"] if s["codec_type"] == "audio")
    video_duration = float(vs["duration"])
    audio_duration = float(aus["duration"])
    delta = abs(video_duration - audio_duration)
    if delta > 0.08:
        raise RuntimeError("音画时长差超过 80 毫秒，已停止交付，请检查处理日志。")
    cuts = validated_cuts(analysis, request)
    report = {
        "schema": "stagecue-repair-v2",
        "method": "original-voice DSP, user-confirmed synchronized cuts and shared monotonic time map; bounded image warp, not generative resynthesis",
        "originalDuration": analysis["duration"],
        "outputDuration": plan[-1]["outputEnd"],
        "videoDuration": video_duration,
        "audioDuration": audio_duration,
        "durationDifferenceMs": round(delta * 1000, 2),
        "timeMap": plan,
        "video": video_stats,
        "motionTracked": profile is not None,
        "motionApplied": video_stats["warpedFrames"] > 0,
        "toneAppliedSegments": sum(int(p["tone"]) for p in plan),
        "options": options,
        "cuts": cuts,
        "removedSourceSeconds": round(sum(c["end"] - c["start"] for c in cuts), 4),
        "revision": request.get("revision", {}),
        "generatedWords": False,
        "generatedGestures": False,
        "analysisMethod": {
            "pause": analysis.get("pauseMethod"),
            "recognizer": (analysis.get("speechRecognition") or {}).get("model"),
            "channelSelection": analysis.get("channelSelection"),
        },
        "audioLevel": (
            json.loads((folder / "audio-level.json").read_text())
            if options.get("level", True) and (folder / "audio-level.json").exists()
            else None
        ),
        "denoise": (
            json.loads((folder / "denoise-report.json").read_text())
            if options.get("denoise") and (folder / "denoise-report.json").exists()
            else None
        ),
        "limitations": [
            "Duration agreement is not a perceptual lip-sync measurement.",
            "Pitch contour is a small experimental example, not semantic prosody correction.",
            "Body adjustment is a bounded geometric warp; background/face distortion is possible. No new gestures are generated.",
            "Transcript edits change analysis only; they do not replace spoken words.",
            "No guarantee of perfect audio, unchanged timbre, or natural movement.",
        ],
    }
    (folder / "report.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2), encoding="utf8"
    )
    emit(100, "修复版本生成完成")


def main():
    try:
        action = sys.argv[1]
        folder = pathlib.Path(sys.argv[2]).resolve()
        if action == "prepare":
            prepare(folder)
        elif action == "render":
            render(folder)
        else:
            raise ValueError("Unknown operation")
    except Exception as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
