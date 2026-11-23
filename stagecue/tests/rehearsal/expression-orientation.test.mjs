import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ExpressionCoach,
  EXPRESSION_CHANNELS,
  expressionGeometry,
} from '../../rehearsal/expression.mjs';

// These are engineered observations, not calibrated human head angles or
// evidence of accuracy on real speakers. Exercise the geometry and time rules
// together so a permissive mocked geometry cannot hide an input gate failure.
function points(yaw = 0, offset = 0) {
  const result = Array.from({ length: 478 }, (_, index) => ({
    x: 0.5 + offset + Math.cos(index) * 0.2,
    y: 0.5 + Math.sin(index) * 0.25,
  }));
  result[33] = { x: 0.4 + offset, y: 0.4 };
  result[263] = { x: 0.6 + offset, y: 0.4 };
  result[1] = { x: 0.5 + offset + yaw * 0.2, y: 0.4 + 0.35 * 0.2 * (4 / 3) };
  return result;
}

function tick(coach, at, { yaw = 0, offset = 0, values = {}, geometry, ...input } = {}) {
  return coach.update(
    {
      at,
      status: 'active',
      geometry: geometry || expressionGeometry(points(yaw, offset)),
      blendshapes: {
        ...Object.fromEntries(EXPRESSION_CHANNELS.map((key) => [key, 0.03])),
        jawOpen: 0.1,
        mouthSmileLeft: 0.1,
        mouthSmileRight: 0.1,
        ...values,
      },
      ...input,
    },
    {
      at,
      enabled: true,
    },
  );
}

function feed(coach, start, end, input = {}) {
  let result;
  for (let at = start; at <= end; at += 300) result = tick(coach, at, input);
  return result;
}

test('a complete face with its nose inside the eye span can accumulate on either side of centre', () => {
  for (const yaw of [-0.4, 0.4]) {
    for (const offset of [-0.1, 0.1]) {
      const geometry = expressionGeometry(points(yaw, offset));
      assert.equal(geometry.valid, true);
      assert.ok(Math.abs(geometry.yaw - yaw) < 1e-12);
      const coach = new ExpressionCoach();
      let firstCue = null;
      for (let at = 0; at <= 9900; at += 300) {
        const result = tick(coach, at, { yaw, offset });
        if (result.remind && firstCue === null) firstCue = at;
      }
      assert.ok(firstCue >= 4000 && firstCue <= 6000, `first cue: ${firstCue}`);
    }
  }
});

test('400ms observations establish a comparison without treating preparation as an ongoing gap', () => {
  const coach = new ExpressionCoach();
  let firstCue = null;
  for (let at = 0; at <= 12000; at += 400) {
    const result = tick(coach, at, { yaw: 0.4 });
    if (result.remind && firstCue === null) firstCue = at;
  }
  assert.ok(firstCue >= 4000 && firstCue <= 6000, `first cue: ${firstCue}`);
});

test('an excessive static side view reports limited observation, not a claim of movement or silence', () => {
  for (const yaw of [-0.8, 0.8]) {
    const geometry = expressionGeometry(points(yaw));
    assert.equal(geometry.valid, false);
    assert.equal(geometry.orientationLimited, true);
    assert.doesNotMatch(geometry.reason, /头部朝向变化|声音判断/);
    const coach = new ExpressionCoach();
    const result = feed(coach, 0, 15000, { yaw });
    assert.equal(result.status, 'unavailable');
    assert.equal(result.remind, false);
    assert.equal(result.lowVariationMs, 0);
  }
});

test('a brief side view freezes valid time and recovery does not count its missing interval', () => {
  const coach = new ExpressionCoach();
  const before = feed(coach, 0, 2700).lowVariationMs;
  for (const at of [3000, 3300]) {
    const result = tick(coach, at, { yaw: 0.8 });
    assert.equal(result.status, 'unavailable');
    assert.equal(result.remind, false);
    assert.equal(result.lowVariationMs, before);
  }
  assert.equal(tick(coach, 3600).lowVariationMs, before, 're-entry adds no unobserved time');
  for (const at of [3900, 4200]) {
    const result = tick(coach, at);
    assert.ok(result.lowVariationMs >= before, 'recovery collection must not erase prior evidence');
    assert.equal(result.remind, false);
  }
  const resumed = feed(coach, 4500, 5700);
  assert.equal(
    resumed.remind,
    true,
    'a short turn must not require a completely new observation interval',
  );
});

test('a supported cue is hidden during a side view and can resume after reliable comparisons return', () => {
  const coach = new ExpressionCoach();
  assert.equal(feed(coach, 0, 4800).remind, true);
  const before = coach.state.lowVariationMs;
  const hidden = tick(coach, 5100, { yaw: 0.8 });
  assert.equal(hidden.remind, false);
  assert.equal(hidden.status, 'unavailable');
  assert.equal(hidden.lowVariationMs, before);
  assert.equal(tick(coach, 5400).remind, false, 'one restored frame cannot establish comparison');
  assert.equal(feed(coach, 5700, 6600).remind, true);
});

test('400ms recovery observations do not append preparation time to the preceding turn', () => {
  const coach = new ExpressionCoach();
  const before = feed(coach, 0, 4800).lowVariationMs;
  tick(coach, 5100, { yaw: 0.8 });
  tick(coach, 5400, { yaw: 0.8 });
  for (const at of [5800, 6200, 6600, 7000]) {
    const result = tick(coach, at);
    assert.ok(result.lowVariationMs >= before, `recovery must retain prior evidence at ${at}`);
    if (at === 5800) assert.equal(result.lowVariationMs, before, 'the turn adds no evidence');
  }
  assert.equal(
    coach.state.remind,
    true,
    'comparable recovery can use the retained recent interval',
  );
});

test('a supported cue can resume after rebase and a short turn using maintenance evidence', () => {
  const coach = new ExpressionCoach();
  for (let at = 0; at <= 4800; at += 300)
    tick(coach, at, at === 3000 ? { values: { eyeBlinkLeft: 0.9 } } : {});
  assert.equal(coach.state.remind, true);
  for (const at of [5100, 5400, 5700]) {
    const result = tick(coach, at, { yaw: 0.25 });
    assert.equal(result.remind, true, 'a brief reliable rebase does not erase the episode');
  }
  for (const at of [6000, 6300, 6600]) {
    const result = tick(coach, at, { yaw: 0.8 });
    assert.equal(result.remind, false, 'a side view must hide advice immediately');
    assert.equal(result.status, 'unavailable');
  }
  for (const at of [6900, 7200, 7500])
    assert.equal(
      tick(coach, at, { yaw: 0.25 }).remind,
      false,
      'fresh comparisons must return first',
    );
  const recovered = tick(coach, 7800, { yaw: 0.25 });
  assert.ok(recovered.lowVariationMs >= 1500 && recovered.lowVariationMs < 3000);
  assert.equal(
    recovered.remind,
    true,
    'a still-supported episode needs maintenance evidence, not the first-trigger accumulation again',
  );
});

test('continued side view expires prior evidence and recovery starts a new interval', () => {
  const coach = new ExpressionCoach();
  feed(coach, 0, 4800);
  const before = coach.state.lowVariationMs;
  assert.equal(tick(coach, 5100, { yaw: 0.8 }).lowVariationMs, before);
  for (let at = 5400; at <= 7200; at += 300) {
    assert.equal(tick(coach, at, { yaw: 0.8 }).remind, false);
  }
  assert.equal(coach.state.lowVariationMs, 0);
  assert.equal(tick(coach, 7500).lowVariationMs, 0);
  assert.equal(feed(coach, 7800, 10200).remind, false);
});

test('a usable head reposition preserves evidence without interpreting cross-pose coefficients as expression', () => {
  const coach = new ExpressionCoach();
  const before = feed(coach, 0, 3000).lowVariationMs;
  const shifted = { yaw: 0.25, values: { browInnerUp: 0.3, mouthSmileLeft: 0.4 } };
  for (const at of [3300, 3600, 3900, 4200]) {
    const result = tick(coach, at, shifted);
    assert.ok(
      result.lowVariationMs >= before,
      'a reliable change of pose must not erase accumulation',
    );
    assert.notEqual(
      result.status,
      'varied',
      'coefficients from different poses are not comparable',
    );
  }
  assert.equal(feed(coach, 4500, 5400, shifted).remind, true);
  for (const at of [5700, 6000, 6300])
    tick(coach, at, { ...shifted, values: { ...shifted.values, browInnerUp: 0.6 } });
  const changed = tick(coach, 6600, {
    ...shifted,
    values: { ...shifted.values, browInnerUp: 0.6 },
  });
  assert.equal(
    changed.status,
    'varied',
    'a later expression change at the same pose is still evidence',
  );
  assert.equal(changed.remind, false);
});

test('repeated short side views cannot combine sparse evidence from a long wall-clock span', () => {
  const coach = new ExpressionCoach();
  for (let at = 0; at <= 36000; at += 300) {
    // Each usable interval is followed by 0.9s of side view. No individual gap
    // is long, but there is not three seconds of comparable data in recent 6s.
    const yaw = at % 3000 >= 2100 ? 0.8 : 0;
    const result = tick(coach, at, { yaw });
    assert.equal(result.remind, false, `sparse evidence must not cue at ${at}`);
    assert.ok(result.lowVariationMs < 3000);
  }
});

test('incomplete frames and invalid coordinates retain their immediate invalidation protection', () => {
  const incomplete = points();
  incomplete[20].x = 1.01;
  const invalid = points();
  invalid[20].x = NaN;
  for (const sample of [incomplete, invalid]) {
    const geometry = expressionGeometry(sample);
    assert.equal(geometry.valid, false);
    assert.notEqual(geometry.orientationLimited, true);
    const coach = new ExpressionCoach();
    feed(coach, 0, 9000);
    const result = tick(coach, 9300, { geometry });
    assert.equal(result.status, 'unavailable');
    assert.equal(result.remind, false);
    assert.equal(result.lowVariationMs, 0);
  }
});

test('a side view cannot hide missing expression coefficients behind the brief-turn allowance', () => {
  const coach = new ExpressionCoach();
  feed(coach, 0, 9000);
  const result = tick(coach, 9300, { yaw: 0.8, values: { browInnerUp: null } });
  assert.equal(result.status, 'unavailable');
  assert.equal(result.remind, false);
  assert.equal(result.lowVariationMs, 0, 'unreliable coefficients revoke evidence immediately');
});

test('a 1.5-second side view preserves recent evidence without a shorter sound-based timeout', () => {
  const coach = new ExpressionCoach();
  const before = feed(coach, 0, 4800).lowVariationMs;
  for (let at = 5100; at <= 6300; at += 300) {
    const result = tick(coach, at, { yaw: 0.8 });
    assert.equal(result.remind, false);
    assert.equal(result.lowVariationMs, before);
  }
  const restored = tick(coach, 6600);
  assert.equal(restored.lowVariationMs, before);
  assert.equal(restored.remind, false, 'returning pose still needs comparable frames');
  assert.equal(feed(coach, 6900, 7500).remind, true);
});

test('continuous usable head movements age out a previously supported cue without adding evidence', () => {
  const coach = new ExpressionCoach();
  assert.equal(feed(coach, 0, 9000).remind, true);
  const before = coach.state.lowVariationMs;
  for (let at = 9300; at <= 24000; at += 300) {
    const result = tick(coach, at, { yaw: (at / 300) % 2 ? 0.25 : 0 });
    assert.notEqual(result.status, 'varied', 'head movement itself is not expression recovery');
    assert.ok(result.lowVariationMs <= before, 'cross-pose intervals add no evidence');
    if (at === 9300)
      assert.equal(result.remind, true, 'a first brief usable movement preserves the cue');
    if (at >= 15000)
      assert.equal(result.remind, false, 'insufficient recent evidence withdraws the cue');
  }
  assert.equal(coach.state.lowVariationMs, 0, 'all evidence from before the movements has expired');
});
