import test from 'node:test';
import assert from 'node:assert/strict';
import { PaceTracker, PoseTracker, poseFeatures } from '../../rehearsal/tracking.mjs';
const feature = (x) => ({ x, y: 0.3, width: 0.4, lean: 0, quality: 0.9, upperOnly: false });

test('final segment archive deduplicates and does not invent timed words for fallback captions', () => {
  const tracker = new PaceTracker();
  assert.ok(tracker.add({ start: 12, end: 20, text: Array(20).fill('word').join(' ') }));
  assert.equal(tracker.add({ start: 12, end: 20, text: 'duplicate' }), false);
  const p = tracker.snapshot(22);
  assert.equal(p.rate, null);
  assert.equal(p.reason, 'unsupported');
  assert.equal(p.reliable, false);
  assert.equal(tracker.segments[0].units, 20);
});

test('archive rejects partials, invalid intervals and a result ID repeated at another time', () => {
  const tracker = new PaceTracker();
  assert.equal(tracker.add({ start: 0, end: 4, state: 'stable', text: 'hello' }), false);
  assert.equal(tracker.add({ start: NaN, end: 4, text: 'hello' }), false);
  assert.equal(tracker.add({ start: 4, end: 4, text: 'hello' }), false);
  assert.equal(
    tracker.add({ start: 0, end: 4, resultId: 'one', text: "U.S. don't re-enter 1,234.5" }),
    true,
  );
  assert.equal(tracker.segments[0].units, 5);
  assert.equal(tracker.add({ start: 5, end: 8, resultId: 'one', text: 'duplicate' }), false);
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
