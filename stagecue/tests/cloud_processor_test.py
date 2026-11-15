"""Compatibility runner; tests live in tests/recording/cloud_processor_test.py."""

from pathlib import Path
import runpy

if __name__ == "__main__":
    runpy.run_path(
        str(Path(__file__).resolve().parent / "recording/cloud_processor_test.py"),
        run_name="__main__",
    )
