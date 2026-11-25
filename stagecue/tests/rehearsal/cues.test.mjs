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
// These policy fixtures vary the supplied summary rates to test hysteresis;
// tracker integration tests separately verify their calculation from real words.
const onsetsAt = (end, rate = 200) =>
  Array.from({ length: rate < 115 ? 7 : 17 }, (_, index) => ({
    start: end - 4 + index * (rate < 115 ? 2 / 3 : 1 / 4),
    units: 1,
  }));
const metric = (rate) => ({
  reliable: true,
  canCue: true,
  canStart: true,
  rate,
  duration: 8,
  windowStart: 0,
  end: 8,
  age: 0.2,
  fast: {
    reliable: true,
    canCue: true,
    canStart: true,
    wordCount: 16,
    evidenceState: 'fresh',
    updateAge: 0.2,
    rate,
    tailRate: rate,
    duration: 4,
    windowStart: 4,
    end: 8,
    onsets: onsetsAt(8, rate),
    age: 0.2,
  },
});
const fast = metric(200);
const slow = metric(90);
const normal = metric(140);
const face = {
  status: 'active',
  expression: { status: 'low-variation', remind: true, lowVariationMs: 9000 },
};
const head = {
  id: 'head',
  type: 'head',
  priority: 2,
  title: '头部回到自然位置',
  evidence: '已持续 2 秒',
};
const ids = (cues) => cues.map((cue) => cue.id).sort();
const update = (policy, now, overrides = {}) => {
  const value = overrides.pace === undefined ? fast : overrides.pace;
  // These policy fixtures model a stream that supplies fresh evidence on each
  // call. Dedicated tests below keep the evidence fixed to check timer-only UI
  // refreshes and cancelled candidates.
  const pace = value?.fast
    ? {
        ...value,
        fast: {
          ...value.fast,
          end: now,
          onsets: onsetsAt(now, value.fast.rate),
          windowStart: now - value.fast.duration,
          wordCount: 16 + Math.floor(now * 4),
        },
      }
    : value;
  return policy.update({ voiceActive: true, settings, ...overrides, pace, now });
};

test('a local fast cue needs a short confirmation with new evidence and stays without repeated history', () => {
  const policy = new CuePolicy();
  assert.deepEqual(update(policy, 0), []);
  assert.deepEqual(update(policy, 0.74), []);
  assert.deepEqual(policy.active, []);
  const events = update(policy, 0.75);
  assert.deepEqual(ids(events), ['fast']);
  assert.equal(events[0].time, 0.75);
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
  assert.deepEqual(update(policy, 2), []);
  assert.deepEqual(policy.active, []);
  assert.deepEqual(ids(update(policy, 2.25)), ['fast']);
  update(policy, 4, { pace: slow });
  assert.deepEqual(policy.active, [], 'fast must disappear while a new slow candidate settles');
  assert.deepEqual(ids(update(policy, 6, { pace: slow })), ['slow']);
  assert.deepEqual(ids(policy.active), ['slow']);
});

test('a pending slow cue waits for speech, then displayed advice survives a short pause', () => {
  const policy = new CuePolicy();
  update(policy, 0, { pace: slow });
  update(policy, 1, { pace: slow });
  assert.deepEqual(update(policy, 2, { pace: slow, voiceActive: false }), []);
  assert.deepEqual(policy.active, []);
  assert.equal(policy.decisions[0]?.status, 'waiting');
  assert.deepEqual(ids(update(policy, 2.1, { pace: slow })), ['slow']);
  update(policy, 5.1, { pace: slow, voiceActive: false });
  assert.deepEqual(ids(policy.active), ['slow']);
  update(policy, 5.11, { pace: slow, voiceActive: false });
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
    { ...fast, reliable: false, fast: { ...fast.fast, reliable: false } },
    metric(NaN),
    metric(Infinity),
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
      { id: 'flat', type: 'voice', priority: 2, title: '声音变化', evidence: '连续声学已确认' },
      { id: 'fluency', type: 'voice', priority: 1, title: '短暂停顿', evidence: '重复候选' },
    ],
  };
  assert.deepEqual(ids(update(policy, 269, overrides)), ['flat', 'head', 'smile']);
  assert.deepEqual(ids(update(policy, 271, overrides)), ['fast', 'sway', 'time']);
  assert.deepEqual(ids(policy.active), ['fast', 'flat', 'head', 'smile', 'sway', 'time']);
  assert.equal(new Set(policy.active.map((cue) => cue.type)).size, policy.active.length);
});

test('face advice is independent of body tracking and is removed on recovery or face loss', () => {
  const policy = new CuePolicy();
  assert.deepEqual(ids(update(policy, 0, { pace: null, pose: null, face })), ['smile']);
  assert.deepEqual(ids(policy.active), ['smile']);
  update(policy, 1, {
    pace: null,
    face: { ...face, expression: { status: 'varied', remind: false } },
  });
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

test('pace uses separate entry and recovery thresholds to avoid boundary flicker', () => {
  const policy = new CuePolicy();
  for (const now of [0, 2, 4]) update(policy, now, { pace: metric(164) });
  assert.deepEqual(policy.active, [], 'near-target variation does not enter a cue');
  update(policy, 5, { pace: metric(168) });
  update(policy, 7, { pace: metric(168) });
  assert.deepEqual(ids(policy.active), ['fast']);
  for (const [now, rate] of [
    [8, 162],
    [9, 159],
    [10, 164],
  ]) {
    update(policy, now, { pace: metric(rate) });
    assert.deepEqual(ids(policy.active), ['fast']);
  }
  update(policy, 11, { pace: metric(155) });
  assert.deepEqual(policy.active, []);
  update(policy, 12, { pace: metric(100) });
  update(policy, 14, { pace: metric(100) });
  assert.deepEqual(ids(policy.active), ['slow']);
  update(policy, 15, { pace: metric(112) });
  assert.deepEqual(ids(policy.active), ['slow']);
  update(policy, 16, { pace: metric(115) });
  assert.deepEqual(policy.active, []);
});

test('a valid numeric rate cannot bypass the pause-recovery evidence gate', () => {
  const policy = new CuePolicy();
  update(policy, 0, { pace: slow });
  update(policy, 2, { pace: slow });
  assert.deepEqual(ids(policy.active), ['slow']);
  update(policy, 3, { pace: { ...slow, canCue: false, reason: 'resuming' } });
  update(policy, 8, { pace: { ...slow, canCue: false, reason: 'resuming' } });
  assert.deepEqual(policy.active, []);
  update(policy, 9, { pace: { ...slow, canCue: true } });
  assert.deepEqual(policy.active, []);
  update(policy, 11, { pace: { ...slow, canCue: true } });
  assert.deepEqual(ids(policy.active), ['slow']);
});

test('local fast evidence can warn while the eight-second metric is still collecting or resuming', () => {
  for (const reason of ['collecting', 'resuming']) {
    const policy = new CuePolicy();
    const pace = { ...fast, reliable: false, canCue: false, reason, rate: null };
    update(policy, 10, { pace });
    update(policy, 10.75, { pace });
    assert.deepEqual(ids(policy.active), ['fast']);
    assert.match(policy.active[0].evidence, /200/);
    assert.ok(!policy.active[0].evidence.includes('null'));
  }
});

test('timer refreshes cannot turn one frozen fast observation into a reminder', () => {
  const policy = new CuePolicy();
  const pace = metric(220);
  pace.fast.end = 10;
  pace.fast.onsets = onsetsAt(10);
  pace.fast.windowStart = 6;
  const args = { settings, voiceActive: true, pace };
  policy.update({ ...args, now: 10.2 });
  for (const now of [10.5, 10.95, 11.2]) {
    policy.update({ ...args, now });
    assert.deepEqual(policy.active, []);
    assert.equal(policy.decisions[0]?.status, 'waiting');
  }
  policy.update({
    ...args,
    now: 11.3,
    pace: { ...pace, fast: { ...pace.fast, end: 10.5, onsets: onsetsAt(10.5), wordCount: 17 } },
  });
  assert.deepEqual(
    policy.active,
    [],
    'a late update covering only half a second is not sustained evidence',
  );
  policy.update({
    ...args,
    now: 11.4,
    pace: { ...pace, fast: { ...pace.fast, end: 10.75, onsets: onsetsAt(10.75), wordCount: 18 } },
  });
  assert.deepEqual(ids(policy.active), ['fast']);
});

test('a recovered recent tail cancels a pending fast cue even while the four-second mean is high', () => {
  const policy = new CuePolicy();
  update(policy, 10);
  const recovered = { ...fast, fast: { ...fast.fast, tailRate: 140 } };
  for (const now of [10.75, 11, 12]) {
    update(policy, now, { pace: recovered });
    assert.deepEqual(policy.active, [], 'the completed fast passage must not produce a late cue');
  }
  update(policy, 13);
  update(policy, 13.75);
  assert.deepEqual(
    ids(policy.active),
    ['fast'],
    'a later independent acceleration is still eligible',
  );
  update(policy, 14, { pace: recovered });
  assert.deepEqual(policy.active, [], 'recovery also withdraws an already visible cue');
});

test('an unshown fast candidate cannot first appear during a breath', () => {
  const policy = new CuePolicy();
  update(policy, 10);
  update(policy, 10.75, { voiceActive: false });
  assert.deepEqual(policy.active, []);
});

test('invalid or expired local evidence cannot fall back to a high eight-second mean', () => {
  for (const recent of [
    undefined,
    { ...fast.fast, reliable: false, reason: 'unstable' },
    { ...fast.fast, canCue: false, reason: 'gap' },
    { ...fast.fast, tailRate: NaN },
  ]) {
    const policy = new CuePolicy();
    const pace = { ...fast, fast: recent };
    update(policy, 10, { pace });
    update(policy, 12, { pace });
    assert.deepEqual(policy.active, []);
  }
});

test('an unshown fast candidate must keep meeting the entry threshold', () => {
  const policy = new CuePolicy();
  update(policy, 10, { pace: metric(170) });
  update(policy, 10.75, { pace: metric(160) });
  assert.deepEqual(policy.active, [], 'exit hysteresis applies only after a cue has been shown');
  update(policy, 11, { pace: metric(170) });
  update(policy, 11.5, { pace: metric(170) });
  assert.deepEqual(policy.active, []);
  update(policy, 11.75, { pace: metric(170) });
  assert.deepEqual(ids(policy.active), ['fast']);
});

test('the held voice-active UI flag cannot first show a fast cue after raw audio becomes silent', () => {
  const policy = new CuePolicy();
  update(policy, 10);
  const silence = { ...fast, fast: { ...fast.fast, canStart: false } };
  update(policy, 10.75, { pace: silence, voiceActive: true });
  assert.deepEqual(
    policy.active,
    [],
    'the 0.4-second voice-active hold is not new speech evidence',
  );
  update(policy, 11);
  assert.deepEqual(ids(policy.active), ['fast']);
  update(policy, 11.1, { pace: silence, voiceActive: true });
  assert.deepEqual(
    ids(policy.active),
    ['fast'],
    'a brief breath still preserves already displayed advice',
  );
});

test('raw silence also vetoes first display of a slow cue while its candidate is retained', () => {
  const policy = new CuePolicy();
  update(policy, 10, { pace: slow });
  update(policy, 12, { pace: { ...slow, canStart: false }, voiceActive: true });
  assert.deepEqual(policy.active, []);
  assert.equal(policy.decisions[0]?.status, 'waiting');
  update(policy, 12.2, { pace: slow, voiceActive: true });
  assert.deepEqual(ids(policy.active), ['slow']);
  update(policy, 12.3, { pace: { ...slow, canStart: false }, voiceActive: false });
  assert.deepEqual(
    ids(policy.active),
    ['slow'],
    'already displayed advice keeps the existing brief-pause behavior',
  );
});

test('three-second repeat recording changes history only, with no periodic records during a continuing cue', () => {
  const policies = [new CuePolicy(), new CuePolicy()],
    histories = [[], []];
  const tick = (now, present = true, enabled = true) => {
    const views = policies.map((policy, i) => {
      const events = update(policy, now, {
        settings: { ...settings, pace: false, cooldown: i === 0 ? 3 : 20 },
        enabled,
        extraCandidates: present ? [head] : [],
      });
      histories[i].push(...events.map((event) => event.time));
      return { active: policy.active, decisions: policy.decisions };
    });
    assert.deepEqual(views[0], views[1], 'record interval must not change display decisions');
  };
  tick(0);
  tick(1);
  tick(2, false);
  tick(2.999);
  assert.deepEqual(
    histories,
    [[0], [0]],
    'less than three seconds suppresses only the repeated record',
  );
  tick(2.9995, false);
  tick(3);
  tick(6);
  assert.deepEqual(
    histories,
    [[0, 3], [0]],
    'three seconds admits a new episode, not a periodic record',
  );
  tick(7, true, false);
  tick(7.5);
  for (const policy of policies) policy.snooze(8);
  tick(8);
  tick(37.99);
  tick(38);
  tick(39, false);
  tick(40);
  assert.deepEqual(histories, [
    [0, 3, 40],
    [0, 40],
  ]);
});
