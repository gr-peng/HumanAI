import test from 'node:test';
import assert from 'node:assert/strict';
import { PaceTracker } from '../../rehearsal/tracking.mjs';
import { CuePolicy } from '../../rehearsal/cues.mjs';

const settings = { pace: true, minRate: 110, maxRate: 160, unit: 'WPM', cooldown: 20 };
const periods = [0.2, 0.5, 1, 1.5];
const phases = [0, 0.1, 0.2];

// Exact spoken word onsets, uninterrupted ACKs, and independent 25 ms audio /
// 250 ms UI clocks. Only recognition delivery is batched. `lag` is the delay
// from a word's onset to eligibility for stable confirmation, not an ASR score.
// The harness never supplies a pace, candidate, or policy state directly.
function replay({
  duration = 60,
  spans = [{ start: 0, end: duration, wpm: 240 }],
  period = 1,
  phase = 0,
  lag = 1,
  noise = false,
  revise = (event) => event,
} = {}) {
  const tracker = new PaceTracker();
  const policy = new CuePolicy();
  const spoken = spans.flatMap(({ start, end, wpm }) =>
    Array.from({ length: Math.ceil(((end - start) * wpm) / 60 - 1e-8) }, (_, index) => ({
      text: 'word',
      start: start + (index * 60) / wpm,
      end: null,
    })),
  );
  const rows = [];
  let nextBatch = period + phase;
  let revision = 0;
  let lastVoice = -Infinity;
  for (let step = 1; step <= duration * 40; step++) {
    const now = step / 40;
    const rawVoice = noise || spans.some((span) => now > span.start && now <= span.end);
    if (rawVoice) lastVoice = now;
    tracker.progress({ audioOrigin: 0, capturedEnd: now, processedEnd: now });
    tracker.activity({ start: now - 0.025, end: now, voiceActive: rawVoice });
    if (now + 1e-8 >= nextBatch) {
      const words = spoken.filter((word) => word.start <= now + 1e-8);
      const stableWordCount = words.filter((word) => word.start + lag <= now + 1e-8).length;
      const event = revise(
        {
          resultId: 'one',
          revision: ++revision,
          state: stableWordCount ? 'stable' : 'partial',
          start: 0,
          end: now,
          audioEnd: now,
          words,
          stableWordCount,
        },
        now,
      );
      if (event) tracker.update(event, now);
      nextBatch += period;
    }
    if (step % 10) continue;
    const pace = tracker.snapshot(now);
    policy.update({ now, pace, voiceActive: now - lastVoice < 0.4, settings });
    const fast = policy.active.find((cue) => cue.id === 'fast');
    rows.push({
      time: now,
      rawVoice,
      ids: policy.active.map((cue) => cue.id),
      shownAt: fast?.time ?? null,
      fast: { ...pace.fast },
      decisions: policy.decisions.map((decision) => ({ ...decision })),
    });
  }
  return rows;
}

const fastRows = (rows) => rows.filter((row) => row.ids.includes('fast'));

test('sixty seconds of 240 WPM warns promptly and stays visible across healthy batch cadences and phases', () => {
  for (const period of periods) {
    for (const phase of phases) {
      for (const lag of [0.5, 0.75, 1, 1.25]) {
        const label = `period=${period}s phase=${phase}s stable-lag=${lag}s`;
        const rows = replay({ period, phase, lag });
        const visible = fastRows(rows);
        assert.ok(visible.length, `${label}: sustained fast speech was never shown`);
        assert.ok(visible[0].time <= 8, `${label}: first warning arrived at ${visible[0].time}s`);
        assert.ok(
          rows
            .filter((row) => row.time >= visible[0].time)
            .every((row) => row.ids.includes('fast')),
          `${label}: ordinary batching made an established warning flicker`,
        );
        assert.equal(
          new Set(visible.map((row) => row.shownAt)).size,
          1,
          `${label}: batching restarted the episode`,
        );
        assert.ok(
          visible.every((row) => row.fast.rate === 240),
          `${label}: correct words must retain the correct pace`,
        );
      }
    }
  }
});

test('a batch wait preserves the candidate but cannot itself produce first display', () => {
  const rows = replay({ period: 1, lag: 1 });
  const beforeFirst = rows.filter((row) => row.time < fastRows(rows)[0].time);
  const waiting = beforeFirst.find((row) => row.fast.evidenceState === 'waiting-new-words');
  assert.ok(
    waiting,
    'the fixture must cross the audio-age boundary before the next result arrives',
  );
  assert.equal(waiting.fast.rate, 240);
  assert.equal(waiting.fast.canStart, false);
  assert.equal(waiting.decisions.find((decision) => decision.id === 'fast')?.status, 'waiting');
  assert.deepEqual(waiting.ids, []);
  assert.equal(fastRows(rows)[0].fast.evidenceState, 'fresh');
});

test('normal-fast-normal speech warns inside the fast passage and clears after normal evidence arrives', () => {
  for (const period of periods) {
    for (const phase of phases) {
      const rows = replay({
        duration: 36,
        period,
        phase,
        lag: 1.25,
        spans: [
          { start: 0, end: 12, wpm: 120 },
          { start: 12, end: 24, wpm: 240 },
          { start: 24, end: 36, wpm: 120 },
        ],
      });
      const visible = fastRows(rows);
      assert.ok(
        visible.length,
        `period=${period} phase=${phase}: missed the complete fast passage`,
      );
      assert.ok(visible[0].time >= 12 && visible[0].time < 20);
      assert.ok(
        visible.at(-1).time < 29,
        'new normal speech must not be hidden by a retained fast episode',
      );
      assert.ok(
        rows.every((row) => !row.ids.includes('slow')),
        'normal 120 WPM must not be mistaken for slow speech',
      );
      const recovered = rows.find((row) => row.time >= 29);
      assert.equal(
        recovered.decisions.find((decision) => decision.id === 'fast')?.evidenceState,
        'recovered',
      );
    }
  }
});

test('noise and continued ACKs without words never establish pace advice', () => {
  for (const period of periods) {
    const rows = replay({ period, spans: [], noise: true });
    assert.ok(rows.every((row) => row.ids.length === 0));
    assert.ok(rows.every((row) => row.fast.canCue === false));
  }
});

test('a stopped stable stream expires despite continued speech-like RMS and uninterrupted ACKs', () => {
  for (const period of periods) {
    const rows = replay({ period, revise: (event, now) => (now <= 10 ? event : null) });
    assert.ok(
      fastRows(rows).some((row) => row.time < 10),
      'the fixture must establish a warning first',
    );
    const expired = rows.filter((row) => row.time >= 12);
    assert.ok(
      expired.every((row) => row.ids.length === 0),
      'RMS and ACKs cannot prolong old word evidence',
    );
    assert.ok(expired.every((row) => row.fast.evidenceState === 'expired'));
    assert.ok(
      expired.every(
        (row) => row.decisions.find((decision) => decision.id === 'fast')?.status === 'unavailable',
      ),
    );
  }
});

test('same-count timestamp revisions cannot refresh a candidate or keep an established warning alive', () => {
  for (const freezeAt of [3, 10]) {
    let frozen = null;
    let frozenAt = null;
    const rows = replay({
      period: 0.5,
      revise: (event, now) => {
        if (now <= freezeAt) {
          frozen = structuredClone(event);
          frozenAt = now;
          return event;
        }
        return {
          ...frozen,
          revision: event.revision,
          end: now,
          audioEnd: now,
          words: frozen.words.map((word) => ({ ...word, start: word.start + now - frozenAt })),
        };
      },
    });
    if (freezeAt === 3)
      assert.deepEqual(
        fastRows(rows),
        [],
        'the same stable positions cannot confirm first display',
      );
    else assert.ok(fastRows(rows).some((row) => row.time < freezeAt));
    const late = rows.filter((row) => row.time >= freezeAt + 2);
    assert.ok(late.every((row) => row.ids.length === 0));
    assert.ok(late.every((row) => row.fast.evidenceState === 'expired'));
  }
});

test('retracting and restoring the same stable prefix cannot reset arrival freshness', () => {
  const rows = replay({
    duration: 18,
    period: 0.25,
    revise: (event, now) => {
      if (now <= 3 || now >= 6) return event;
      const count = now <= 3.25 ? 5 : 9;
      return { ...event, stableWordCount: count };
    },
  });
  assert.ok(rows.filter((row) => row.time < 6).every((row) => row.ids.length === 0));
  assert.equal(rows.find((row) => row.time === 5)?.fast.evidenceState, 'expired');
  const visible = fastRows(rows);
  assert.ok(visible.length, 'genuinely new stable words must allow recovery');
  assert.ok(visible[0].time >= 6 && visible[0].time <= 9);
});

test('short breaths retain displayed advice, but no first display occurs while the raw audio is silent', () => {
  const rows = replay({
    duration: 25,
    period: 1,
    spans: [
      { start: 0, end: 10, wpm: 240 },
      { start: 10.4, end: 25, wpm: 240 },
    ],
  });
  assert.ok(rows.find((row) => row.time === 10.25)?.ids.includes('fast'));
  const firstDisplays = rows.filter(
    (row, index) => row.shownAt !== null && row.shownAt !== rows[index - 1]?.shownAt,
  );
  assert.ok(firstDisplays.every((row) => row.rawVoice));

  const short = replay({
    duration: 10,
    period: 0.5,
    spans: [
      { start: 0, end: 3, wpm: 240 },
      { start: 3.6, end: 10, wpm: 240 },
    ],
  });
  assert.ok(short.filter((row) => !row.rawVoice).every((row) => row.ids.length === 0));
});

test('a long pause clears old advice and the next result can warn without the slow-rate eight-second lock', () => {
  for (const period of periods) {
    const rows = replay({
      duration: 27,
      period,
      phase: 0.1,
      spans: [
        { start: 0, end: 10, wpm: 240 },
        { start: 14, end: 27, wpm: 240 },
      ],
      revise: (event, now) => {
        if (now < 14) return event;
        const words = event.words.filter((word) => word.start >= 14);
        const stableWordCount = words.filter((word) => word.start + 1 <= now + 1e-8).length;
        return {
          ...event,
          resultId: 'resumed',
          start: 14,
          words,
          stableWordCount,
          state: stableWordCount ? 'stable' : 'partial',
        };
      },
    });
    assert.ok(
      rows
        .filter((row) => row.time >= 13.25 && row.time <= 14)
        .every((row) => row.ids.length === 0),
    );
    const resumed = fastRows(rows).find((row) => row.time > 14);
    assert.ok(
      resumed && resumed.time < 22,
      'new fast speech must not wait for a full eight-second window',
    );
    assert.ok(
      resumed.fast.windowStart >= 14,
      'previous speech and the long pause are not new fast evidence',
    );
    assert.ok(rows.every((row) => !row.ids.includes('slow')));
  }
});
