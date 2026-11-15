"""Compatibility entry point for the optional recording ASR installer."""

from pathlib import Path
import runpy

if __name__ == "__main__":
    runpy.run_path(
        str(Path(__file__).resolve().parent / "tools/setup_local_speech.py"),
        run_name="__main__",
    )
