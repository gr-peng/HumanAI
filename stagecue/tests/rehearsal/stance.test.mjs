import assert from 'node:assert/strict';
import test from 'node:test';
import { StanceTracker, stanceFeatures } from '../../rehearsal/stance.mjs';
import { CuePolicy } from '../../rehearsal/cues.mjs';

function frame({ offset = 0, knee = 0, stagger = 0, crossed = false } = {}) {
  const points = [];
  const put = (i, x, y) => {
    points[i] = { x, y, visibility: 0.98 };
  };
  put(11, 0.4 + offset, 0.22);
  put(12, 0.6 + offset, 0.22);
  put(23, 0.44 + offset, 0.48);
  put(24, 0.56 + offset, 0.48);
  put(25, crossed ? 0.53 : 0.42, 0.68);
  put(26, crossed ? 0.47 : 0.56 + knee, 0.68);
  put(27, crossed ? 0.6 : 0.42, 0.91);
  put(28, crossed ? 0.41 : 0.62, 0.91 - stagger);
  return points;
}

test('stance cue requires sustained asymmetric geometry, not a momentary step or foot stagger alone', () => {
  const tracker = new StanceTracker();
  const split = stanceFeatures(frame({ offset: -0.035, knee: -0.045, stagger: 0.055 }));
  assert.equal(tracker.update(split, 0).cue, null);
  assert.equal(tracker.update(split, 0.4).cue, null);
  assert.equal(tracker.update(split, 0.66).cue, 'split');
  const neutral = stanceFeatures(frame({ stagger: 0.045 }));
  for (const time of [0.8, 0.95, 1.1, 1.3]) tracker.update(neutral, time);
  assert.equal(tracker.update(neutral, 1.45).cue, null);
});

test('visible crossing triggers after confirmation and missing ankles clear it', () => {
  const tracker = new StanceTracker();
  const points = frame({ crossed: true });
  for (const time of [0, 0.32, 0.64])
    assert.equal(tracker.update(stanceFeatures(points), time).cue, null);
  assert.equal(tracker.update(stanceFeatures(points), 0.72).cue, 'crossed');
  points[28].visibility = 0.3;
  assert.equal(tracker.update(stanceFeatures(points), 0.8).status, 'missing');
});

test('confirmed stance cues have no second dwell and respect pause', () => {
  const policy = new CuePolicy();
  const settings = { posture: true, cooldown: 20 };
  const extraCandidates = [{ id: 'stance-split', type: 'posture', priority: 3, confirmed: true }];
  policy.update({ now: 0.7, settings, extraCandidates, enabled: false });
  assert.equal(policy.active.length, 0);
  policy.update({ now: 0.8, settings, extraCandidates });
  assert.equal(policy.active[0].id, 'stance-split');
});
