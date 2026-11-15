import pathlib
import sys
import unittest
import numpy as np

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from recording.processors import repair


@unittest.skipUnless(
    (ROOT / "models/denoise-bd.rnnn").exists(), "Optional denoise model not installed"
)
class DenoiseTests(unittest.TestCase):
    def test_noise_reduction_keeps_sample_count_and_compensates_delay(self):
        folder = ROOT / "tests/output/denoise"
        folder.mkdir(parents=True, exist_ok=True)
        rng = np.random.default_rng(42)
        rate = 48000
        t = np.arange(rate * 4) / rate
        signal = rng.normal(0, 0.008, len(t))
        voice = (t > 1) & (t < 3)
        signal[voice] += 0.12 * np.sin(2 * np.pi * 180 * t[voice]) + 0.04 * np.sin(
            2 * np.pi * 540 * t[voice]
        )
        repair.write_wav(folder / "input.wav", np.int16(signal * 32767))
        report = repair.denoise_audio(folder, "input.wav", "output.wav")
        out, sr = repair.read_wav(folder / "output.wav")
        original, _ = repair.read_wav(folder / "input.wav")
        self.assertEqual(sr, rate)
        self.assertEqual(len(out), len(original))
        self.assertEqual(report["delayCompensationMs"], 10)
        self.assertLess(
            np.sqrt(np.mean(out[rate // 5 : rate // 2].astype(float) ** 2)),
            np.sqrt(np.mean(original[rate // 5 : rate // 2].astype(float) ** 2)) * 0.8,
        )
        # Cross-correlation restricted to the filter's expected latency window.
        x = original[rate : rate * 3 : 3].astype(float)
        y = out[rate : rate * 3 : 3].astype(float)
        size = 1 << (len(x) * 2 - 1).bit_length()
        corr = np.fft.irfft(np.fft.rfft(y, size) * np.conj(np.fft.rfft(x, size)), size)
        lags = np.arange(-80, 81)
        lag = int(lags[np.argmax(corr[lags % size])])
        self.assertLess(abs(lag / 16), 2)


if __name__ == "__main__":
    unittest.main(verbosity=2)
