import test from 'node:test';
import assert from 'node:assert/strict';
import { ExpressionCoach, EXPRESSION_CHANNELS } from '../../rehearsal/expression.mjs';
import { CuePolicy } from '../../rehearsal/cues.mjs';

// Engineered observations isolate timing and decision rules. They do not
// establish real-speaker accuracy or the quality of the acoustic estimator.
const geometry = { valid: true, yaw: 0, pitch: 0.35, roll: 0, width: 0.4, height: 0.5 };
const coefficients = (values = {}) => ({
  ...Object.fromEntries(EXPRESSION_CHANNELS.map((key) => [key, 0.03])),
  jawOpen: 0.1,
  mouthSmileLeft: 0.1,
  mouthSmileRight: 0.1,
  ...values,
});

function tick(coach, at, values = {}, options = {}, observation = {}) {
  const face = {
    at,
    status: 'active',
    geometry,
    blendshapes: coefficients(values),
    ...observation,
  };
  const state = coach.update(face, {
    at,
    enabled: true,
    ...options,
  });
  return { face, state };
}

function feed(coach, start, end, values = {}) {
  let state;
  for (let at = start; at <= end; at += 300) ({ state } = tick(coach, at, values));
  return state;
}

test('constant neutral or constant smiling faces receive an early evidence-based cue', () => {
  for (const smile of [0.03, 0.8]) {
    const coach = new ExpressionCoach();
    let first = null;
    for (let at = 0; at <= 9000; at += 300) {
      const { state } = tick(coach, at, { mouthSmileLeft: smile, mouthSmileRight: smile });
      if (state.remind && first === null) first = at;
    }
    assert.ok(first >= 4000 && first <= 6000, `first cue for smile ${smile}: ${first}`);
  }
});

test('ordinary short blinks do not delay the cue to twelve seconds or make it flicker', () => {
  const coach = new ExpressionCoach(),
    policy = new CuePolicy();
  let first = null,
    history = 0;
  for (let at = 0; at <= 30000; at += 300) {
    const blink = at > 0 && at % 1800 === 0;
    const { state, face } = tick(coach, at, blink ? { eyeBlinkLeft: 0.9, eyeBlinkRight: 0.9 } : {});
    history += policy.update({
      now: at / 1000,
      enabled: true,
      settings: { smile: true, cooldown: 20 },
      face: { ...face, expression: state },
    }).length;
    const shown = policy.active.some((cue) => cue.type === 'smile');
    if (shown && first === null) first = at;
    if (first !== null) assert.equal(shown, true, `unexplained blink-driven withdrawal at ${at}`);
  }
  assert.ok(first >= 4000 && first <= 6000, `first cue: ${first}`);
  assert.equal(history, 1, 'the same continuous issue must not create repeated history');
});

test('jittered 250ms sampling with double-frame blinks still cues early and stays stable', () => {
  const coach = new ExpressionCoach(),
    policy = new CuePolicy();
  const jitter = [0, 8, -7, 11, -5, 6, -3, 9];
  let first = null,
    history = 0,
    consecutiveBlinks = 0,
    previouslyBlinking = false;
  for (let frame = 0; frame <= 120; frame++) {
    const at = frame * 250 + jitter[frame % jitter.length];
    const blink = at >= 1800 && at % 1800 < 300;
    if (blink && previouslyBlinking) consecutiveBlinks++;
    previouslyBlinking = blink;
    const { state, face } = tick(coach, at, blink ? { eyeBlinkLeft: 0.9, eyeBlinkRight: 0.9 } : {});
    history += policy.update({
      now: at / 1000,
      settings: { smile: true, cooldown: 20 },
      face: { ...face, expression: state },
    }).length;
    const shown = policy.active.some((cue) => cue.type === 'smile');
    if (shown && first === null) first = at;
    if (first !== null) assert.equal(shown, true, `jittered blink caused withdrawal at ${at}`);
  }
  assert.ok(
    consecutiveBlinks > 0,
    'the fixture must include blinks observed in two adjacent frames',
  );
  assert.ok(first >= 4000 && first <= 6000, `first cue with jitter and blinks: ${first}`);
  assert.equal(history, 1, 'one sustained issue must not create repeated history');
});

test('irregular open-eye recovery resumes comparison without counting the blink as evidence', () => {
  const coach = new ExpressionCoach();
  const before = feed(coach, 0, 4800).lowVariationMs;
  assert.equal(tick(coach, 5100, { eyeBlinkLeft: 0.9 }).state.remind, true);
  // A known short blink may preserve prior open-eye comparison samples, but
  // the gap to the first recovered frame is not reliable observation time.
  for (const at of [5600, 5850, 6100]) {
    const { state } = tick(coach, at);
    assert.equal(state.remind, true, `a recovered blink flickered at ${at}`);
    assert.ok(state.lowVariationMs >= before, 'recovery must retain valid evidence');
    assert.ok(state.lowVariationMs <= before + at - 5600, 'the blink adds no evidence');
  }
  const recovered = tick(coach, 6350).state;
  assert.ok(recovered.lowVariationMs > before, 'usable open-eye frames resume accumulation');
  assert.ok(recovered.lowVariationMs <= before + 750, 'only recovered observation time may count');
});

test('prolonged eye closure still invalidates evidence despite the short-blink allowance', () => {
  const coach = new ExpressionCoach();
  feed(coach, 0, 4800);
  for (const at of [5100, 5600, 6100]) tick(coach, at, { eyeBlinkLeft: 0.9 });
  assert.equal(coach.state.remind, false);
  assert.equal(coach.state.status, 'unavailable');
  assert.equal(coach.state.lowVariationMs, 0);
  for (const at of [6350, 6600, 6850]) assert.equal(tick(coach, at).state.remind, false);
  assert.equal(tick(coach, 7100).state.lowVariationMs, 250, 'recovery starts a fresh interval');
});

test('face loss clears once and does not keep clearing newly recovered observations', () => {
  const coach = new ExpressionCoach();
  assert.equal(feed(coach, 0, 6000).remind, true);
  for (const at of [6300, 6600]) {
    const { state } = tick(coach, at, {}, {}, { status: 'missing' });
    assert.equal(state.remind, false);
    assert.equal(state.lowVariationMs, 0, 'hard visual loss cannot retain the preceding evidence');
  }
  for (const at of [6900, 7200, 7500]) assert.equal(tick(coach, at).state.remind, false);
  assert.equal(tick(coach, 7800).state.lowVariationMs, 300);
  assert.equal(tick(coach, 8100).state.lowVariationMs, 600);
  assert.equal(feed(coach, 8400, 11700).remind, true, 'new reliable frames may establish a cue');
});

test('stable brow evidence is not blocked by continually changing articulation references', () => {
  const coach = new ExpressionCoach();
  let first = null;
  for (let at = 0; at <= 15000; at += 300) {
    const frame = at / 300;
    const { state } = tick(coach, at, {
      jawOpen: (frame % 10) / 10,
      mouthPucker: Math.floor(frame / 10) / 10,
    });
    if (state.remind && first === null) first = at;
    if (first !== null)
      assert.equal(state.remind, true, `mouth matching blocks stable brows at ${at}`);
  }
  assert.ok(first >= 4000 && first <= 6000, `first cue with changing articulation: ${first}`);
});

test('a short two-frame mouth-coefficient excursion does not revoke an established cue', () => {
  const coach = new ExpressionCoach();
  assert.equal(feed(coach, 0, 6000).remind, true);
  for (let at = 6300; at <= 9000; at += 300) {
    const { state } = tick(coach, at, at <= 6600 ? { mouthSmileLeft: 0.3 } : {});
    assert.equal(state.remind, true, `brief coefficient excursion withdrew at ${at}`);
  }
});

test('sustained credible brow or comparable-mouth change withdraws without a display-time floor', () => {
  for (const change of [{ browInnerUp: 0.35 }, { mouthSmileLeft: 0.5, mouthSmileRight: 0.5 }]) {
    const coach = new ExpressionCoach();
    assert.equal(feed(coach, 0, 6000).remind, true);
    let withdrawnAt = null;
    for (let at = 6300; at <= 9000; at += 300) {
      const { state } = tick(coach, at, change);
      if (!state.remind && withdrawnAt === null) {
        withdrawnAt = at;
        assert.equal(state.status, 'varied', 'actual recovery is distinct from missing evidence');
      }
    }
    assert.ok(withdrawnAt >= 6900 && withdrawnAt <= 8400, `confirmed withdrawal: ${withdrawnAt}`);
  }
});

test('repeated sustained expression changes are not reported as little variation', () => {
  const coach = new ExpressionCoach();
  for (let at = 0; at <= 24000; at += 300) {
    const brow = Math.floor(at / 2100) % 2 ? 0.35 : 0.03;
    const { state } = tick(coach, at, { browOuterUpLeft: brow });
    assert.equal(state.remind, false, `a varying speaker received advice at ${at}`);
  }
});

test('continuous expression oscillation around its reference is not reported as little variation', () => {
  for (const [channel, centre, amplitude] of [
    ['browInnerUp', 0.25, 0.11],
    ['mouthSmileLeft', 0.3, 0.13],
  ]) {
    const coach = new ExpressionCoach();
    let confirmed = false;
    for (let at = 0; at <= 18000; at += 300) {
      // Smooth returns towards the original expression are different from
      // holding each extreme long enough for a one-direction change candidate.
      const value = centre + amplitude * Math.sin((2 * Math.PI * at) / 1800);
      const { state } = tick(coach, at, { [channel]: value });
      assert.equal(state.remind, false, `${channel} oscillation was called flat at ${at}`);
      confirmed ||= state.status === 'varied';
    }
    assert.equal(confirmed, true, `${channel} movement should be observed, not left unavailable`);
  }
});

test('one or two isolated coefficient peaks do not establish repeated expression recovery', () => {
  for (const channel of ['browInnerUp', 'mouthSmileLeft']) {
    for (const peaks of [[6300], [6300, 7500]]) {
      const coach = new ExpressionCoach();
      assert.equal(feed(coach, 0, 6000).remind, true);
      for (let at = 6300; at <= 10800; at += 300) {
        const { state } = tick(coach, at, peaks.includes(at) ? { [channel]: 0.9 } : {});
        assert.equal(state.remind, true, `isolated ${channel} peaks withdrew advice at ${at}`);
        assert.notEqual(state.status, 'varied');
      }
    }
  }
});

test('jaw-linked mouth movement at matching articulation does not create false expression recovery', () => {
  const coach = new ExpressionCoach();
  let first = null;
  for (let at = 0; at <= 18000; at += 300) {
    const jaw = [0.05, 0.4, 0.7][Math.floor(at / 900) % 3];
    const { state } = tick(coach, at, {
      jawOpen: jaw,
      mouthSmileLeft: 0.1 + jaw * 0.5,
      mouthSmileRight: 0.1 + jaw * 0.5,
    });
    if (state.remind && first === null) first = at;
    if (first !== null)
      assert.equal(state.remind, true, `articulation caused a withdrawal at ${at}`);
  }
  assert.ok(first >= 4000 && first <= 6000, `first cue with matched articulation: ${first}`);
});

test('missing face, incomplete coefficients and excessive side view revoke advice immediately', () => {
  const cases = [
    [{}, { status: 'missing' }],
    [
      {},
      {
        geometry: {
          ...geometry,
          valid: false,
          orientationLimited: true,
          reason: '脸部侧向较多，暂无法判断表情变化',
        },
      },
    ],
    [{}, { blendshapes: coefficients({ browInnerUp: null }) }],
  ];
  for (const [options, observation] of cases) {
    const coach = new ExpressionCoach();
    assert.equal(feed(coach, 0, 6000).remind, true);
    const { state } = tick(coach, 6300, {}, options, observation);
    assert.equal(state.remind, false);
    assert.equal(
      state.status,
      'unavailable',
      'unreliable evidence is not confirmed expression recovery',
    );
  }
});
