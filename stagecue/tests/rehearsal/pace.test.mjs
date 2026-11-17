import test from 'node:test';
import assert from 'node:assert/strict';
import { PaceTracker, countPaceWords } from '../../rehearsal/tracking.mjs';
import { CuePolicy } from '../../rehearsal/cues.mjs';
import { CaptionRevisions } from '../../rehearsal/local-speech.mjs';

const words = (count, start = 0, spacing = 0.5) =>
  Array.from({ length: count }, (_, index) => ({
    text: 'word',
    start: start + index * spacing,
    end: null,
  }));
const event = (items, overrides = {}) => ({
  resultId: 'one',
  revision: 1,
  state: 'stable',
  start: 0,
  end: 8,
  audioEnd: 8,
  words: items,
  stableWordCount: items.length,
  ...overrides,
});
const progress = (tracker, end, processedEnd = end, audioOrigin = 0) =>
  tracker.progress({ audioOrigin, capturedEnd: end, processedEnd });

test('English count keeps apostrophes, abbreviations, numbers, fillers and genuine repeats', () => {
  for (const [text, count] of [
    ["don't student’s", 2],
    ['well-known state-of-the-art', 6],
    ['AIAA U.S. U.S.A. A I', 5],
    ['1,234.5 2026 3.14', 3],
    ['3D StageCue2', 2],
    ['um uh I I', 4],
    ['(Hello), world!', 2],
    ['', 0],
  ])
    assert.equal(countPaceWords(text), count, text);
});

test('rate starts at the microphone origin, including pauses, independently of the camera clock', () => {
  const tracker = new PaceTracker();
  progress(tracker, 20, 20, 12);
  tracker.activity({ start: 12, end: 20, voiceActive: true });
  tracker.update(event(words(20, 12, 0.4), { start: 12, end: 20, audioEnd: 20 }));
  const current = tracker.snapshot(20);
  assert.equal(current.rate, 150);
  assert.ok(Math.abs(current.duration - 7.6) < 1e-9);
  assert.ok(Math.abs(current.age - 0.4) < 1e-9);
  assert.equal(current.windowStart, 12);
  assert.equal(current.coverage, 1);
  assert.equal(current.reliable, true);
  assert.equal(current.canCue, true);
  assert.equal(tracker.summary().rate, 150);
});

test('revisions replace and retract the stable prefix; duplicate, older and post-final events do not add words', () => {
  const tracker = new PaceTracker();
  progress(tracker, 8);
  const all = words(16);
  assert.equal(tracker.update(event(all, { stableWordCount: 10 })), true);
  assert.equal(tracker.snapshot(8).units, 10);
  tracker.update(event(all, { revision: 2, stableWordCount: 4 }));
  assert.equal(tracker.snapshot(8).units, 4);
  assert.equal(tracker.update(event(all)), false);
  assert.equal(tracker.update(event(all, { revision: 2 })), false);
  tracker.update(event(all, { revision: 3, state: 'final', stableWordCount: 0 }));
  tracker.add({ start: 0, end: 8, state: 'final', resultId: 'one', text: 'word '.repeat(16) });
  assert.equal(tracker.snapshot(8).units, 16);
  assert.equal(tracker.update(event(words(20), { revision: 4 })), false);
  assert.equal(tracker.snapshot(8).totalUnits, 16);
});

test('timestamp corrections move words between windows without changing their identity', () => {
  const tracker = new PaceTracker();
  progress(tracker, 16);
  const items = [0, 7.99, 8, 15.99, 16].map((start) => ({ text: 'word', start }));
  tracker.update(event(items, { end: 16, audioEnd: 16 }));
  assert.equal(tracker.snapshot(16).units, 2); // [8,16), not character interpolation
  items[1].start = 8.01;
  items[2].start = 8.02;
  tracker.update(event(items, { revision: 2, end: 16, audioEnd: 16 }));
  assert.equal(tracker.snapshot(16).units, 3);
  assert.equal(tracker.snapshot(16).trendDuration, 16);
  assert.equal(tracker.snapshot(16).trendWindowStart, 0);
});

test('the short window follows a fast-to-slow switch while the longer trend retains context', () => {
  const tracker = new PaceTracker();
  progress(tracker, 16);
  tracker.update(
    event([...words(24, 0, 1 / 3), ...words(12, 8, 2 / 3)], {
      state: 'final',
      end: 16,
      audioEnd: 16,
    }),
  );
  const current = tracker.snapshot(16);
  assert.equal(current.rate, 90);
  assert.equal(current.trendRate, 135);
  assert.equal(current.trendReliable, true);
  assert.equal(current.trendCoverage, 1);
  assert.equal(tracker.snapshot(16, 30).rate, 135);
});

test('unconfirmed silence ages the last measured interval; resuming speech does not immediately cue slow', () => {
  const tracker = new PaceTracker();
  progress(tracker, 8);
  tracker.update(event(words(16), { state: 'final' }));
  tracker.activity({ start: 0, end: 8, voiceActive: true });
  progress(tracker, 12);
  assert.equal(tracker.snapshot(12).rate, 120);
  assert.equal(tracker.snapshot(12).end, 8);
  assert.equal(tracker.snapshot(12).age, 4);
  assert.equal(tracker.snapshot(12).reliable, true);
  assert.equal(tracker.snapshot(12).reason, 'silent');
  assert.equal(tracker.snapshot(12).canCue, false);
  tracker.activity({ start: 12, end: 12.5, voiceActive: true });
  progress(tracker, 12.5);
  tracker.update(event(words(6, 12), { resultId: 'two', start: 12, end: 15, audioEnd: 15 }));
  assert.equal(tracker.snapshot(12.5).reason, 'resuming');
  assert.equal(tracker.snapshot(12.5).canCue, false);
  tracker.activity({ start: 12.5, end: 15, voiceActive: true });
  progress(tracker, 15);
  assert.equal(tracker.snapshot(15).canCue, false);
  assert.equal(tracker.summary().duration, 15);
  assert.equal(tracker.summary().rate, 88); // 22 words / all 15 audio seconds
  tracker.activity({ start: 15, end: 20, voiceActive: true });
  progress(tracker, 20);
  tracker.update(
    event(words(16, 12), {
      resultId: 'two',
      revision: 2,
      state: 'final',
      start: 12,
      end: 20,
      audioEnd: 20,
    }),
  );
  assert.equal(tracker.snapshot(20).canCue, true);
});

test('tracker and cue policy retain an established direction for short breaths, then withdraw it', () => {
  const tracker = new PaceTracker();
  const policy = new CuePolicy();
  const settings = { pace: true, minRate: 110, maxRate: 160, unit: '词/分', cooldown: 20 };
  const update = (time, voiceActive) =>
    policy.update({
      now: time,
      voiceActive,
      pace: tracker.snapshot(time),
      settings,
    });
  progress(tracker, 8);
  tracker.activity({ start: 0, end: 8, voiceActive: true });
  tracker.update(event(words(8, 0, 1)));
  update(8, true);
  progress(tracker, 10);
  tracker.activity({ start: 8, end: 10, voiceActive: true });
  tracker.update(event(words(10, 0, 1), { revision: 2, end: 10, audioEnd: 10 }));
  update(10, true);
  assert.equal(policy.active[0]?.id, 'slow');
  for (const time of [10.6, 12.9]) {
    progress(tracker, time);
    assert.equal(tracker.snapshot(time).reason, 'silent');
    assert.equal(tracker.snapshot(time).canCue, true);
    update(time, false);
    assert.equal(policy.active[0]?.id, 'slow');
  }
  const silentPolicy = new CuePolicy();
  silentPolicy.update({ now: 12.9, voiceActive: false, pace: tracker.snapshot(12.9), settings });
  assert.deepEqual(silentPolicy.active, [], 'silence never establishes a new direction');
  progress(tracker, 13.01);
  update(13.01, false);
  assert.equal(tracker.snapshot(13.01).canCue, false);
  assert.deepEqual(policy.active, []);

  // The resumed speech is a normal 120 WPM. Five seconds into the new turn,
  // the remaining long pause lowers the eight-second estimate to 75 WPM.
  for (const [end, count, revision] of [
    [17, 6, 1],
    [19, 10, 2],
    [22, 16, 3],
  ]) {
    tracker.activity({ start: end === 17 ? 14 : end === 19 ? 17 : 19, end, voiceActive: true });
    progress(tracker, end);
    tracker.update(
      event(words(count, 14), {
        resultId: 'two',
        revision,
        state: end === 22 ? 'final' : 'stable',
        start: 14,
        end,
        audioEnd: end,
      }),
    );
    update(end, true);
    assert.deepEqual(policy.active, []);
    assert.equal(tracker.snapshot(end).canCue, end === 22);
  }
  assert.equal(tracker.snapshot(22).rate, 120);
});

test('insufficient, unstable, missing word times and processing backlog remain distinguishable', () => {
  const tracker = new PaceTracker();
  progress(tracker, 4);
  tracker.update(event(words(8), { end: 4, audioEnd: 4 }));
  assert.equal(tracker.snapshot(4).reason, 'collecting');
  progress(tracker, 8);
  tracker.update(event(words(16), { revision: 2, stableWordCount: 0 }));
  assert.equal(tracker.snapshot(8).reason, 'unstable');
  const timed = words(16);
  timed[5].start = null;
  tracker.update(event(timed, { revision: 3 }));
  assert.equal(tracker.snapshot(8).reason, 'missing-timestamps');
  tracker.update(event(words(16), { revision: 4 }));
  progress(tracker, 10, 8);
  assert.equal(tracker.snapshot(10).reason, 'backlog');
  assert.equal(tracker.snapshot(10).lag, 2);
  assert.equal(tracker.snapshot(10).canCue, false);
});

test('word times outside the audio or moving backwards cannot report a reliable rate', () => {
  for (const bad of [NaN, -1, 9, 0.1]) {
    const tracker = new PaceTracker();
    progress(tracker, 8);
    const timed = words(16);
    timed[5].start = bad;
    tracker.update(event(timed));
    assert.equal(tracker.snapshot(8).reason, 'missing-timestamps');
    assert.equal(tracker.snapshot(8).reliable, false);
  }
});

test('missing timing quality expires with its result range rather than poisoning the whole rehearsal', () => {
  const tracker = new PaceTracker();
  tracker.update(event([{ text: 'unknown', start: null }], { state: 'final' }));
  tracker.update(event(words(17, 8.1), { resultId: 'two', start: 8.1, end: 16.1, audioEnd: 16.1 }));
  progress(tracker, 16.1);
  assert.equal(tracker.snapshot(16.1).reliable, true);
  assert.equal(tracker.snapshot(16.1).trendReason, 'missing-timestamps');
  assert.equal(tracker.summary().reliable, false);
});

test('ACK progress cannot keep old stable words live while RMS still detects speech', () => {
  const tracker = new PaceTracker();
  const policy = new CuePolicy();
  const settings = { pace: true, minRate: 110, maxRate: 160, unit: '词/分', cooldown: 20 };
  progress(tracker, 8);
  tracker.activity({ start: 0, end: 8, voiceActive: true });
  tracker.update(event(words(16)));
  assert.equal(tracker.snapshot(8).reliable, true);
  for (const end of [10, 10.1, 12.1]) {
    tracker.activity({ start: end - 0.1, end, voiceActive: true });
    progress(tracker, end); // The recognizer keeps acknowledging audio, with no new words.
    const current = tracker.snapshot(end);
    policy.update({ now: end, voiceActive: true, pace: current, settings });
    assert.deepEqual(policy.active, []);
    if (end > 10) {
      assert.equal(current.reason, 'unstable');
      assert.equal(current.trendReason, 'unstable');
      assert.equal(current.reliable, false);
      assert.equal(current.canCue, false);
    }
  }
  assert.equal(
    tracker.snapshot(12.1).units,
    15,
    'the last supported interval remains unchanged but cannot drive slow advice',
  );
  assert.equal(
    tracker.summary().reliable,
    true,
    'full-session average is not a live freshness test',
  );
  tracker.activity({ start: 12.1, end: 12.2, voiceActive: false });
  progress(tracker, 12.2);
  assert.equal(
    tracker.snapshot(12.2).reliable,
    true,
    'explicit silence does not fail the freshness gate',
  );
});

test('a null word only affects windows intersecting its possible neighbour-bounded interval', () => {
  const tracker = new PaceTracker();
  const long = [{ text: 'unknown', start: null }, ...words(78, 1)];
  tracker.update(event(long, { end: 40, audioEnd: 40 }));
  tracker.activity({ start: 0, end: 40, voiceActive: true });
  progress(tracker, 40);
  const current = tracker.snapshot(40);
  assert.equal(current.reliable, true);
  assert.equal(current.units, 16);
  assert.equal(current.totalUnits, 78, 'the null word has no invented time or count');
  assert.equal(tracker.summary().reason, 'missing-timestamps');

  // An interior unknown at [12,13] is old enough for the 8-second window,
  // but remains relevant to the current 30-second trend.
  const interior = words(80);
  interior[25].start = null;
  tracker.update(event(interior, { revision: 2, end: 40, audioEnd: 40 }));
  assert.equal(tracker.snapshot(40).reliable, true);
  assert.equal(tracker.snapshot(40).trendReason, 'missing-timestamps');
  assert.equal(tracker.summary().reason, 'missing-timestamps');
});

test('unknown-time intervals touching a window boundary remain conservative', () => {
  const tracker = new PaceTracker();
  const items = words(32);
  items[15].start = null; // possible [7,8], touching the current window start
  tracker.update(event(items, { end: 16, audioEnd: 16 }));
  progress(tracker, 16);
  assert.equal(tracker.snapshot(16).reason, 'missing-timestamps');
  progress(tracker, 16.01);
  assert.equal(
    tracker.snapshot(16.01).reliable,
    false,
    'ACK alone cannot move the measured window',
  );
  tracker.update(
    event([...items, { text: 'new', start: 16.01 }], {
      revision: 2,
      end: 16.01,
      audioEnd: 16.01,
    }),
  );
  assert.equal(tracker.snapshot(16.01).reliable, true);
});

test('a gap retracts unfinished words, preserves final words and cannot be repaired by a late revision', () => {
  const tracker = new PaceTracker();
  tracker.update(event(words(8), { state: 'final', end: 4, audioEnd: 4 }));
  tracker.update(event(words(8, 4), { resultId: 'two', start: 4 }));
  progress(tracker, 8);
  tracker.invalidate({ start: 4, end: 8 });
  tracker.invalidate({ start: 6, end: 9 });
  assert.equal(tracker.snapshot(8).units, 8);
  assert.equal(tracker.snapshot(8).coverage, 1, 'the gap follows the frozen confirmed interval');
  assert.equal(tracker.snapshot(8).reason, 'gap');
  assert.equal(
    tracker.update(event(words(8, 4), { resultId: 'two', revision: 2, state: 'final', start: 4 })),
    false,
  );
  assert.equal(tracker.summary().reliable, false);
});

test('summary includes trailing unprocessed audio and cannot label a partial average complete', () => {
  const tracker = new PaceTracker();
  tracker.update(event(words(16), { state: 'final' }));
  progress(tracker, 9, 8);
  const summary = tracker.summary();
  assert.equal(summary.duration, 9);
  assert.equal(summary.coverage, 8 / 9);
  assert.equal(summary.reliable, false);
  assert.equal(summary.reason, 'backlog');
  assert.equal(summary.basis, 'elapsed-audio-including-pauses');
});

test('progress remains monotone, cannot outrun capture, and a new tracker has no old contributions', () => {
  const tracker = new PaceTracker();
  progress(tracker, 8, 20);
  assert.equal(tracker.processedEnd, 8);
  assert.equal(
    tracker.snapshot(8).reliable,
    false,
    'audio progress alone supplies no word evidence',
  );
  progress(tracker, 4, 3);
  assert.equal(tracker.processedEnd, 8);
  assert.equal(progress(tracker, 10, 10, 1), false);
  tracker.update(event(words(16)));
  const next = new PaceTracker();
  assert.equal(next.snapshot(0).totalUnits, 0);
  assert.equal(next.summary().reason, 'unsupported');
});

test('stable confirmation delay preserves constant pace and is reported separately from processing lag', () => {
  const tracker = new PaceTracker();
  progress(tracker, 10);
  tracker.activity({ start: 0, end: 10, voiceActive: true });
  const items = words(20);
  tracker.update(event(items, { stableWordCount: 16, end: 10, audioEnd: 10 }));
  const current = tracker.snapshot(10);
  assert.equal(current.rate, 120, '16 confirmed words occupy [0,8), not all 10 processed seconds');
  assert.equal(current.units, 16);
  assert.equal(current.duration, 8);
  assert.equal(current.end, 8);
  assert.equal(current.age, 2);
  assert.equal(current.lag, 0);
  assert.equal(current.trendEnd, current.end);
  assert.equal(current.trendAge, current.age);
  assert.equal(current.trendRate, 120);

  tracker.update(event(items, { revision: 2, stableWordCount: 10, end: 10, audioEnd: 10 }));
  const retracted = tracker.snapshot(10);
  assert.equal(retracted.end, 5, 'a revision can retract both words and the supported boundary');
  assert.equal(retracted.units, 10);
  assert.equal(retracted.rate, 120);
  assert.equal(retracted.age, 5);
  assert.equal(retracted.reliable, false);
  assert.equal(retracted.fast.canCue, false);

  tracker.update(event(items, { revision: 3, state: 'final', end: 10, audioEnd: 10 }));
  assert.equal(tracker.snapshot(10).end, 10);
  assert.equal(tracker.snapshot(10).rate, 120);
  assert.equal(tracker.summary().units, 20);
});

test('a stable onset anchors the right boundary without inventing a word end', () => {
  const tracker = new PaceTracker();
  progress(tracker, 10);
  tracker.update(event(words(17), { end: 10, audioEnd: 10 }));
  const current = tracker.snapshot(10);
  assert.equal(current.end, 8);
  assert.equal(current.units, 16, 'the right anchor word has started but its duration is unknown');
  assert.equal(current.rate, 120);
  assert.equal(current.age, 2);
});

test('local pace requires independent onsets and excludes all units at the right anchor', () => {
  const tracker = new PaceTracker();
  tracker.activity({ start: 0, end: 2.7, voiceActive: true });
  progress(tracker, 2.7);
  tracker.update(event(words(20, 2, 0), { end: 2.7, audioEnd: 2.7 }));
  assert.equal(
    tracker.snapshot(2.7).fast.reliable,
    false,
    'many words at one timestamp are not a rate',
  );

  const timed = words(6);
  timed[5].text = 'state-of-the-art';
  tracker.update(event(timed, { revision: 2, end: 2.7, audioEnd: 2.7 }));
  let recent = tracker.snapshot(2.7).fast;
  assert.equal(recent.reliable, true);
  assert.equal(recent.units, 5);
  assert.equal(recent.rate, 120);
  assert.equal(recent.tailRate, 120, 'all four units at the final onset are excluded');
  timed[2].text = 'well-known';
  tracker.update(event(timed, { revision: 3, end: 2.7, audioEnd: 2.7 }));
  recent = tracker.snapshot(2.7).fast;
  assert.equal(recent.units, 6);
  assert.equal(recent.rate, 144, 'multi-unit words inside the interval still count');
});

test('fast evidence after a long pause uses only the new speech and does not wait eight seconds', () => {
  const tracker = new PaceTracker();
  tracker.activity({ start: 0, end: 8, voiceActive: true });
  tracker.update(event(words(24, 0, 1 / 3), { state: 'final' }));
  tracker.activity({ start: 8, end: 12, voiceActive: false });
  progress(tracker, 12);
  assert.equal(tracker.snapshot(12).fast.canCue, false);

  tracker.activity({ start: 12, end: 14.5, voiceActive: true });
  tracker.update(
    event(words(10, 12, 0.25), {
      resultId: 'two',
      start: 12,
      end: 14.5,
      audioEnd: 14.5,
    }),
  );
  progress(tracker, 14.5);
  const pace = tracker.snapshot(14.5);
  assert.equal(pace.canCue, false, 'the eight-second slow-rate recovery gate remains');
  assert.equal(pace.fast.canCue, true);
  assert.equal(pace.fast.rate, 240);
  assert.ok(pace.fast.windowStart >= 12);
  assert.ok(pace.fast.duration >= 2 && pace.fast.duration <= 4);
  assert.equal(pace.fast.end, 14.25);
});

test('old or missing local word evidence cannot turn noise or ACK progress into a fast cue', () => {
  const tracker = new PaceTracker();
  tracker.activity({ start: 0, end: 8, voiceActive: true });
  tracker.update(event(words(32, 0, 0.25)));
  progress(tracker, 8);
  assert.equal(tracker.snapshot(8).fast.canCue, true);
  tracker.activity({ start: 8, end: 9.3, voiceActive: true });
  progress(tracker, 9.3);
  assert.equal(tracker.snapshot(9.3).fast.canCue, true);
  assert.equal(tracker.snapshot(9.3).fast.canStart, false);
  assert.equal(tracker.snapshot(9.3).fast.evidenceState, 'waiting-new-words');
  tracker.activity({ start: 9.3, end: 9.6, voiceActive: true });
  progress(tracker, 9.6);
  assert.equal(tracker.snapshot(9.6).fast.canCue, false);
  assert.equal(tracker.snapshot(9.6).fast.reason, 'expired');

  const noise = new PaceTracker();
  noise.activity({ start: 0, end: 12, voiceActive: true });
  progress(noise, 12);
  assert.equal(noise.snapshot(12).fast.canCue, false);
  assert.equal(noise.snapshot(12).reliable, false);
});

test('a newer gap blocks both current and local advice even outside the last supported interval', () => {
  const tracker = new PaceTracker();
  tracker.activity({ start: 0, end: 8, voiceActive: true });
  tracker.update(event(words(32, 0, 0.25), { state: 'final' }));
  progress(tracker, 8.5);
  tracker.invalidate({ start: 8, end: 8.5 });
  const pace = tracker.snapshot(8.5);
  assert.equal(pace.end, 8);
  assert.equal(pace.coverage, 1);
  assert.equal(pace.reason, 'gap');
  assert.equal(pace.canCue, false);
  assert.equal(pace.fast.reason, 'gap');
  assert.equal(pace.fast.canCue, false);
});

function simulateAcceleration(fastSeconds, confirmationDelay) {
  const tracker = new PaceTracker();
  const policy = new CuePolicy();
  const settings = { pace: true, minRate: 110, maxRate: 160, unit: '词/分', cooldown: 20 };
  const spoken = [
    ...words(24),
    ...words(fastSeconds * 4, 12, 0.25),
    ...words(24, 12 + fastSeconds),
  ];
  const visible = [];
  let revision = 0;
  for (let now = 0.25; now <= 25; now += 0.25) {
    const available = spoken.filter((word) => word.start <= now);
    const stableWordCount = available.filter(
      (word) => word.start + confirmationDelay <= now,
    ).length;
    progress(tracker, now);
    tracker.activity({ start: now - 0.25, end: now, voiceActive: true });
    tracker.update(
      event(available, {
        revision: ++revision,
        stableWordCount,
        end: now,
        audioEnd: now,
      }),
    );
    policy.update({ now, pace: tracker.snapshot(now), voiceActive: true, settings });
    if (policy.active.some((cue) => cue.id === 'fast')) visible.push(now);
  }
  return visible;
}

test('four- and six-second accelerations are shown during the passage and withdrawn after fresh normal speech', () => {
  for (const seconds of [4, 6]) {
    for (const delay of [0.8, 1.2]) {
      const visible = simulateAcceleration(seconds, delay);
      assert.ok(
        visible.length > 0,
        `${seconds}-second acceleration with ${delay}s confirmation delay was missed`,
      );
      assert.ok(
        visible[0] >= 12 && visible[0] < 12 + seconds,
        `first display ${visible[0]} must be inside the fast passage`,
      );
      assert.ok(
        visible.at(-1) < 12 + seconds + 2.5,
        'new normal words must remove the older fast mean',
      );
    }
  }
});

test('short bursts cannot keep warning after normal stable intervals replace the recent tail', () => {
  for (const seconds of [2, 3]) {
    for (const delay of [0.8, 1.2]) {
      const visible = simulateAcceleration(seconds, delay);
      // A short burst can finish before ASR supplies its first reliable fast
      // evidence. This is not a promise of within-burst detection. Once three
      // normal 0.5-second intervals are stable, the old burst must be gone.
      assert.ok(visible.every((now) => now < 12 + seconds + 1.5 + delay + 0.25));
    }
  }
});

test('floating-point window arithmetic keeps constant 150 WPM and excludes the right anchor', () => {
  for (const origin of [0, 12]) {
    const tracker = new PaceTracker();
    let previous = origin;
    for (let count = 20; count <= 85; count++) {
      const items = words(count + 1, origin, 0.4);
      const now = origin + count * 0.4 + 0.2;
      progress(tracker, now, now, origin);
      tracker.activity({ start: previous, end: now, voiceActive: true });
      tracker.update(
        event(items, {
          revision: count,
          start: origin,
          end: now,
          audioEnd: now,
          stableWordCount: count,
        }),
      );
      previous = now;
      const pace = tracker.snapshot(now);
      assert.equal(pace.units, 20, `window ending at ${pace.end} must contain exactly 20 words`);
      assert.equal(pace.rate, 150);
      assert.equal(pace.fast.rate, 150);
      if (count >= 75) {
        assert.equal(pace.trendRate, 150);
        assert.equal(pace.trendDuration, 30);
      }
    }
  }
});

test('legal timestamp-only stable revisions cannot masquerade as newly confirmed words', () => {
  const tracker = new PaceTracker();
  const policy = new CuePolicy();
  const revisions = new CaptionRevisions();
  const settings = { pace: true, minRate: 110, maxRate: 160, unit: '词/分', cooldown: 20 };
  const deliver = (revision, offset, now, stableWordCount) => {
    const items = words(stableWordCount + 1, offset, 0.25);
    items.at(-1).text = `partial${revision}`;
    const result = event(items, {
      sessionId: 'test',
      revision,
      end: now,
      audioEnd: now,
      stableWordCount,
      text: items.map((word) => word.text).join(' '),
      stableText: items
        .slice(0, stableWordCount)
        .map((word) => word.text)
        .join(' '),
    });
    assert.equal(
      revisions.accept(result, 'test'),
      true,
      'the source protocol permits these revisions',
    );
    progress(tracker, now);
    tracker.activity({ start: revision === 1 ? 0 : now - 0.25, end: now, voiceActive: true });
    tracker.update(result);
    const pace = tracker.snapshot(now);
    policy.update({ now, pace, voiceActive: true, settings });
    return pace;
  };
  assert.equal(deliver(1, 5, 10, 17).fast.wordCount, 17);
  assert.deepEqual(policy.active, []);
  const corrected = deliver(2, 5.75, 10.75, 17);
  assert.equal(corrected.fast.end, 9.75);
  assert.equal(corrected.fast.wordCount, 17);
  assert.deepEqual(
    policy.active,
    [],
    'moving the same words by 0.75 seconds supplies no new stable words',
  );
  assert.equal(policy.decisions[0]?.status, 'waiting');
  assert.equal(deliver(3, 5.75, 11, 18).fast.wordCount, 18);
  assert.equal(policy.active[0]?.id, 'fast');
});

test('raw silence disables first-display permission independently of the short-breath hold', () => {
  const tracker = new PaceTracker();
  progress(tracker, 8);
  tracker.activity({ start: 0, end: 8, voiceActive: true });
  tracker.update(event(words(32, 0, 0.25)));
  assert.equal(tracker.snapshot(8).fast.canStart, true);
  tracker.activity({ start: 8, end: 8.2, voiceActive: false });
  progress(tracker, 8.2);
  const pace = tracker.snapshot(8.2);
  assert.equal(pace.canStart, false);
  assert.equal(pace.fast.canStart, false);
  assert.equal(pace.fast.canCue, true, 'already displayed advice may survive a short breath');
});

test('empty final results during silence cannot first display slow advice from an older speaking interval', () => {
  const tracker = new PaceTracker();
  const policy = new CuePolicy();
  const settings = { pace: true, minRate: 110, maxRate: 160, unit: '词/分', cooldown: 20 };
  progress(tracker, 8);
  tracker.activity({ start: 0, end: 8, voiceActive: true });
  tracker.update(event(words(14, 0, 8 / 14), { state: 'final' }));
  assert.equal(tracker.snapshot(8).rate, 105);
  policy.update({ now: 8, pace: tracker.snapshot(8), voiceActive: true, settings });
  assert.deepEqual(policy.active, []);
  assert.equal(
    policy.decisions.find((decision) => decision.id === 'fast')?.evidenceState,
    'recovered',
  );

  let previousEnd = 8;
  for (const now of [8.2, 10.3]) {
    progress(tracker, now);
    tracker.activity({ start: previousEnd, end: now, voiceActive: false });
    tracker.update(
      event([], {
        resultId: `quiet-${now}`,
        state: 'final',
        start: previousEnd,
        end: now,
        audioEnd: now,
      }),
    );
    const pace = tracker.snapshot(now);
    assert.ok(
      pace.rate < 105,
      'the confirmed quiet interval legitimately reduces the elapsed-time mean',
    );
    assert.equal(
      pace.canCue,
      true,
      'the short-breath preservation gate alone would still allow advice',
    );
    assert.equal(pace.canStart, false);
    policy.update({ now, pace, voiceActive: now === 8.2, settings });
    assert.deepEqual(
      policy.active,
      [],
      'neither the voice hold nor later finalization can start slow advice',
    );
    assert.equal(policy.decisions[0]?.status, 'waiting');
    previousEnd = now;
  }
});
