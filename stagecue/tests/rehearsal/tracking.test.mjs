import test from 'node:test';
import assert from 'node:assert/strict';
import { PaceTracker, PoseTracker, poseFeatures } from '../../rehearsal/tracking.mjs';
import { CuePolicy } from '../../rehearsal/cues.mjs';

const defaults = {
  pace: true,
  posture: true,
  timer: true,
  duration: 5,
  minRate: 110,
  maxRate: 160,
  cooldown: 20,
  unit: '词/分',
};
const speech = { rate: 200, reliable: true, duration: 30 };
const feature = (x) => ({ x, y: 0.3, width: 0.4, lean: 0, quality: 0.9, upperOnly: false });

test('rate starts at microphone start; duplicate overlapping recognition cannot inflate counts', () => {
  const tracker = new PaceTracker();
  assert.ok(tracker.add({ start: 12, end: 20, text: Array(20).fill('word').join(' ') }));
  assert.equal(tracker.add({ start: 12, end: 20, text: 'duplicate' }), false);
  const p = tracker.snapshot(22);
  assert.equal(p.rate, 150);
  assert.equal(p.coverage, 1);
  assert.equal(p.reliable, true);
  assert.equal(p.totalUnits, 20);
});

test('sliding window and late results cannot produce a live pace alert', () => {
  const t = new PaceTracker();
  for (let i = 0; i < 5; i++)
    t.add({ start: i * 8, end: (i + 1) * 8, text: Array(20).fill('word').join(' ') });
  assert.equal(t.snapshot(40).duration, 30);
  assert.equal(t.snapshot(40).rate, 150);
  assert.equal(t.snapshot(60).reliable, false);
});

test('dropped chunks reduce coverage rather than being treated as silence', () => {
  const t = new PaceTracker();
  t.add({ start: 0, end: 8, text: 'one two three four five six seven eight' });
  t.add({ start: 8, end: 16, text: '', valid: false });
  t.add({ start: 16, end: 24, text: 'one two three four five six seven eight' });
  assert.equal(t.snapshot(24).coverage, 2 / 3);
  assert.equal(t.snapshot(24).reliable, false);
});

test('no voice and insufficient data do not qualify for pace reminders', () => {
  const t = new PaceTracker();
  t.add({ start: 0, end: 8, text: '' });
  assert.equal(t.snapshot(8).reliable, false);
});

test('pose requires visible shoulders; missing hips supports only upper-body tracking', () => {
  const points = Array.from({ length: 33 }, () => ({ x: 0.5, y: 0.5, visibility: 0 }));
  points[11] = { x: 0.3, y: 0.3, visibility: 0.9 };
  points[12] = { x: 0.7, y: 0.3, visibility: 0.9 };
  assert.equal(poseFeatures(points).upperOnly, true);
  points[11].visibility = 0.2;
  assert.equal(poseFeatures(points), null);
});

test('stable pose calibrates, a single deliberate step is not repeated sway', () => {
  const t = new PoseTracker();
  let r;
  for (let i = 0; i <= 32; i++) r = t.update(feature(0.5), i / 10);
  assert.equal(r.calibrated, true);
  for (let i = 33; i <= 110; i++) r = t.update(feature(i < 60 ? 0.5 : 0.8), i / 10);
  assert.equal(r.sway, false);
});

test('repeated movement triggers sway; missing-body gap clears stale trajectory', () => {
  const t = new PoseTracker();
  for (let i = 0; i <= 32; i++) t.update(feature(0.5), i / 10);
  let r;
  for (let i = 33; i <= 130; i++) r = t.update(feature(0.5 + 0.16 * Math.sin(i / 5)), i / 10);
  assert.equal(r.sway, true);
  t.update(null, 15);
  r = t.update(feature(0.5), 15.1);
  assert.equal(r.sway, false);
  assert.equal(r.span, 0);
});

test('calibration cannot silently span a long tracking gap', () => {
  const t = new PoseTracker();
  for (let i = 0; i < 15; i++) t.update(feature(0.5), i / 10);
  t.update(null, 8);
  assert.equal(t.update(feature(0.5), 9).calibrated, false);
});

test('cue waits for persistence and pause, then observes global cooldown', () => {
  const p = new CuePolicy(),
    input = { pace: speech, pose: null, settings: defaults, voiceActive: true };
  assert.equal(p.choose({ ...input, now: 0 }), null);
  assert.equal(p.choose({ ...input, now: 3 }), null);
  assert.equal(p.choose({ ...input, now: 4, voiceActive: false }).id, 'fast');
  assert.equal(p.choose({ ...input, now: 9, voiceActive: false }), null);
});

test('snooze, mute, disabled goals and expired candidate suppress cues', () => {
  const p = new CuePolicy(),
    input = { pace: speech, settings: defaults, voiceActive: false };
  p.choose({ ...input, now: 0 });
  p.snooze(1, 30);
  assert.equal(p.choose({ ...input, now: 10 }), null);
  assert.equal(p.choose({ ...input, now: 40, enabled: false }), null);
  assert.equal(p.choose({ ...input, now: 41, pace: { ...speech, reliable: false } }), null);
  assert.equal(p.choose({ ...input, now: 42 }), null);
  assert.equal(p.choose({ ...input, now: 45, settings: { ...defaults, pace: false } }), null);
});

test('time reminder occurs once and has priority', () => {
  const p = new CuePolicy();
  assert.equal(p.choose({ now: 271, settings: defaults }).id, 'time');
  assert.equal(p.choose({ now: 310, settings: defaults }), null);
});
