"""Download rehearsal recognition/display models without changing recording paths."""

import argparse
import json
from pathlib import Path
import shutil
import tarfile
import urllib.request

ROOT = Path(__file__).resolve().parents[2] / "models" / "rehearsal"
MODELS = {
    "zipformer": (
        "csukuangfj/sherpa-onnx-streaming-zipformer-en-2023-06-21",
        "sherpa-onnx-streaming-zipformer-en-2023-06-21",
        [
            "tokens.txt",
            "encoder-epoch-99-avg-1.int8.onnx",
            "decoder-epoch-99-avg-1.onnx",
            "joiner-epoch-99-avg-1.int8.onnx",
        ],
    ),
    "small.en": (
        "Systran/faster-whisper-small.en",
        "faster-whisper-small.en",
        ["config.json", "model.bin", "tokenizer.json", "vocabulary.txt"],
    ),
}
CASING_NAME = "sherpa-onnx-online-punct-en-2024-08-06"
CASING_URL = f"https://github.com/k2-fsa/sherpa-onnx/releases/download/punctuation-models/{CASING_NAME}.tar.bz2"


def download_casing():
    destination = ROOT / CASING_NAME
    destination.mkdir(parents=True, exist_ok=True)
    files = ["model.int8.onnx", "bpe.vocab"]
    if all((destination / name).is_file() for name in files):
        print(f"Already present: {destination}", flush=True)
        return
    # The official archive also includes fp32 weights. Extract only these two
    # named members, never archive-controlled filesystem paths or other weights.
    print(f"Downloading {CASING_NAME} (official archive, 30.7 MB)", flush=True)
    with urllib.request.urlopen(CASING_URL, timeout=120) as source:
        with tarfile.open(fileobj=source, mode="r|bz2") as archive:
            for member in archive:
                filename = member.name.removeprefix("./").removeprefix(
                    f"{CASING_NAME}/"
                )
                if filename not in files or not member.isfile():
                    continue
                target = destination / filename
                partial = target.with_suffix(target.suffix + ".part")
                with archive.extractfile(member) as data, partial.open("wb") as output:
                    shutil.copyfileobj(data, output)
                partial.replace(target)
    if not all((destination / name).is_file() for name in files):
        raise FileNotFoundError(
            "Official casing archive did not contain the required model files"
        )
    print(f"Ready: {destination}", flush=True)


def download(name):
    repository, directory, files = MODELS[name]
    destination = ROOT / directory
    destination.mkdir(parents=True, exist_ok=True)
    metadata = destination / "source.json"
    if metadata.is_file():
        revision = json.loads(metadata.read_text(encoding="utf-8"))["revision"]
    else:
        with urllib.request.urlopen(
            f"https://huggingface.co/api/models/{repository}"
        ) as response:
            revision = json.load(response)["sha"]
        # Record the selected upstream revision before downloading so rerunning
        # after an interrupted download does not mix files from different versions.
        metadata.write_text(
            json.dumps(
                {"repository": repository, "revision": revision, "files": files},
                indent=2,
            ),
            encoding="utf-8",
        )
    for filename in files:
        target = destination / filename
        if target.is_file():
            print(f"Already present: {filename}", flush=True)
            continue
        url = f"https://huggingface.co/{repository}/resolve/{revision}/{filename}"
        partial = target.with_suffix(target.suffix + ".part")
        print(f"Downloading {repository}/{filename}", flush=True)
        with urllib.request.urlopen(url, timeout=120) as source, partial.open(
            "wb"
        ) as output:
            shutil.copyfileobj(source, output)
        partial.replace(target)
    print(f"Ready: {destination}", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--engine", choices=["zipformer", "small.en", "all"], default="all"
    )
    args = parser.parse_args()
    for engine in ["zipformer", "small.en"] if args.engine == "all" else [args.engine]:
        download(engine)
        if engine == "zipformer":
            download_casing()
