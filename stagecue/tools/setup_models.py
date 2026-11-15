"""Download and verify the browser models and the local denoiser."""

import hashlib
import json
import pathlib
import urllib.request
from concurrent.futures import ThreadPoolExecutor

ROOT = pathlib.Path(__file__).resolve().parents[1]


def install(asset):
    target = ROOT / asset["file"]
    expected = asset["sha256"]
    if target.is_file() and hashlib.sha256(target.read_bytes()).hexdigest() == expected:
        return

    request = urllib.request.Request(asset["url"], headers={"User-Agent": "HumanAI"})
    with urllib.request.urlopen(request, timeout=120) as response:
        data = response.read()

    if asset["file"] == "vendor/transformers.js":
        # Browser modules cannot resolve bare npm imports.
        data = data.replace(b'from "onnxruntime-common"', b'from "./ort.mjs"')
        data = data.replace(b'from "onnxruntime-web"', b'from "./ort.mjs"')
        data = data.replace(b"\r\n", b"\n")
        if hashlib.sha256(data).hexdigest() != expected:
            data = data.replace(b"\n", b"\r\n")

    if hashlib.sha256(data).hexdigest() != expected:
        raise ValueError(f"Checksum mismatch: {asset['file']}")
    target.parent.mkdir(parents=True, exist_ok=True)
    temporary = target.with_name(target.name + ".part")
    temporary.write_bytes(data)
    temporary.replace(target)
    print(f"Installed {asset['file']}", flush=True)


def main():
    assets = json.loads((ROOT / "asset-manifest.json").read_text(encoding="utf-8"))
    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(install, assets["files"]))
    print("HumanAI model files are ready.")


if __name__ == "__main__":
    main()
