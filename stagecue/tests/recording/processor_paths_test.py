"""Refactor contracts: private processors share media I/O and keep legacy entry points."""

import importlib.util
import json
import pathlib
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

import numpy as np

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from recording.processors import cloud, media, paths, repair
from tools import setup_models


class ProcessorBoundaryTests(unittest.TestCase):
    def test_paths_still_target_shared_assets_and_configuration(self):
        self.assertEqual(paths.ROOT, ROOT)
        self.assertEqual(repair.ROOT, ROOT)
        self.assertEqual(setup_models.ROOT, ROOT)
        self.assertEqual(paths.SPEECH_SCRIPT, ROOT / "recording/processors/speech.py")
        self.assertTrue(paths.SPEECH_SCRIPT.is_file())
        self.assertTrue((ROOT / "asset-manifest.json").is_file())

    def test_processors_share_media_functions_without_cloud_importing_repair(self):
        for name in ("run", "probe", "read_wav", "write_wav"):
            self.assertIs(getattr(cloud, name), getattr(media, name))
            self.assertIs(getattr(repair, name), getattr(media, name))
        self.assertNotIn(
            "from .repair import",
            pathlib.Path(cloud.__file__).read_text(encoding="utf8"),
        )
        self.assertNotIn(
            "from repair_processor import",
            pathlib.Path(cloud.__file__).read_text(encoding="utf8"),
        )

    def test_legacy_imports_still_expose_the_canonical_functions(self):
        for filename, canonical, names in (
            ("repair_processor.py", repair, ("prepare", "render", "make_plan")),
            ("cloud_processor.py", cloud, ("preview", "assemble", "blend_audio")),
        ):
            spec = importlib.util.spec_from_file_location(
                "legacy_processor", ROOT / filename
            )
            legacy = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(legacy)
            for name in names:
                self.assertIs(getattr(legacy, name), getattr(canonical, name))

    def test_legacy_and_canonical_cli_accept_the_same_action_from_another_cwd(self):
        with tempfile.TemporaryDirectory() as folder:
            results = [
                subprocess.run(
                    [sys.executable, "-X", "utf8", str(entry), "unsupported", folder],
                    cwd=folder,
                    capture_output=True,
                    text=True,
                    creationflags=media.FLAGS,
                )
                for entry in (
                    ROOT / "repair_processor.py",
                    pathlib.Path(repair.__file__),
                )
            ]
        for result in results:
            self.assertEqual(result.returncode, 1)
            self.assertEqual(result.stderr.strip(), "Unknown operation")

    def test_verified_assets_do_not_download_again(self):
        assets = json.loads((ROOT / "asset-manifest.json").read_text(encoding="utf8"))
        asset = next(
            (item for item in assets["files"] if (ROOT / item["file"]).is_file()), None
        )
        if asset is None:
            self.skipTest("Browser model dependencies have not been installed")
        with mock.patch.object(setup_models.urllib.request, "urlopen") as download:
            setup_models.install(asset)
        download.assert_not_called()

    def test_wav_helpers_preserve_pcm_samples_and_default_sample_rate(self):
        samples = np.array([-32768, -123, 0, 123, 32767], dtype="<i2")
        with tempfile.TemporaryDirectory() as folder:
            target = pathlib.Path(folder) / "sample.wav"
            media.write_wav(target, samples)
            actual, rate = media.read_wav(target)
        np.testing.assert_array_equal(actual, samples)
        self.assertEqual(rate, 48000)

    def test_existing_cancel_marker_prevents_subprocess_creation(self):
        with tempfile.TemporaryDirectory() as folder:
            folder = pathlib.Path(folder)
            (folder / "cancel").touch()
            with mock.patch.object(media.subprocess, "Popen") as spawn:
                with self.assertRaisesRegex(RuntimeError, "处理已取消"):
                    media.run(["not-started"], folder)
            spawn.assert_not_called()

    def test_cancel_during_subprocess_wait_kills_and_drains_child(self):
        with tempfile.TemporaryDirectory() as folder:
            folder = pathlib.Path(folder)
            process = mock.Mock()

            def communicate(timeout=None):
                if timeout is not None:
                    (folder / "cancel").touch()
                    raise subprocess.TimeoutExpired("fixture", timeout)
                return b"", b""

            process.communicate.side_effect = communicate
            with mock.patch.object(media.subprocess, "Popen", return_value=process):
                with self.assertRaisesRegex(RuntimeError, "处理已取消"):
                    media.run(["fixture"], folder)
            process.kill.assert_called_once_with()
            self.assertEqual(process.communicate.call_count, 2)


if __name__ == "__main__":
    unittest.main(verbosity=2)
