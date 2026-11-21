"""Local duration fitting and sentence replacement; cloud inference is in Node."""

import json
import pathlib
import sys
import numpy as np

if not __package__:
    sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2]))
    __package__ = "recording.processors"

from .media import FFMPEG, RATE, FPS, probe, run, read_wav, video_geometry, write_wav


def duration(file, folder, kind=None):
    meta = probe(file, folder)
    if kind:
        streams = [s for s in meta["streams"] if s["codec_type"] == kind]
        if not streams:
            raise ValueError(f"Missing {kind} stream")
        return float(streams[0].get("duration", meta["format"]["duration"]))
    return float(meta["format"]["duration"])


def preview(folder, edit):
    start, end = edit["start"], edit["end"]
    length = end - start
    generated = duration("cloud-tts.mp3", folder)
    tempo = generated / length
    if not 0.8 <= tempo <= 1.25:
        raise ValueError(
            f"新声音长 {generated:.2f} 秒，选区长 {length:.2f} 秒，差异过大。请调整台词或选区后重新生成，避免强行变速破坏声音。"
        )
    run(
        [
            FFMPEG,
            "-y",
            "-v",
            "error",
            "-i",
            "cloud-tts.mp3",
            "-vn",
            "-af",
            f"rubberband=tempo={tempo:.8f}:pitch=1:formant=preserved,apad,atrim=duration={length:.8f}",
            "-ac",
            "1",
            "-ar",
            str(RATE),
            "-c:a",
            "pcm_s16le",
            "cloud-preview.wav",
        ],
        folder,
    )
    # Original microphone audio never sent to Sync. Only the selected silent video.
    run(
        [
            FFMPEG,
            "-y",
            "-v",
            "error",
            "-ss",
            str(start),
            "-i",
            "original.mp4",
            "-t",
            str(length),
            "-an",
            "-vf",
            f"setpts=PTS-STARTPTS,fps={FPS}",
            "-c:v",
            "libx264",
            "-preset",
            "fast",
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+faststart",
            "cloud-input.mp4",
        ],
        folder,
    )
    (folder / "cloud-fit.json").write_text(
        json.dumps(
            {"ttsDuration": generated, "targetDuration": length, "tempo": tempo}
        ),
        encoding="utf-8",
    )


def blend_audio(original, replacement, start, end):
    result = original.copy()
    a, b = round(start * RATE), round(end * RATE)
    n = b - a
    if len(replacement) < n - 480 or b > len(original) + 480:
        raise ValueError("配音或原片时长不足，停止拼接")
    b = min(b, len(original))
    n = b - a
    replacement = np.pad(replacement[:n], (0, max(0, n - len(replacement)))).astype(
        np.float64
    )
    source_rms = np.sqrt(np.mean(original[a:b].astype(np.float64) ** 2))
    target_rms = np.sqrt(np.mean(replacement**2))
    if source_rms > 200 and target_rms > 200:
        replacement *= np.clip(source_rms / target_rms, 0.7, 1.4)
    # 12 ms crossfade inside the selected interval, preserving the global timeline.
    fade = min(round(0.012 * RATE), n // 2)
    weights = np.ones(n)
    weights[:fade] = np.linspace(0, 1, fade)
    weights[-fade:] = np.linspace(1, 0, fade)
    result[a:b] = np.clip(
        original[a:b] * (1 - weights) + replacement * weights, -32768, 32767
    ).astype("<i2")
    return result


def assemble(folder, edit, *, base="original.mp4", imported=False):
    start, end = edit["start"], edit["end"]
    analysis = json.loads((folder / "analysis.json").read_text(encoding="utf-8"))
    total = analysis["duration"]
    base_report = None
    if base == "result.mp4":
        base_report = json.loads((folder / "report.json").read_text(encoding="utf-8"))
        total = base_report["videoDuration"]
    length = end - start
    actual = duration("cloud-generated.mp4", folder, "video")
    if abs(actual - length) > 0.16:
        raise ValueError(
            "口型视频与配音的时长差超过 160 毫秒，请核对服务结果；未拼回原片。"
        )
    audio_base = "result.wav" if base_report else "cloud-original.wav"
    if not base_report:
        run(
            [FFMPEG, "-y", "-v", "error", "-i", base, "-vn", "-ac", "1",
             "-ar", str(RATE), "-c:a", "pcm_s16le", audio_base],
            folder,
        )
    original, _ = read_wav(folder / audio_base)
    samples = round(total * RATE)
    original = np.pad(original[:samples], (0, max(0, samples - len(original))))
    replacement, _ = read_wav(folder / "cloud-preview.wav")
    write_wav(
        folder / "cloud-result.wav", blend_audio(original, replacement, start, end)
    )
    # Match exact source frame indices. Do not stretch the whole generated clip, which
    # would move its mouth motion relative to the approved audio. Pad at most 4 frames.
    first, last = round(start * FPS), round(end * FPS)
    width, height, sar = video_geometry(base, folder)
    # Fit the patch using display dimensions, then pad to the base frame.
    # The concat filter requires both the same pixel dimensions and the same SAR.
    pixel_ratio = f"(dar/({sar}))"
    fit = (
        f"scale=w='max(2,min({width},round({height}*{pixel_ratio}/2)*2))'"
        f":h='max(2,min({height},round({width}/{pixel_ratio}/2)*2))',"
        f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,"
        f"setsar=ratio={sar}:max=65535"
    )
    filters = []
    pieces = []
    if first:
        filters.append(f"[0:v]trim=end_frame={first},setpts=PTS-STARTPTS[before]")
        pieces.append("[before]")
    filters.append(
        f"[1:v]{fit},fps={FPS},tpad=stop_mode=clone:stop_duration=0.2,"
        f"trim=end_frame={last-first},setpts=PTS-STARTPTS[patch]"
    )
    pieces.append("[patch]")
    if last < round(total * FPS):
        filters.append(f"[0:v]trim=start_frame={last},setpts=PTS-STARTPTS[after]")
        pieces.append("[after]")
    filters.append("".join(pieces) + f"concat=n={len(pieces)}:v=1:a=0[out]")
    run(
        [
            FFMPEG,
            "-y",
            "-v",
            "error",
            "-i",
            base,
            "-i",
            "cloud-generated.mp4",
            "-i",
            "cloud-result.wav",
            "-filter_complex",
            ";".join(filters),
            "-map",
            "[out]",
            "-map",
            "2:a",
            "-t",
            str(total),
            "-c:v",
            "libx264",
            "-preset",
            "fast",
            "-crf",
            "20",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-b:a",
            "160k",
            "-movflags",
            "+faststart",
            "cloud-result.mp4",
        ],
        folder,
    )
    av = {
        kind: duration("cloud-result.mp4", folder, kind) for kind in ["audio", "video"]
    }
    difference = abs(av["audio"] - av["video"]) * 1000
    if difference > 80:
        raise ValueError(f"拼接后音画时长差 {difference:.0f} 毫秒，超过检查阈值。")
    request = json.loads((folder / "cloud-edit.json").read_text(encoding="utf-8"))
    report = {
        "schema": "stagecue-cloud-repair-v1",
        "edit": edit,
        "models": None if imported else {"tts": "eleven_multilingual_v2", "lipSync": "lipsync-2"},
        "fit": json.loads((folder / "cloud-fit.json").read_text(encoding="utf-8")),
        "generatedWords": None if imported else True,
        "lipSyncApplied": None if imported else True,
        "generatedGestures": False,
        "voiceIdentityVerified": False,
        "humanReviewRequired": True,
        "originalDuration": analysis["duration"],
        "outputDuration": total,
        "durationDifferenceMs": round(difference, 2),
        "audioBoundaryFadeMs": 12,
        "audioGainRange": [0.7, 1.4],
        "videoBoundaryQuantizationMs": 20,
        "budgetReservationRmb": request["estimate"],
        "providerJobId": request.get("providerJobId"),
        "localRepairsIncluded": base_report is not None,
        "timeMap": base_report["timeMap"] if base_report else [
            {"start": 0, "end": total, "outputStart": 0, "outputEnd": total}
        ],
        "notes": [
            "仅替换所选一句，未合并另一版本的本地节奏和姿态修复。",
            "时长对齐不保证视觉口型准确或音色一致，请人工试听。",
        ],
    }
    if imported:
        report["replacementSource"] = "user-imported audio/video"
        report["originalSelection"] = request["edit"]
        report["notes"][0] = "已导入含音轨的修复视频，局部替换画面及声音。"
    (folder / "cloud-report.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8"
    )


def import_take(folder, edit):
    request = json.loads((folder / "cloud-edit.json").read_text(encoding="utf-8"))
    base = "result.mp4" if request.get("useLocalRepair") else "original.mp4"
    start, end = edit["start"], edit["end"]
    if base == "result.mp4":
        report = json.loads((folder / "report.json").read_text(encoding="utf-8"))
        spans = [p for p in report["timeMap"] if p["start"] < end and p["end"] > start]
        if (not spans or spans[0]["start"] > start + 1e-6
                or spans[-1]["end"] < end - 1e-6
                or any(abs(a["end"] - b["start"]) > 1e-6 for a, b in zip(spans, spans[1:]))):
            raise ValueError("选区包含已剪除的内容。请选择完整保留的范围，或以原片为底片。")

        def map_time(value, span):
            return span["outputStart"] + (value - span["start"]) * (
                (span["outputEnd"] - span["outputStart"]) / (span["end"] - span["start"])
            )

        start, end = map_time(start, spans[0]), map_time(end, spans[-1])
    start, end = round(start * FPS) / FPS, round(end * FPS) / FPS
    target = end - start
    video = duration("replacement.bin", folder, "video")
    audio = duration("replacement.bin", folder, "audio")
    streams = probe("replacement.bin", folder)["streams"]
    origins = [float(next(s for s in streams if s["codec_type"] == kind).get("start_time") or 0)
               for kind in ("video", "audio")]
    if abs(audio - video) > 0.08 or abs(origins[0] - origins[1]) > 0.08:
        raise ValueError("导入片段的音画起点或时长差超过 80 毫秒，请先校准片段。")
    tempo = video / target
    if not 0.8 <= tempo <= 1.25:
        raise ValueError(f"导入片段长 {video:.2f} 秒，目标长 {target:.2f} 秒，请调整选区。")
    run([FFMPEG, "-y", "-v", "error", "-i", "replacement.bin", "-map", "0:v:0", "-an", "-vf",
         f"setpts=(PTS-STARTPTS)/{tempo:.9f},fps={FPS},tpad=stop_mode=clone:stop_duration=0.08",
         "-frames:v", str(round(target * FPS)), "-c:v", "libx264", "-pix_fmt", "yuv420p",
         "cloud-generated.mp4"], folder)
    run([FFMPEG, "-y", "-v", "error", "-i", "replacement.bin", "-map", "0:a:0", "-vn", "-af",
         f"rubberband=tempo={tempo:.9f}:pitch=1:formant=preserved,apad,atrim=end_sample={round(target*RATE)}",
         "-ac", "1", "-ar", str(RATE), "-c:a", "pcm_s16le", "cloud-preview.wav"], folder)
    (folder / "cloud-fit.json").write_text(json.dumps({
        "sourceDuration": video, "targetDuration": target, "tempo": tempo
    }), encoding="utf-8")
    assemble(folder, {**edit, "start": start, "end": end}, base=base, imported=True)


def main():
    folder = pathlib.Path(sys.argv[2]).resolve()
    edit = json.loads((folder / "cloud-edit.json").read_text(encoding="utf-8"))["edit"]
    {"preview": preview, "assemble": assemble, "import": import_take}[sys.argv[1]](folder, edit)


if __name__ == "__main__":
    main()
