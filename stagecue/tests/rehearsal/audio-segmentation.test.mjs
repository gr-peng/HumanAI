import test from 'node:test';
import assert from 'node:assert/strict';
import { AudioInput } from '../../rehearsal/sensors.mjs';

// Preserve the existing PCM activity, acoustic segmentation and source timing
// after removing the expression-only short audio window.
const harmonic = (time) =>
  0.035 * Math.sin(2 * Math.PI * 150 * time) + 0.018 * Math.sin(2 * Math.PI * 300 * time);

function capture({ rate = 16000, origin = 17, deliveryLag = 0 } = {}) {
  let now = origin;
  const segments = [],
    levels = [],
    positions = [];
  const input = new AudioInput({
    now: () => now,
    onLevel: (level) => levels.push(level),
    onSamples: (samples, position) => positions.push({ ...position, length: samples.length }),
    onReady() {},
    onStatus() {},
    onResult: (segment) => segments.push(segment),
  });
  Object.assign(input, {
    context: { sampleRate: rate, state: 'closed' },
    active: true,
    transcribe: false,
    audioOrigin: origin,
    segmentStart: origin,
    samplesSeen: 0,
    lastVoice: -Infinity,
  });
  return {
    input,
    segments,
    levels,
    positions,
    feed(seconds, signal = harmonic, chunk = 2048) {
      const end = input.samplesSeen + Math.round(seconds * rate);
      while (input.samplesSeen < end) {
        const begin = input.samplesSeen;
        const count = Math.min(chunk, end - begin);
        const samples = Float32Array.from({ length: count }, (_, index) =>
          signal((begin + index) / rate, begin + index),
        );
        now = origin + (begin + count) / rate + deliveryLag;
        input.consume(samples);
      }
    },
  };
}

test('continuous audio retains eight-second acoustic segments and full PCM delivery', () => {
  const run = capture();
  run.feed(4);
  assert.equal(run.segments.length, 0);
  run.feed(13);
  assert.equal(run.segments.length, 2);
  let expectedStart = 17;
  for (const segment of run.segments) {
    assert.equal(segment.start, expectedStart);
    assert.ok(segment.end - segment.start >= 8 && segment.end - segment.start <= 8.128);
    assert.equal(segment.acousticOnly, true);
    assert.equal(segment.valid, true);
    assert.equal(segment.audio, undefined);
    assert.ok(segment.acoustics.voicedFrames >= 40);
    assert.ok(segment.acoustics.rangeSemitones < 0.1);
    expectedStart = segment.end;
  }
  let position = 0;
  for (const batch of run.positions) {
    assert.equal(batch.audioOrigin, 17);
    assert.equal(batch.startSample, position);
    position += batch.length;
  }
  assert.equal(position, 17 * 16000, 'the local ASR receives every PCM sample');
  assert.ok(run.levels.every((level) => level.speechDetected && level.voiceActive));
});

test('delayed delivery does not move acoustic segment or PCM source positions', () => {
  for (const rate of [16000, 44100, 48000]) {
    const timely = capture({ rate }),
      delayed = capture({ rate, deliveryLag: 13 });
    timely.feed(9);
    delayed.feed(9);
    assert.deepEqual(delayed.segments, timely.segments);
    assert.deepEqual(delayed.positions, timely.positions);
    assert.deepEqual(delayed.levels, timely.levels);
    assert.equal(delayed.segments[0].start, 17);
    assert.ok(delayed.segments[0].end <= 25 + 2048 / rate);
  }
});

test('a natural pause still closes the original acoustic segment before eight seconds', () => {
  const run = capture();
  run.feed(1.5, harmonic, 1600);
  run.feed(1, () => 0, 1600);
  assert.equal(run.segments.length, 1);
  const segment = run.segments[0];
  assert.equal(segment.start, 17);
  assert.ok(segment.end - segment.start >= 2 && segment.end - segment.start <= 2.4);
  assert.equal(segment.acousticOnly, true);
  assert.ok(segment.acoustics.voicedFrames > 0);
  assert.equal(run.levels.at(-1).speechDetected, false);
  assert.equal(run.levels.at(-1).voiceActive, false);
});

test('cancel releases buffered PCM and resets the original audio activity', () => {
  const run = capture();
  run.feed(2);
  const retained = [...run.input.chunks];
  assert.ok(retained.some((chunk) => chunk.some((sample) => sample !== 0)));
  run.input.cancel();
  assert.equal(run.input.active, false);
  assert.equal(run.input.count, 0);
  assert.equal(run.input.chunks.length, 0);
  assert.ok(retained.every((chunk) => chunk.every((sample) => sample === 0)));
  assert.equal(run.levels.at(-1).voiceActive, false);
});

test('a new microphone round uses an empty segment and its own source origin', async () => {
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const previousContext = globalThis.AudioContext,
    previousNode = globalThis.AudioWorkletNode;
  let now = 50;
  const positions = [],
    segments = [];
  const track = { addEventListener() {}, removeEventListener() {}, stop() {} };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track] }) } },
  });
  globalThis.AudioContext = class {
    sampleRate = 16000;
    state = 'running';
    audioWorklet = { addModule: async () => {} };
    async resume() {}
    createMediaStreamSource() {
      return { connect() {}, disconnect() {} };
    }
    async close() {
      this.state = 'closed';
    }
  };
  globalThis.AudioWorkletNode = class {
    port = {};
    disconnect() {}
  };
  const input = new AudioInput({
    now: () => now,
    onLevel() {},
    onReady() {},
    onStatus() {},
    onResult: (segment) => segments.push(segment),
    onSamples: (_, position) => positions.push(position),
  });
  try {
    await input.start('english', { transcribe: false });
    now = 51;
    input.node.port.onmessage({
      data: Float32Array.from({ length: 16000 }, (_, i) => harmonic(i / 16000)),
    });
    const old = input.chunks[0];
    assert.equal(positions.at(-1).audioOrigin, 50);
    input.cancel();
    now = 100;
    await input.start('english', { transcribe: false });
    assert.equal(input.count, 0);
    assert.equal(input.samplesSeen, 0);
    assert.ok(old.every((value) => value === 0));
    now = 101;
    input.node.port.onmessage({ data: new Float32Array(16000) });
    assert.equal(positions.at(-1).audioOrigin, 100);
    assert.equal(positions.at(-1).startSample, 0);
    await input.finish();
    assert.equal(segments.length, 1);
    assert.equal(segments[0].start, 100);
    assert.equal(segments[0].end, 101);
    assert.equal(segments[0].silence, true);
  } finally {
    input.cancel();
    globalThis.AudioContext = previousContext;
    globalThis.AudioWorkletNode = previousNode;
    if (navigatorDescriptor) Object.defineProperty(globalThis, 'navigator', navigatorDescriptor);
    else delete globalThis.navigator;
  }
});
