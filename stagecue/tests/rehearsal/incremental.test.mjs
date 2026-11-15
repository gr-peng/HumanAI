import test from 'node:test';
import assert from 'node:assert/strict';
import { AudioInput } from '../../rehearsal/sensors.mjs';
import { ScriptGuide } from '../../rehearsal/coaching.mjs';
import { speechIssues } from '../../shared/text.mjs';

test('provisional script comparisons do not advance alignment, and repetition is marked immediately', () => {
  const guide = new ScriptGuide('Hello everyone today I want to share a simple idea with you.');
  const found = guide.preview('Hello everyone today I want to share a small idea');
  assert.equal(found[0].expected, 'simple');
  assert.equal(guide.cursor, 0);
  guide.compare('Hello everyone today I want to share a small idea');
  assert.ok(guide.cursor > 0);
  assert.equal(speechIssues('I I want to share')[0].type, 'repeat');
});

test('captures partial before eight seconds; final has priority and cancelled snapshots cannot return', async () => {
  let now = 0;
  const partial = [],
    final = [],
    requests = [];
  const input = new AudioInput({
    now: () => now,
    onLevel: () => {},
    onStatus: () => {},
    onReady: () => {},
    onPartial: (s) => partial.push(s),
    onResult: (s) => final.push(s),
  });
  Object.assign(input, {
    context: { sampleRate: 16000, state: 'closed' },
    active: true,
    segmentStart: 0,
    audioOrigin: 0,
    samplesSeen: 0,
    language: 'english',
  });
  input.request = () => new Promise((resolve) => requests.push(resolve));
  const send = (seconds) => {
    now += seconds;
    input.consume(new Float32Array(Math.round(seconds * 16000)).fill(0.1));
  };
  send(1.2);
  assert.equal(requests.length, 1);
  assert.equal(final.length, 0);
  send(1.2);
  const replaced = input.partialJob.audio;
  send(1.2);
  assert.ok(new Float32Array(replaced).every((x) => x === 0));
  requests.shift()({ text: 'I I want', inferenceMs: 12 });
  await new Promise((r) => setImmediate(r));
  assert.equal(partial[0].end, 1.2);
  assert.equal(final.length, 0);
  send(4.4);
  assert.equal(input.queue.length, 1);
  requests.shift()({ text: 'I want to speak', inferenceMs: 12 });
  await new Promise((r) => setImmediate(r));
  assert.equal(requests.length, 1);
  requests.shift()({ text: 'I want to speak clearly.', inferenceMs: 12 });
  await new Promise((r) => setImmediate(r));
  assert.equal(final.length, 1);
  assert.equal(final[0].end, 8);
  send(1.3);
  input.cancel();
  requests.shift()({ text: 'late', inferenceMs: 12 });
  await new Promise((r) => setImmediate(r));
  assert.equal(partial.at(-1), null);
  assert.equal(final.length, 1);
});

test('a pause finalizes a short utterance without waiting eight seconds', () => {
  let now = 0;
  const input = new AudioInput({
    now: () => now,
    onLevel: () => {},
    onStatus: () => {},
    onReady: () => {},
    onResult: () => {},
  });
  Object.assign(input, {
    context: { sampleRate: 16000, state: 'closed' },
    active: true,
    segmentStart: 0,
    audioOrigin: 0,
    samplesSeen: 0,
    language: 'english',
    processing: true,
  });
  now = 1.5;
  input.consume(new Float32Array(24000).fill(0.1));
  now = 2.2;
  input.consume(new Float32Array(11200));
  assert.equal(input.queue.length, 1);
  assert.equal(input.queue[0].end, 2.2);
  assert.equal(input.count, 0);
  input.cancel();
});
