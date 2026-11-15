import test from 'node:test';
import assert from 'node:assert/strict';
import { ScriptGuide, voiceStats, HeadCoach } from '../../rehearsal/coaching.mjs';

function headPoints(angle = 0) {
  const p = Array.from({ length: 33 }, () => ({ x: 0.5, y: 0.5, visibility: 1 }));
  p[2] = { x: 0.45, y: 0.25, visibility: 1 };
  p[5] = { x: 0.55, y: 0.25 + (Math.tan((angle * Math.PI) / 180) * 0.1 * 4) / 3, visibility: 1 };
  p[11] = { x: 0.35, y: 0.4, visibility: 1 };
  p[12] = { x: 0.65, y: 0.4, visibility: 1 };
  return p;
}

test('script guidance needs strong local context and does not mark paraphrases', () => {
  const guide = new ScriptGuide(
    'Today we write readable code for everyone. Then we test the application carefully.',
  );
  assert.equal(guide.compare('Today we write reliable code for everyone.')[0].expected, 'readable');
  assert.equal(guide.compare('Then we test this application carefully.')[0].expected, 'the');
  assert.deepEqual(
    new ScriptGuide('A completely different talk about education and public health.').compare(
      'Today we write readable code for everyone.',
    ),
    [],
  );
  assert.deepEqual(
    new ScriptGuide('我们今天练习公共演讲', 'chinese')
      .compare('我们今天练习公开演讲')
      .map((x) => x.expected),
    ['共'],
  );
});

test('silence cannot generate pitch advice, constant voice can', () => {
  assert.equal(voiceStats(new Float32Array(16000 * 4)).rangeSemitones, null);
  const x = Float32Array.from(
    { length: 16000 * 4 },
    (_, i) => 0.1 * Math.sin((2 * Math.PI * 200 * i) / 16000),
  );
  const v = voiceStats(x);
  assert.ok(v.voicedFrames >= 12);
  assert.ok(v.rangeSemitones < 0.5);
});

test('head tilt needs personal calibration, persistence, and visible features', () => {
  const coach = new HeadCoach();
  for (let t = 0; t <= 3.2; t += 0.15) coach.update(headPoints(5), t, 4 / 3);
  assert.equal(coach.update(headPoints(25), 3.4, 4 / 3).tilted, false);
  let state;
  for (let t = 3.5; t < 6; t += 0.15) state = coach.update(headPoints(25), t, 4 / 3);
  assert.equal(state.tilted, true);
  assert.equal(coach.update(null, 6, 4 / 3), null);
  assert.equal(coach.update(headPoints(25), 6.1, 4 / 3).tilted, false);
});
