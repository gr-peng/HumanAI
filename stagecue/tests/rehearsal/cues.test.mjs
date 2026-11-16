import test from 'node:test';
import assert from 'node:assert/strict';
import { CuePolicy } from '../../rehearsal/cues.mjs';

const settings = {
  pace: true,
  posture: true,
  head: true,
  smile: true,
  voice: true,
  timer: false,
  duration: 5,
  minRate: 110,
  maxRate: 160,
  cooldown: 20,
  unit: '词/分',
};
const fast = { reliable: true, rate: 200, duration: 12 };
const slow = { ...fast, rate: 90 };
const normal = { ...fast, rate: 140 };
const face = { status: 'active', remind: true, smile: 0.1 };
const head = {
  id: 'head',
  type: 'head',
  priority: 2,
  title: '头部回到自然位置',
  evidence: '已持续 2 秒',
};
const ids = (cues) => cues.map((cue) => cue.id).sort();
const update = (policy, now, overrides = {}) =>
  policy.update({ pace: fast, voiceActive: true, settings, ...overrides, now });

test('a visual pace cue appears after two seconds while speech continues and stays without repeated history', () => {
  const policy = new CuePolicy();
  assert.deepEqual(update(policy, 0), []);
  assert.deepEqual(update(policy, 1.99), []);
  assert.deepEqual(policy.active, []);
  const events = update(policy, 2);
  assert.deepEqual(ids(events), ['fast']);
  assert.equal(events[0].time, 2);
  assert.equal(events[0].feedback, null);
  assert.deepEqual(ids(policy.active), ['fast']);
  for (const now of [3, 10, 25, 60]) {
    assert.deepEqual(update(policy, now), [], 'a continuous issue is one history event');
    assert.deepEqual(ids(policy.active), ['fast']);
  }
  update(policy, 61, { pace: normal });
  assert.deepEqual(policy.active, [], 'recovery removes the visual cue immediately');
});

test('brief excursions do not accumulate, and switching pace direction removes the old advice', () => {
  const policy = new CuePolicy();
  update(policy, 0);
  update(policy, 1, { pace: normal });
  update(policy, 1.5);
  assert.deepEqual(update(policy, 3), []);
  assert.deepEqual(policy.active, []);
  assert.deepEqual(ids(update(policy, 3.5)), ['fast']);
  update(policy, 4, { pace: slow });
  assert.deepEqual(policy.active, [], 'fast must disappear while a new slow candidate settles');
  assert.deepEqual(ids(update(policy, 6, { pace: slow })), ['slow']);
  assert.deepEqual(ids(policy.active), ['slow']);
});

test('an established slow candidate survives a short pause but expires after three seconds without speech', () => {
  const policy = new CuePolicy();
  update(policy, 0, { pace: slow });
  update(policy, 1, { pace: slow });
  assert.deepEqual(ids(update(policy, 2, { pace: slow, voiceActive: false })), ['slow']);
  update(policy, 4, { pace: slow, voiceActive: false });
  assert.deepEqual(ids(policy.active), ['slow']);
  update(policy, 4.01, { pace: slow, voiceActive: false });
  assert.deepEqual(policy.active, []);
  update(policy, 8, { pace: slow, voiceActive: false });
  assert.deepEqual(policy.active, [], 'silence cannot establish another slow candidate');
});

test('silence never establishes pace advice, including a changed direction during a pause', () => {
  for (const pace of [fast, slow]) {
    const policy = new CuePolicy();
    for (const now of [0, 2, 10]) {
      assert.deepEqual(update(policy, now, { pace, voiceActive: false }), []);
      assert.deepEqual(policy.active, []);
    }
  }
  const policy = new CuePolicy();
  update(policy, 0);
  update(policy, 2);
  update(policy, 3, { pace: slow, voiceActive: false });
  assert.deepEqual(policy.active, []);
  assert.deepEqual(update(policy, 5, { pace: slow, voiceActive: false }), []);
  update(policy, 6, { pace: slow });
  assert.deepEqual(ids(update(policy, 8, { pace: slow })), ['slow']);
});

test('unreliable, missing and nonfinite pace values immediately withdraw advice and cannot start it', () => {
  for (const pace of [
    null,
    { ...fast, reliable: false },
    { ...fast, rate: NaN },
    { ...fast, rate: Infinity },
  ]) {
    const policy = new CuePolicy();
    update(policy, 0);
    update(policy, 2);
    assert.deepEqual(update(policy, 3, { pace }), []);
    assert.deepEqual(policy.active, []);
    assert.deepEqual(update(policy, 6, { pace }), []);
    assert.deepEqual(policy.active, []);
  }
});

test('different cue types coexist, with one candidate per type and no extra delay for head or smile', () => {
  const policy = new CuePolicy();
  const overrides = {
    pose: { valid: true, calibrated: true, sway: true, lean: 18, range: 0.6, span: 7 },
    face,
    settings: { ...settings, timer: true },
    extraCandidates: [
      head,
      { id: 'flat', type: 'voice', priority: 2, title: '重音变化', evidence: '两段平坦' },
      { id: 'fluency', type: 'voice', priority: 1, title: '短暂停顿', evidence: '重复候选' },
    ],
  };
  assert.deepEqual(ids(update(policy, 269, overrides)), ['head', 'smile']);
  assert.deepEqual(ids(update(policy, 271, overrides)), ['fast', 'flat', 'sway', 'time']);
  assert.deepEqual(ids(policy.active), ['fast', 'flat', 'head', 'smile', 'sway', 'time']);
  assert.equal(new Set(policy.active.map((cue) => cue.type)).size, policy.active.length);
});

test('face advice is independent of body tracking and is removed on recovery or face loss', () => {
  const policy = new CuePolicy();
  assert.deepEqual(ids(update(policy, 0, { pace: null, pose: null, face })), ['smile']);
  assert.deepEqual(ids(policy.active), ['smile']);
  update(policy, 1, { pace: null, face: { ...face, remind: false, smile: 0.5 } });
  assert.deepEqual(policy.active, []);
  update(policy, 2, { pace: null, face });
  assert.deepEqual(ids(policy.active), ['smile']);
  update(policy, 3, { pace: null, face: { status: 'missing', remind: false } });
  assert.deepEqual(policy.active, []);
  update(policy, 4, { pace: null, face: null });
  assert.deepEqual(policy.active, []);
});

test('pause and snooze hide all advice without duplicating history for a continuing issue', () => {
  const policy = new CuePolicy();
  const overrides = { face, extraCandidates: [head] };
  update(policy, 0, overrides);
  update(policy, 2, overrides);
  assert.equal(policy.active.length, 3);
  assert.deepEqual(update(policy, 3, { ...overrides, enabled: false }), []);
  assert.deepEqual(policy.active, []);
  assert.deepEqual(update(policy, 30, overrides), []);
  assert.deepEqual(ids(policy.active), ['fast', 'head', 'smile']);
  policy.snooze(31);
  assert.deepEqual(update(policy, 32, overrides), []);
  assert.deepEqual(policy.active, []);
  assert.deepEqual(update(policy, 61, overrides), []);
  assert.deepEqual(ids(policy.active), ['fast', 'head', 'smile']);
});

test('a muted issue first enters history when it is actually shown, and disabled goals clear all types', () => {
  const policy = new CuePolicy();
  const overrides = {
    face,
    pose: { valid: true, calibrated: true, sway: false, lean: 18 },
    extraCandidates: [head],
  };
  update(policy, 0, { ...overrides, enabled: false });
  assert.deepEqual(update(policy, 3, { ...overrides, enabled: false }), []);
  assert.deepEqual(policy.active, []);
  assert.deepEqual(ids(update(policy, 4, overrides)), ['fast', 'head', 'lean', 'smile']);
  update(policy, 5, {
    ...overrides,
    settings: { ...settings, pace: false, posture: false, head: false, smile: false },
  });
  assert.deepEqual(policy.active, []);
});

test('per-id cooldown suppresses repeated history without hiding a new valid episode or another cue type', () => {
  const policy = new CuePolicy();
  update(policy, 0);
  assert.deepEqual(ids(update(policy, 2)), ['fast']);
  update(policy, 3, { pace: normal });
  update(policy, 4);
  assert.deepEqual(update(policy, 6), []);
  assert.deepEqual(ids(policy.active), ['fast']);
  assert.deepEqual(ids(update(policy, 7, { face })), ['smile']);
  assert.deepEqual(update(policy, 30), [], 'do not log an already displayed episode later');
  update(policy, 31, { pace: normal });
  update(policy, 32);
  assert.deepEqual(ids(update(policy, 34)), ['fast']);
});

test('the time cue is shown for eight seconds once, while other current advice remains visible', () => {
  const policy = new CuePolicy();
  const overrides = { settings: { ...settings, timer: true }, face };
  update(policy, 268, overrides);
  assert.deepEqual(ids(update(policy, 270, overrides)), ['fast', 'time']);
  update(policy, 277.99, overrides);
  assert.ok(ids(policy.active).includes('time'));
  assert.deepEqual(update(policy, 278, overrides), []);
  assert.deepEqual(ids(policy.active), ['fast', 'smile']);
  assert.deepEqual(update(policy, 310, overrides), []);
  assert.deepEqual(ids(policy.active), ['fast', 'smile']);
});
