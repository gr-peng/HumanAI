import test from 'node:test';
import assert from 'node:assert/strict';
import { AudioInput } from '../../rehearsal/sensors.mjs';
import { ExpressionCoach, EXPRESSION_CHANNELS } from '../../rehearsal/expression.mjs';

// Exercise real PCM capture statistics and the visual coach side by side.
// Audio callbacks continue serving their original consumers, but the coach's
// canonical API takes only visual observations and the reminder's enabled state.
// Scripted frames and synthetic sound isolate coupling; they are not accuracy data.
const RATE = 16000;
const ORIGIN_MS = 10000;
const CHUNK = RATE / 10;
const neutral = Object.fromEntries(EXPRESSION_CHANNELS.map((key) => [key, 0.03]));
const geometry = { valid: true, yaw: 0, pitch: 0.35, roll: 0 };
const voicedHarmonics = (time) =>
  0.035 * Math.sin(2 * Math.PI * 150 * time) +
  0.018 * Math.sin(2 * Math.PI * 300 * time) +
  0.009 * Math.sin(2 * Math.PI * 450 * time);

function replay(signal, seconds, observe = () => ({})) {
  let elapsed = 0,
    faceAt = ORIGIN_MS;
  const segments = [],
    states = [],
    levels = [],
    coach = new ExpressionCoach();
  // null means the microphone has never been started, not silent PCM.
  const input =
    signal === null
      ? null
      : new AudioInput({
          now: () => elapsed,
          onReady() {},
          onStatus() {},
          onLevel: (level) => levels.push(level),
          onResult: (segment) => segments.push(segment),
        });
  if (input)
    Object.assign(input, {
      context: { sampleRate: RATE },
      active: true,
      transcribe: false,
      audioOrigin: 0,
      segmentStart: 0,
      samplesSeen: 0,
      lastVoice: -Infinity,
    });
  for (let start = 0; start < seconds * RATE; start += CHUNK) {
    elapsed = (start + CHUNK) / RATE;
    if (input)
      input.consume(
        Float32Array.from({ length: CHUNK }, (_, i) => signal((start + i) / RATE, start + i)),
      );
    const at = ORIGIN_MS + elapsed * 1000;
    if (at - faceAt >= 300 - 1e-7) faceAt = at;
    states.push(
      coach.update(
        {
          at: faceAt,
          status: 'active',
          blendshapes: neutral,
          geometry,
          ...observe(elapsed, faceAt),
        },
        { at, enabled: true },
      ),
    );
  }
  input?.flush();
  return { segments, states, levels };
}

const continuous = replay(voicedHarmonics, 18);
for (const [kind, signal] of [
  ['continuous speech', voicedHarmonics],
  ['brief breaths', (time) => (time % 2.5 < 1.5 ? voicedHarmonics(time) : 0)],
  ['three-second pauses', (time) => (time % 6 < 3 ? voicedHarmonics(time) : 0)],
  ['ten-second pause', (time) => (time >= 2 && time < 12 ? 0 : voicedHarmonics(time))],
  ['silence from the start', () => 0],
  ['quiet speech below the activity threshold', (time) => voicedHarmonics(time) / 100],
  ['alternating noise', (_, index) => (index % 2 ? 0.02 : -0.02)],
  ['microphone never started', null],
]) {
  test('the same reliable face has identical entry and sustained cues during ' + kind, () => {
    const result = replay(signal, 18);
    assert.deepEqual(
      result.states,
      continuous.states,
      'sound must not change visual evidence, timing, status or explanations',
    );
    const first = result.states.find((state) => state.remind);
    assert.ok(first.at - ORIGIN_MS >= 4000 && first.at - ORIGIN_MS <= 6000);
    assert.ok(result.states.filter((state) => state.at >= first.at).every((state) => state.remind));
    if (kind === 'microphone never started') assert.equal(result.levels.length, 0);
    if (kind === 'silence from the start' || kind.startsWith('quiet speech'))
      assert.ok(result.levels.every((level) => !level.voiceActive));
    if (kind.includes('pause') || kind === 'brief breaths')
      assert.ok(
        result.levels.some((level) => level.voiceActive) &&
          result.levels.some((level) => !level.voiceActive),
      );
  });
}

test('credible facial change withdraws during a long pause just as it does during speech', () => {
  const observe = (time) => ({
    blendshapes: {
      ...neutral,
      browInnerUp: time >= 7 && time < 10 ? 0.35 : 0.03,
    },
  });
  const voiced = replay(voicedHarmonics, 18, observe);
  for (const signal of [
    null,
    () => 0,
    (time) => (time >= 5 && time < 15 ? 0 : voicedHarmonics(time)),
  ]) {
    const result = replay(signal, 18, observe);
    assert.deepEqual(result.states, voiced.states);
    assert.ok(result.states.some((state) => state.remind && state.at < ORIGIN_MS + 7000));
    const recovered = result.states.find(
      (state) => state.at >= ORIGIN_MS + 7000 && state.status === 'varied',
    );
    assert.ok(
      recovered && recovered.at <= ORIGIN_MS + 9000,
      'new facial movement must be observed without waiting for speech to resume',
    );
    assert.equal(recovered.remind, false);
    assert.ok(
      result.states.some((state) => state.at >= ORIGIN_MS + 15000 && state.remind),
      'a later independent stable interval remains eligible',
    );
  }
});

test('silence never substitutes for missing, stale, incomplete or side-facing visual evidence', () => {
  for (const observe of [
    () => ({ status: 'missing' }),
    () => ({ at: ORIGIN_MS }),
    () => ({ blendshapes: { ...neutral, browInnerUp: null } }),
    () => ({ geometry: { valid: false, reason: '面部未完整入镜' } }),
    () => ({ geometry: { valid: false, orientationLimited: true, reason: '脸部侧向较多' } }),
  ]) {
    for (const signal of [null, () => 0]) {
      const result = replay(signal, 18, observe);
      assert.ok(result.states.every((state) => !state.remind));
      assert.equal(result.states.at(-1).status, 'unavailable');
      assert.equal(result.states.at(-1).lowVariationMs, 0);
    }
  }
});

test('visual loss during silence withdraws immediately and recovered frames start fresh', () => {
  const result = replay(
    () => 0,
    18,
    (time) => (time >= 7 && time < 10 ? { status: 'missing' } : {}),
  );
  assert.ok(result.states.some((state) => state.remind && state.at < ORIGIN_MS + 7000));
  for (const state of result.states.filter(
    (state) => state.at >= ORIGIN_MS + 7000 && state.at < ORIGIN_MS + 10000,
  )) {
    assert.equal(state.remind, false);
    assert.equal(state.lowVariationMs, 0);
    assert.equal(state.status, 'unavailable');
  }
  const next = result.states.find((state) => state.remind && state.at >= ORIGIN_MS + 10000);
  assert.ok(next && next.at >= ORIGIN_MS + 14000 && next.at <= ORIGIN_MS + 16000);
});

test('original continuous eight-second and silence segments retain their acoustic behavior', () => {
  assert.equal(continuous.segments[0].start, 0);
  assert.equal(continuous.segments[0].end, 8);
  assert.ok(
    continuous.segments.every(
      (segment) => segment.acousticOnly && segment.acoustics.voicedFrames > 0,
    ),
  );
  const silent = replay(() => 0, 18);
  assert.deepEqual(
    silent.segments.map(({ start, end }) => ({ start, end })),
    [
      { start: 0, end: 8 },
      { start: 8, end: 16 },
      { start: 16, end: 18 },
    ],
  );
  assert.ok(silent.segments.every((segment) => segment.silence));
  const alternating = replay((_, index) => (index % 2 ? 0.02 : -0.02), 18);
  assert.ok(alternating.levels.every((level) => level.speechDetected));
  assert.ok(alternating.segments.every((segment) => segment.acoustics.voicedFrames === 0));
});

test('original pause-delimited acoustic blocks still reach voice consumers independently', () => {
  const result = replay((time) => (time % 2.5 < 1.5 ? voicedHarmonics(time) : 0), 18);
  const shortBlocks = result.segments.filter(
    (segment) =>
      segment.acousticOnly && segment.end - segment.start >= 2 && segment.end - segment.start <= 3,
  );
  assert.ok(shortBlocks.length >= 5);
  assert.ok(shortBlocks.every((segment) => segment.acoustics.rangeSemitones === null));
  assert.ok(shortBlocks.every((segment) => segment.acoustics.voicedFrames > 0));
});
