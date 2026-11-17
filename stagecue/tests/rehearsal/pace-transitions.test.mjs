import test from 'node:test';
import assert from 'node:assert/strict';
import { PaceTracker } from '../../rehearsal/tracking.mjs';
import { CuePolicy } from '../../rehearsal/cues.mjs';

const settings = { pace: true, minRate: 110, maxRate: 160, unit: 'WPM', cooldown: 20 };
const ids = (policy) => policy.active.map((cue) => cue.id);
const word = (start, text = 'word') => ({ start, text, end: null });

function stream() {
  const tracker = new PaceTracker();
  const policy = new CuePolicy();
  let revision = 0;
  let previous = 0;
  return {
    tracker,
    policy,
    deliver(words, now, stableWordCount = words.length) {
      tracker.progress({ audioOrigin: 0, capturedEnd: now, processedEnd: now });
      tracker.activity({ start: previous, end: now, voiceActive: true });
      tracker.update(
        {
          resultId: 'one',
          revision: ++revision,
          state: 'stable',
          start: 0,
          end: now,
          audioEnd: now,
          words,
          stableWordCount,
        },
        now,
      );
      previous = now;
      const pace = tracker.snapshot(now);
      policy.update({ now, pace, settings, voiceActive: true });
      return pace;
    },
  };
}

const beforeTransition = [8, 8.25, 8.5, 8.75, 9, 9.25, 9.5, 9.9, 10].map((start) => word(start));

test('a normal newly confirmed interval cancels pending fast advice even while older local averages remain fast', () => {
  const run = stream();
  run.deliver(beforeTransition, 10.2);
  assert.equal(run.policy.episodes.has('fast'), true);
  const recovering = [...beforeTransition, word(10.8), word(10.9)];
  const pace = run.deliver(recovering, 11.1);
  assert.ok(
    pace.fast.rate > 165 && pace.fast.tailRate > 165,
    'the earlier fast phrase must still influence both old decision inputs',
  );
  assert.deepEqual(ids(run.policy), []);
  assert.equal(run.policy.episodes.has('fast'), false);
  const decision = run.policy.decisions.find((row) => row.id === 'fast');
  assert.equal(decision.evidenceState, 'not-continued');
  assert.equal(decision.confirmation.units, 2);
  assert.ok(Math.abs(decision.confirmation.duration - 0.9) < 1e-7);

  const accelerating = [...recovering];
  for (let index = 0; index < 7; index++) {
    const start = 11.15 + index / 4;
    accelerating.push(word(start));
    run.deliver(accelerating, start + 0.2);
  }
  assert.deepEqual(ids(run.policy), ['fast'], 'a later independent acceleration remains eligible');
});

test('all written units sharing the new right anchor are excluded from fast confirmation', () => {
  const run = stream();
  run.deliver(beforeTransition, 10.2);
  const pace = run.deliver(
    [...beforeTransition, word(10.8), word(10.9, 'state-of-the-art'), word(10.9, 'also')],
    11.1,
  );
  assert.equal(pace.fast.onsets.at(-1).units, 5);
  assert.ok(pace.fast.rate > 165 && pace.fast.tailRate > 165);
  assert.deepEqual(ids(run.policy), []);
  assert.equal(run.policy.decisions.find((row) => row.id === 'fast').confirmation.units, 2);
});

test('written units inside the newly confirmed interval still contribute to fast confirmation', () => {
  const run = stream();
  run.deliver(beforeTransition, 10.2);
  run.deliver([...beforeTransition, word(10.8, 'well-known'), word(10.9)], 11.1);
  assert.deepEqual(ids(run.policy), ['fast']);
  const confirmation = run.policy.active[0].confirmation;
  assert.equal(confirmation.units, 3);
  assert.ok(Math.abs(confirmation.rate - 200) < 1e-7);
});

test('moving the same stable words forward cannot supply the new confirmation interval', () => {
  const run = stream();
  run.deliver(beforeTransition, 10.2);
  run.deliver(
    beforeTransition.map((item) => ({ ...item, start: item.start + 0.9 })),
    11.1,
  );
  assert.deepEqual(ids(run.policy), []);
  assert.equal(run.policy.decisions.find((row) => row.id === 'fast').status, 'waiting');
});

const slowMetric = (now, recentRate = 90, tailRate = recentRate, overrides = {}) => ({
  reliable: true,
  canCue: true,
  canStart: true,
  rate: 90,
  duration: 8,
  windowStart: now - 8,
  end: now,
  age: 0,
  fast: {
    reliable: true,
    canCue: true,
    canStart: true,
    rate: recentRate,
    tailRate,
    duration: 3,
    windowStart: now - 3,
    end: now,
    age: 0,
    updateAge: 0,
    evidenceState: 'fresh',
    wordCount: Math.floor(now * 2),
    onsets: Array.from({ length: 7 }, (_, index) => ({
      start: (overrides.end ?? now) - 4 + (index * 2) / 3,
      units: 1,
    })),
    ...overrides,
  },
});
const judge = (policy, now, pace, voiceActive = true) =>
  policy.update({ now, pace, settings, voiceActive });

test('recent normal rhythm vetoes both pending and visible slow advice from an older mean', () => {
  for (const shown of [false, true]) {
    for (const [recentRate, tailRate] of [
      [120, 90],
      [90, 120],
      [140, 140],
    ]) {
      const policy = new CuePolicy();
      judge(policy, 10, slowMetric(10));
      if (shown) {
        judge(policy, 12, slowMetric(12));
        assert.deepEqual(ids(policy), ['slow']);
      }
      const now = shown ? 12.25 : 10.75;
      judge(policy, now, slowMetric(now, recentRate, tailRate));
      assert.deepEqual(ids(policy), []);
      assert.equal(policy.episodes.has('slow'), false);
      assert.equal(
        policy.decisions.find((row) => row.id === 'slow').evidenceState,
        'direction-conflict',
      );
    }
  }
});

test('recent acceleration removes displayed slow advice before fast confirmation is ready', () => {
  const run = stream();
  const slowWords = Array.from({ length: 21 }, (_, index) => word((index * 2) / 3));
  for (let now = 0.25; now <= 14; now += 0.25) {
    const available = slowWords.filter((item) => item.start <= now);
    run.deliver(available, now, available.filter((item) => item.start + 0.5 <= now).length);
  }
  assert.deepEqual(ids(run.policy), ['slow']);
  let veto = null;
  for (let now = 14.25; now <= 18; now += 0.25) {
    const accelerated = Array.from({ length: 17 }, (_, index) => word(14 + index / 4));
    const available = [...slowWords, ...accelerated].filter((item) => item.start <= now);
    const pace = run.deliver(
      available,
      now,
      available.filter((item) => item.start + 0.5 <= now).length,
    );
    if (
      pace.rate < 105 &&
      pace.fast.reliable &&
      (pace.fast.rate >= 115 || pace.fast.tailRate >= 115)
    ) {
      assert.ok(!ids(run.policy).includes('slow'));
      veto ??= { now, active: ids(run.policy) };
    }
  }
  assert.ok(veto, 'the fixture must contain disagreement between recent and eight-second rhythm');
  assert.deepEqual(veto.active, [], 'slow disappears before a new fast episode has settled');
  assert.deepEqual(ids(run.policy), ['fast']);
});

test('slow first display confirms new stable audio without waiting twice for delayed words', () => {
  const policy = new CuePolicy();
  judge(policy, 10, slowMetric(10, 90, 90, { end: 9, wordCount: 20 }));
  judge(policy, 12, slowMetric(12, 90, 90, { end: 10.5, wordCount: 23 }));
  assert.deepEqual(
    ids(policy),
    [],
    'the provisional/current end cannot confirm pending slow advice',
  );
  judge(policy, 12.25, slowMetric(12.25, 90, 90, { end: 11, wordCount: 24 }));
  assert.deepEqual(ids(policy), ['slow']);
  assert.equal(policy.active[0].confirmation.start, 9);
  assert.equal(policy.active[0].confirmation.end, 11);
  assert.equal(policy.active[0].confirmation.rate, 90);
  assert.deepEqual(
    policy.decisions.find((row) => row.id === 'slow').confirmation,
    policy.active[0].confirmation,
  );
  const fastDecision = policy.decisions.find((row) => row.id === 'fast');
  assert.equal(fastDecision.evidenceState, 'recovered');
  assert.equal(
    fastDecision.confirmation,
    null,
    'slow evidence does not belong to the fast decision',
  );
  judge(policy, 12.5, { ...slowMetric(12.5), canStart: false }, false);
  assert.deepEqual(ids(policy), ['slow'], 'the existing brief-breath hold is preserved');
});

test('newly covered audio must still be slow even if the eight-second mean remains low', () => {
  const run = stream();
  const initial = Array.from({ length: 16 }, (_, index) => word((index * 2) / 3));
  run.deliver(initial, 10.2);
  assert.equal(run.policy.episodes.has('slow'), true);
  const pace = run.deliver(
    [...initial, ...[10.6, 11.2, 11.6, 12.2].map((start) => word(start))],
    12.4,
  );
  assert.ok(pace.rate < 105, 'the older eight-second mean remains slow');
  assert.ok(
    pace.fast.rate < 115 && pace.fast.tailRate < 115,
    'no directional veto masks this case',
  );
  assert.deepEqual(ids(run.policy), []);
  const decision = run.policy.decisions.find((row) => row.id === 'slow');
  assert.equal(decision.status, 'waiting');
  assert.ok(decision.confirmation.rate > 105);
  assert.ok(decision.confirmation.duration >= 2);
});

test('same-count timestamp changes cannot first display slow advice', () => {
  const policy = new CuePolicy();
  judge(policy, 10, slowMetric(10, 90, 90, { wordCount: 20 }));
  for (const now of [12, 12.5, 13]) {
    judge(policy, now, slowMetric(now, 90, 90, { wordCount: 20 }));
    assert.deepEqual(ids(policy), []);
  }
});

test('steady 60 and 90 WPM still receive slow advice, including sparse local evidence', () => {
  for (const wpm of [60, 90]) {
    const run = stream();
    const spoken = Array.from({ length: 45 }, (_, index) => word((index * 60) / wpm));
    const visible = [];
    let sparse = false;
    for (let now = 0.25; now <= 24; now += 0.25) {
      const available = spoken.filter((item) => item.start <= now);
      const pace = run.deliver(
        available,
        now,
        available.filter((item) => item.start + 0.75 <= now).length,
      );
      if (ids(run.policy).includes('slow')) {
        visible.push(now);
        sparse ||= !pace.fast.reliable;
      }
      assert.ok(!ids(run.policy).includes('fast'));
    }
    assert.ok(visible.length, `${wpm} WPM must still be eligible for slow advice`);
    assert.ok(visible[0] <= 12, `${wpm} WPM first slow advice was excessively delayed`);
    if (wpm === 60) assert.equal(sparse, true, 'slow advice cannot require six local onsets');
  }
});

test('missing or stale stable-word evidence cannot finish a pending slow confirmation', () => {
  for (const recent of [
    undefined,
    { reliable: false, evidenceState: 'expired', end: 9, wordCount: 20 },
  ]) {
    const policy = new CuePolicy();
    judge(policy, 10, slowMetric(10, 90, 90, { end: 9, wordCount: 20 }));
    for (const now of [12, 13]) {
      judge(policy, now, { ...slowMetric(now), fast: recent });
      assert.deepEqual(ids(policy), []);
    }
  }
});
