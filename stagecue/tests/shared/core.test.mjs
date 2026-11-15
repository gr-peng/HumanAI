import test from 'node:test';
import assert from 'node:assert/strict';
import { countUnits } from '../../shared/text.mjs';
import { resample } from '../../shared/audio.mjs';

test('language counts include apostrophes; Chinese mode explicitly counts only Han characters', () => {
  assert.equal(countUnits("Let's practice a 3 minute talk."), 6);
  assert.equal(countUnits('今天 AI 很好！', 'chinese'), 4);
  assert.equal(countUnits('...'), 0);
});

test('resampling preserves duration and DC amplitude', () => {
  const out = resample(new Float32Array(48000).fill(0.25), 48000);
  assert.equal(out.length, 16000);
  assert.ok(out.every((x) => Math.abs(x - 0.25) < 1e-6));
});
