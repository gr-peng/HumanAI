import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ExpressionCoach,
  EXPRESSION_CHANNELS,
  expressionCoefficients,
  expressionGeometry,
} from '../../rehearsal/expression.mjs';
import { CuePolicy } from '../../rehearsal/cues.mjs';

const coefficients = (overrides = {}) => ({
  ...Object.fromEntries(EXPRESSION_CHANNELS.map((key) => [key, 0.03])),
  jawOpen: 0.1,
  mouthSmileLeft: 0.1,
  mouthSmileRight: 0.1,
  ...overrides,
});
const geometry = { valid: true, yaw: 0, roll: 0, pitch: 0.35, width: 0.4, height: 0.5 };
const face = (at, values = {}, overrides = {}) => ({
  at,
  status: 'active',
  geometry,
  blendshapes: coefficients(values),
  ...overrides,
});
const tick = (coach, at, values = {}, options = {}, observation = {}) =>
  coach.update(face(at, values, observation), {
    at,
    enabled: true,
    ...options,
  });
function through(coach, end, values = {}) {
  let result;
  for (let at = 0; at <= end; at += 300) result = tick(coach, at, values);
  return result;
}

test('both neutral and sustained smiling faces need a supported recent interval before the early cue', () => {
  for (const smile of [0.05, 0.8]) {
    const coach = new ExpressionCoach();
    const values = { mouthSmileLeft: smile, mouthSmileRight: smile };
    assert.equal(through(coach, 4500, values).remind, false);
    const result = tick(coach, 4800, values);
    assert.equal(result.status, 'low-variation');
    assert.equal(result.lowVariationMs, 4200);
    assert.equal(result.remind, true, 'the mean amount of smiling does not decide variation');
  }
});

test('a supported brow change withdraws a cue promptly and a later independent flat interval can cue again', () => {
  const coach = new ExpressionCoach();
  assert.equal(through(coach, 4800).remind, true);
  for (const at of [5100, 5400, 5700])
    assert.equal(
      tick(coach, at, { browInnerUp: 0.3 }).remind,
      true,
      'new movement needs confirmation',
    );
  assert.equal(tick(coach, 6000, { browInnerUp: 0.3 }).status, 'varied');
  assert.equal(coach.state.remind, false);
  let result;
  for (let at = 6300; at <= 10200; at += 300) {
    result = tick(coach, at, { browInnerUp: 0.3 });
    if (at < 10000)
      assert.equal(
        result.status,
        'varied',
        'a confirmed change prevents an immediate new low-variation episode',
      );
  }
  assert.equal(result.remind, true);
});

test('normal variation without smiling prevents a low-variation cue', () => {
  const coach = new ExpressionCoach();
  for (let at = 0; at <= 30000; at += 300) {
    const value = Math.floor(at / 1800) % 2 ? 0.3 : 0.03;
    assert.equal(tick(coach, at, { browOuterUpLeft: value, mouthSmileLeft: 0.02 }).remind, false);
  }
});

test('an isolated model spike is not a reliable expression change', () => {
  const coach = new ExpressionCoach();
  through(coach, 8700);
  assert.equal(tick(coach, 9000, { browInnerUp: 0.9 }).remind, true);
  assert.equal(tick(coach, 9300).remind, true);
  assert.equal(tick(coach, 9600).remind, true);
});

test('matched articulation prevents jaw-linked corner motion from automatically counting as expression', () => {
  const coach = new ExpressionCoach();
  let result;
  for (let at = 0; at <= 12000; at += 300) {
    const jaw = [0.05, 0.4, 0.7][Math.floor(at / 900) % 3];
    result = tick(coach, at, {
      jawOpen: jaw,
      mouthSmileLeft: 0.1 + jaw * 0.5,
      mouthSmileRight: 0.1 + jaw * 0.5,
    });
  }
  assert.equal(result.remind, true);
  for (const at of [12300, 12600, 12900, 13200])
    result = tick(coach, at, { jawOpen: 0.05, mouthSmileLeft: 0.6, mouthSmileRight: 0.6 });
  assert.equal(result.remind, false, 'a new smile at comparable articulation is still detected');
});

test('brief blinks add no low-variation time and do not flicker an existing cue', () => {
  const coach = new ExpressionCoach();
  let result;
  for (let at = 0; at <= 9900; at += 300) {
    const blink = at === 3000 || at === 6000;
    result = tick(
      coach,
      at,
      blink ? { eyeBlinkLeft: 0.9, eyeBlinkRight: 0.9, browInnerUp: 0.8 } : {},
    );
    if (at < 4000) assert.equal(result.remind, false);
  }
  assert.equal(result.remind, true);
  const before = result.lowVariationMs;
  assert.equal(tick(coach, 10200, { eyeBlinkLeft: 0.9 }).remind, true);
  assert.equal(
    coach.state.lowVariationMs,
    before - 300,
    'the blink adds no time while old data expires',
  );
  for (let at = 10500; at <= 11400; at += 300) result = tick(coach, at, { eyeBlinkLeft: 0.9 });
  assert.equal(result.status, 'unavailable');
  assert.equal(result.remind, false);
});

test('an expression transition at the rolling window edge is not lost when old evidence expires', () => {
  const coach = new ExpressionCoach();
  through(coach, 5700);
  for (const at of [6000, 6300, 6600])
    tick(coach, at, { mouthSmileLeft: 0.5, mouthSmileRight: 0.5 });
  assert.equal(tick(coach, 6900, { mouthSmileLeft: 0.5, mouthSmileRight: 0.5 }).status, 'varied');
});

test('missing coefficients, face loss and stale video revoke evidence without claiming recovery', () => {
  for (const observation of [
    { blendshapes: coefficients({ browInnerUp: null }) },
    { status: 'missing' },
    { at: 6000 },
    { geometry: { valid: false, reason: '面部未完整入镜' } },
  ]) {
    const coach = new ExpressionCoach();
    through(coach, 8100);
    const result = tick(coach, 8400, {}, {}, observation);
    assert.equal(result.status, 'unavailable');
    assert.equal(result.remind, false);
    assert.equal(result.lowVariationMs, 0);
    assert.equal(tick(coach, 8700).remind, false);
  }
});

test('repaints do not count as new evidence and long unobserved gaps cannot be joined', () => {
  const coach = new ExpressionCoach();
  through(coach, 3000);
  const before = coach.state.lowVariationMs;
  for (const at of [3100, 3200, 3300, 3400]) {
    const state = tick(coach, at, {}, {}, { at: 3000 });
    assert.equal(state.lowVariationMs, before);
    assert.equal(state.remind, false);
  }
  const resumed = tick(coach, 6000);
  assert.equal(resumed.lowVariationMs, 0);
  assert.equal(resumed.remind, false);
});

test('a usable head repositioning rebases comparisons without erasing recent evidence', () => {
  const coach = new ExpressionCoach();
  through(coach, 3000);
  const before = coach.state.lowVariationMs;
  const result = tick(
    coach,
    3300,
    { browInnerUp: 0.4 },
    {},
    {
      geometry: { ...geometry, yaw: 0.2 },
    },
  );
  assert.equal(result.status, 'unavailable');
  assert.equal(result.lowVariationMs, before);
  assert.equal(result.remind, false);
});

test('a small frontal nod rebuilds comparison without counting it as expression or discarding prior evidence', () => {
  const coach = new ExpressionCoach();
  through(coach, 9000);
  const before = coach.state.lowVariationMs;
  for (const at of [9300, 9600, 9900, 10200]) {
    const result = tick(
      coach,
      at,
      { browInnerUp: 0.25 },
      {},
      {
        geometry: { ...geometry, pitch: 0.52 },
      },
    );
    assert.equal(
      result.remind,
      true,
      'an already supported cue does not flicker during a brief nod',
    );
    assert.notEqual(
      result.status,
      'varied',
      'the cross-pose brow shift is not expression evidence',
    );
  }
  assert.equal(
    coach.state.lowVariationMs,
    before - 1200 + 300,
    'old intervals expire and only the new comparable interval counts',
  );
});

test('turning the existing reminder off clears the window without changing raw input', () => {
  const coach = new ExpressionCoach();
  through(coach, 8100);
  assert.equal(tick(coach, 8400, {}, { enabled: false }).status, 'off');
  assert.equal(tick(coach, 8700).lowVariationMs, 0);
});

test('sparse frames followed by a first dense aggregate cannot create a low-variation cue', () => {
  const coach = new ExpressionCoach();
  for (let at = 0; at <= 8000; at += 800) {
    const state = tick(coach, at);
    assert.equal(state.remind, false);
    assert.equal(state.lowVariationMs, 0);
  }
  for (const at of [8300, 8600, 8900]) assert.equal(tick(coach, at).remind, false);
  assert.ok(coach.state.lowVariationMs < 1000, 'only comparable intervals can count');
});

test('reliable visual evidence sustains one CuePolicy episode without any sound input', () => {
  const coach = new ExpressionCoach(),
    policy = new CuePolicy(),
    history = [];
  const update = (at, observation = {}) => {
    const expression = tick(coach, at, {}, {}, observation);
    history.push(
      ...policy.update({
        now: at / 1000,
        settings: { smile: true, cooldown: 20 },
        face: { status: 'active', expression },
      }),
    );
    return expression;
  };
  for (let at = 0; at <= 60000; at += 300) {
    const state = update(at);
    if (at >= 4800) assert.equal(state.remind, true);
  }
  assert.equal(history.length, 1, 'a continuous visual issue creates one history event');
  assert.equal(update(60300, { status: 'missing' }).remind, false);
  assert.equal(policy.active.length, 0, 'visual loss still withdraws current advice');
});

test('coefficients preserve missing values and geometry reports unavailable instead of invented confidence', () => {
  const measured = expressionCoefficients([
    { categoryName: 'browInnerUp', score: 0.4 },
    { categoryName: 'jawOpen', score: NaN },
  ]);
  assert.equal(measured.browInnerUp, 0.4);
  assert.equal(measured.mouthSmileLeft, null);
  assert.equal(measured.jawOpen, null);
  assert.equal(expressionGeometry([]).valid, false);
  const points = Array.from({ length: 478 }, (_, index) => ({
    x: 0.5 + Math.cos(index) * 0.2,
    y: 0.5 + Math.sin(index) * 0.25,
  }));
  points[33] = { x: 0.4, y: 0.4 };
  points[263] = { x: 0.6, y: 0.4 };
  points[1] = { x: 0.5, y: 0.5 };
  assert.equal(expressionGeometry(points).valid, true);
  points[20] = { x: NaN, y: 0.5 };
  assert.equal(expressionGeometry(points).valid, false, 'invalid bounds are not a reliable frame');
  points[20] = { x: 0.5, y: 0.5 };
  assert.equal(expressionGeometry(points, Infinity).valid, false);
  points[1] = { x: 0.65, y: 0.5 };
  assert.equal(expressionGeometry(points).valid, false);
});
