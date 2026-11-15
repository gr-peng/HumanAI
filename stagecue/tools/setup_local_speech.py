"""Run with Python 3.12 to install optional offline recording ASR. No media uploaded."""

import json
import os
import pathlib
import subprocess
import sys

root = pathlib.Path(__file__).resolve().parents[1]
target = root / "vendor/python312"
subprocess.run(
    [
        sys.executable,
        "-m",
        "pip",
        "install",
        "--no-compile",
        "--only-binary=:all:",
        "--target",
        str(target),
        "faster-whisper==1.2.1",
    ],
    check=True,
)
sys.path.insert(0, str(target))
os.environ["HF_HUB_DISABLE_XET"] = "1"
from huggingface_hub import snapshot_download

snapshot_download(
    "Systran/faster-whisper-small",
    local_dir=root / "models/faster-whisper-small",
    allow_patterns=["model.bin", "*.json", "*.txt"],
)
(root / "local-speech-config.json").write_text(
    json.dumps({"python": sys.executable}), encoding="utf8"
)
print("Offline recording ASR installed. Downloads only; media stays on this computer.")
