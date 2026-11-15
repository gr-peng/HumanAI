"""Compatibility runner; tests live in tests/recording/denoise_test.py."""

from pathlib import Path
import runpy

if __name__ == "__main__":
    runpy.run_path(
        str(Path(__file__).resolve().parent / "recording/denoise_test.py"),
        run_name="__main__",
    )
