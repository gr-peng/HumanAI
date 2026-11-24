import test from 'node:test';
import assert from 'node:assert/strict';
import { AcousticCoach, acousticEvidence } from '../../rehearsal/acoustics.mjs';

// Engineered signals verify timing/state, not accuracy on human speech.
function signal(
  seconds,
  {
    rate = 16000,
    pitch = 150,
    expressive = false,
    gain = 1,
    noise = false,
    tone = false,
    varyLevel = false,
    varyRhythm = false,
    pitchSwing = expressive ? 4 : 0,
  } = {},
) {
  let phase = 0,
    pulsePhase = 0,
    seed = 19;
  return Float32Array.from({ length: Math.round(seconds * rate) }, (_, i) => {
    const t = i / rate;
    const hz = pitch * 2 ** ((pitchSwing * Math.sin(t * 4)) / 12);
    phase += (2 * Math.PI * hz) / rate;
    pulsePhase += (Math.PI * (varyRhythm ? (Math.floor(t / 1.5) % 2 ? 8 : 1) : 4)) / rate;
    const envelope = tone ? 1 : 0.2 + 0.8 * Math.sin(pulsePhase) ** 2;
    seed = (1664525 * seed + 1013904223) >>> 0;
    return (
      gain *
      (varyLevel ? 10 ** ((8 * Math.sin(t * 3)) / 20) : 1) *
      (noise
        ? (seed / 2 ** 32 - 0.5) * 0.3
        : envelope * 0.12 * (Math.sin(phase) + 0.35 * Math.sin(2 * phase)))
    );
  });
}

function replay(parts, rate = 16000, block = 2048) {
  const coach = new AcousticCoach(),
    timeline = [];
  let start = 0;
  for (const samples of parts) {
    for (let i = 0; i < samples.length; i += block) {
      const x = samples.subarray(i, i + block);
      coach.feed(x, { sampleRate: rate, startSample: start, audioOrigin: 2 });
      start += x.length;
      timeline.push({ time: start / rate, ...coach.snapshot(2 + start / rate) });
    }
  }
  return { coach, timeline };
}

test('joint low variation enters in 5–8 seconds and remains visible without ASR', () => {
  const { timeline } = replay([signal(14)]);
  const first = timeline.find((s) => s.remind);
  assert.ok(first, JSON.stringify(timeline.at(-1)));
  assert.ok(first.time >= 5 && first.time <= 8, first.time);
  assert.ok(timeline.filter((s) => s.time >= first.time).every((s) => s.remind));
  assert.match(acousticEvidence(first), /半音.*dB.*节奏.*有效音高.*非静音/);
});

test('changing pitch or envelope, silence, weak voice, stationary tone and noise cannot first trigger', () => {
  for (const options of [
    { expressive: true },
    { varyLevel: true },
    { varyRhythm: true },
    { gain: 0 },
    { gain: 0.01 },
    { noise: true },
    { tone: true },
  ]) {
    const { timeline } = replay([signal(12, options)]);
    assert.equal(
      timeline.some((s) => s.remind),
      false,
      JSON.stringify(options),
    );
    if (options.noise) assert.equal(timeline.at(-1).status, 'unavailable');
    if (options.gain === 0) assert.equal(timeline.at(-1).status, 'pause');
    if (options.gain === 0.01) assert.equal(timeline.at(-1).status, 'soft');
  }
});

test('a breath holds the cue; a sentence pause withdraws but retains fresh evidence', () => {
  const { timeline } = replay([
    signal(8),
    signal(0.32, { gain: 0 }),
    signal(4),
    signal(2, { gain: 0 }),
    signal(2),
  ]);
  assert.ok(timeline.filter((s) => s.time > 7 && s.time < 12).every((s) => s.remind));
  assert.ok(timeline.filter((s) => s.time > 13.5 && s.time < 14.32).every((s) => !s.remind));
  const resumed = timeline.find((s) => s.time > 14.32 && s.remind);
  assert.ok(resumed && resumed.time >= 14.8 && resumed.time < 15.8, JSON.stringify(resumed));
});

test('four seconds, a normal pause, then four seconds do not restart first-cue timing', () => {
  for (const pause of [0.32, 0.8, 1, 2]) {
    const { timeline } = replay([signal(4), signal(pause, { gain: 0 }), signal(4)]);
    const first = timeline.find((s) => s.remind);
    assert.ok(first, `no cue after 4 + ${pause} + 4`);
    assert.ok(
      first.time >= 5.8 + pause && first.time <= 6.6 + pause,
      JSON.stringify({ pause, first }),
    );
    assert.ok(timeline.filter((s) => s.time > 4.2 && s.time < 4 + pause).every((s) => !s.remind));
  }
  const { timeline } = replay([signal(4), signal(3, { gain: 0 }), signal(4)]);
  assert.equal(
    timeline.some((s) => s.remind),
    false,
    'a long pause starts a fresh observation',
  );
});

test('silence is excluded from pitch coverage, while non-silent failures stay in its denominator', () => {
  const voice = signal(8),
    noise = signal(8, { noise: true });
  // Periodic voice interrupted by brief unvoiced sound, not zero-filled silence.
  for (let i = 0; i < voice.length; i++) if (i % 5120 >= 3200) voice[i] = noise[i];
  const plain = replay([voice]).timeline.at(-1);
  const paused = replay([
    voice.slice(0, 64000),
    signal(1, { gain: 0 }),
    voice.slice(64000),
  ]).timeline.at(-1);
  assert.ok(plain.coverage < 0.8 && plain.coverage > 0.3, plain.coverage);
  assert.ok(Math.abs(paused.coverage - plain.coverage) < 0.04, JSON.stringify({ plain, paused }));
  assert.ok(Math.abs(paused.coverage - paused.voicedSeconds / paused.analyzedSeconds) < 1e-8);
  assert.ok(paused.duration > paused.analyzedSeconds + 0.8);
  const quiet = replay([signal(3, { gain: 0 })]).timeline.at(-1);
  assert.equal(quiet.coverage, null);
  assert.equal(quiet.status, 'pause');
});

test('an isolated accent cannot repeatedly reset speech or withdraw a sustained cue', () => {
  for (const accent of [0.1, 0.2, 0.35]) {
    for (const options of [{ pitch: 205, gain: 1.8 }, { gain: 3.5 }]) {
      const { timeline } = replay([signal(4), signal(accent, options), signal(4)]);
      const first = timeline.find((s) => s.remind);
      assert.ok(first && first.time <= 8, JSON.stringify({ accent, options, first }));
      const holding = replay([signal(8), signal(accent, options), signal(4)]).timeline;
      assert.ok(
        holding.filter((s) => s.time > 7).every((s) => s.remind),
        `short ${accent}s ${JSON.stringify(options)} accent flickers`,
      );
      const settled = holding.filter((s) => s.time > 8 + accent + 0.4);
      assert.ok(
        settled.every((s) => s.resetCount === 0),
        'one accent must not reset the observation',
      );
      for (let i = 1; i < settled.length; i++)
        assert.ok(
          settled[i].changeSeconds <= settled[i - 1].changeSeconds,
          'an old peak must not add variation support after the voice has settled',
        );
    }
  }
});

test('old low variation cannot reshow after a sentence pause into expressive speech', () => {
  const { timeline } = replay([signal(9), signal(1, { gain: 0 }), signal(5, { expressive: true })]);
  assert.ok(timeline.some((s) => s.time < 9 && s.remind));
  assert.ok(timeline.filter((s) => s.time >= 10).every((s) => !s.remind));
});

test('snapshot polling never advances speech, entry or variation confirmation', () => {
  const { coach } = replay([signal(5.8)]);
  const before = coach.snapshot(7.8);
  for (let i = 0; i < 20; i++) assert.deepEqual(coach.snapshot(7.8), before);
  coach.evaluate(before.end);
  assert.deepEqual(coach.snapshot(7.8), before);
  assert.equal(before.remind, false);
  assert.equal(coach.snapshot(8.6).status, 'stale');
});

test('repeated sentence pauses retain recent speech, but sparse speech cannot accumulate forever', () => {
  const normal = replay(
    Array.from({ length: 4 }, () => [signal(2), signal(1, { gain: 0 })]).flat(),
  ).timeline;
  const first = normal.find((s) => s.remind);
  assert.ok(first && first.time <= 10.1, JSON.stringify(first));
  const sparse = replay(
    Array.from({ length: 6 }, () => [signal(1), signal(2, { gain: 0 })]).flat(),
  ).timeline;
  assert.equal(
    sparse.some((s) => s.remind),
    false,
  );
});

test('sustained pitch, loudness and rhythm changes withdraw, including a held contrast', () => {
  for (const options of [
    { pitch: 205 },
    { gain: 3.5 },
    { varyLevel: true },
    { varyRhythm: true },
  ]) {
    const { timeline } = replay([signal(10), signal(5, options)]);
    const off = timeline.find((s) => s.time > 10 && !s.remind);
    assert.ok(off && off.time <= 12, JSON.stringify({ options, off }));
    assert.equal(timeline.at(-1).remind, false, JSON.stringify(options));
  }
});

test('new expression and poor quality retract old advice within two seconds', () => {
  for (const options of [{ expressive: true }, { noise: true }, { gain: 0.01 }]) {
    const { timeline } = replay([signal(10), signal(4, options)]);
    assert.ok(timeline.find((s) => s.time < 10 && s.remind));
    const off = timeline.find((s) => s.time >= 10 && !s.remind);
    assert.ok(off && off.time - 10 <= 2, JSON.stringify({ options, off }));
    assert.equal(timeline.at(-1).remind, false);
  }
});

test('short peaks and sample time are invariant to block boundaries at 16/44.1/48 kHz', () => {
  for (const rate of [16000, 44100, 48000]) {
    const parts = [
      signal(8.03, { rate }),
      signal(0.2, { rate, pitch: 205, gain: 1.8 }),
      signal(2, { rate }),
    ];
    const a = replay(parts, rate, 2048).coach;
    const b = replay(parts, rate, 997).coach;
    assert.deepEqual(a.frames, b.frames);
    assert.deepEqual(a.snapshot(12.23), b.snapshot(12.23));
    assert.equal(a.state.resetCount, 0);
    assert.equal(a.state.remind, true);
    assert.ok(a.state.end <= 12.23 && a.state.end > 12.03);
  }
});

test('stale, disabled and discontinuous input withdraws and cannot reuse an old low-variation run', () => {
  const { coach } = replay([signal(9)]);
  assert.equal(coach.snapshot(11).remind, true);
  assert.equal(coach.snapshot(12).status, 'stale');
  assert.equal(coach.snapshot(12).remind, false);
  coach.feed(signal(1), { sampleRate: 16000, startSample: 12 * 16000, audioOrigin: 2 });
  assert.equal(coach.snapshot(15).remind, false);
  assert.equal(coach.snapshot(15, false).status, 'off');
});

test('features and baseline stay bounded through a long rehearsal, without retaining PCM history', () => {
  const { coach } = replay([signal(135)]);
  assert.ok(coach.frames.length <= 3001);
  assert.ok(coach.baseline.length <= 121);
  assert.equal(coach.pcm.length, 480);
  assert.ok(coach.state.trend.duration <= 30.04);
});

test('a personal flat baseline cannot normalize away another low-variation passage after a pause', () => {
  const { timeline } = replay([
    signal(24, { pitchSwing: 1.25 }),
    signal(2, { gain: 0 }),
    signal(9, { pitchSwing: 1.25 }),
  ]);
  assert.ok(timeline.some((s) => s.time < 24 && s.remind));
  assert.ok(timeline.some((s) => s.time > 31 && s.time < 34 && s.remind));
  assert.ok(timeline.at(-1).baselineWindows >= 8);
});
