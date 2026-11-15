"""Filesystem locations anchored to stagecue, independent of process cwd."""

from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SPEECH_SCRIPT = ROOT / "recording" / "processors" / "speech.py"
