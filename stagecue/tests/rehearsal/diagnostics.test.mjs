import test from 'node:test';
import assert from 'node:assert/strict';
import { CuePolicy } from '../../rehearsal/cues.mjs';
import {
  createDiagnostics,
  observe,
  diagnosticSnapshot,
  recordDiagnostics,
} from '../../rehearsal/diagnostics.mjs';

const settings = {
  pace: true,
  posture: true,
  head: true,
  smile: true,
  voice: true,
  timer: false,
  duration: 5,
  cooldown: 20,
  minRate: 110,
  maxRate: 160,
  unit: '词/分',
};
const onsetsAt = (end) =>
  Array.from({ length: 17 }, (_, index) => ({ start: end - 4 + index / 4, units: 1 }));
const fast = {
  rate: 200,
  reliable: true,
  canCue: true,
  canStart: true,
  duration: 8,
  totalUnits: 40,
  coverage: 1,
  lag: 0,
  age: 0.2,
  windowStart: 0,
  end: 8,
  fast: {
    rate: 200,
    tailRate: 200,
    reliable: true,
    canCue: true,
    canStart: true,
    wordCount: 16,
    evidenceState: 'fresh',
    updateAge: 0.2,
    duration: 4,
    windowStart: 4,
    end: 8,
    onsets: onsetsAt(8),
    age: 0.2,
  },
};
const freshFast = (end) => ({
  ...fast,
  fast: {
    ...fast.fast,
    end,
    onsets: onsetsAt(end),
    windowStart: end - 4,
    wordCount: 16 + Math.floor(end * 4),
  },
});
function input() {
  const session = {
    phase: 'active',
    diagnostics: createDiagnostics(),
    deviceStates: { camera: 'active', audio: 'active' },
    poseState: { valid: true, calibrated: true, sway: false, range: 0.1 },
    headState: { ready: true, tilted: false, delta: 0 },
    faceState: { status: 'active', smile: 0.4 },
    expressionState: { status: 'varied', remind: false },
    policy: new CuePolicy(),
    muted: false,
    currentCue: null,
    voiceWindows: [],
    issues: [],
    voiceActive: false,
    browserMode: false,
  };
  for (const kind of ['pose', 'face', 'audio', 'asr'])
    observe(
      session.diagnostics,
      { kind, status: 'active', at: 10000, inferenceMs: 12, measurements: {} },
      10,
    );
  return {
    session,
    settings,
    pace: fast,
    now: 10,
    wallNow: 10000,
    cameraActive: true,
    audioActive: true,
  };
}

test('policy explains stability waiting and persistent display without waiting for speech pauses', () => {
  const policy = new CuePolicy(),
    args = { settings, pace: fast, voiceActive: true };
  assert.deepEqual(policy.update({ ...args, now: 0 }), []);
  assert.equal(policy.decisions[0].status, 'waiting');
  assert.match(policy.decisions[0].reason, /0\.75 秒|新.*稳定/);
  assert.equal(policy.update({ ...args, now: 2, pace: freshFast(10) })[0].id, 'fast');
  assert.equal(policy.decisions[0].status, 'displayed');
  assert.deepEqual(policy.update({ ...args, now: 3, pace: freshFast(11) }), []);
  assert.equal(policy.decisions[0].status, 'displayed');
  policy.update({ ...args, now: 4, pace: null });
  assert.deepEqual(policy.decisions, []);
});

test('policy explains mute and snooze while different types become displayable together', () => {
  const policy = new CuePolicy(),
    args = { settings, pace: fast, voiceActive: true };
  policy.update({ ...args, now: 0, enabled: false });
  assert.equal(policy.decisions[0].status, 'muted');
  policy.snooze(1);
  policy.update({ ...args, now: 2 });
  assert.equal(policy.decisions[0].status, 'snoozed');
  const events = policy.update({
    ...args,
    now: 40,
    pace: freshFast(40),
    settings: { ...settings, timer: true, duration: 1 },
  });
  assert.deepEqual(events.map((cue) => cue.id).sort(), ['fast', 'time']);
  assert.equal(policy.decisions.find((row) => row.id === 'fast').status, 'displayed');
  assert.equal(policy.decisions.find((row) => row.id === 'time').status, 'displayed');
});

test('diagnostics distinguish calibration, low quality, stale results and disabled reminders', () => {
  const args = input();
  args.session.poseState.calibrated = false;
  args.session.headState = null;
  args.settings = { ...settings, smile: false };
  let rows = diagnosticSnapshot(args);
  assert.equal(rows.find((row) => row.id === 'pose').detection, 'calibrating');
  assert.equal(rows.find((row) => row.id === 'pose').rule, 'unavailable');
  assert.equal(rows.find((row) => row.id === 'head').detection, 'missing');
  assert.equal(rows.find((row) => row.id === 'face').detection, 'tracked');
  assert.equal(rows.find((row) => row.id === 'face').rule, 'off');
  rows = diagnosticSnapshot({ ...args, wallNow: 12000 });
  assert.equal(rows.find((row) => row.id === 'pose').detection, 'stale');
  assert.equal(rows.find((row) => row.id === 'pose').resultAgeMs, 2000);
  assert.equal(rows.find((row) => row.id === 'pose').inferenceMs, 12);
});

test('diagnostics report simultaneous pace and body overlays and the common pause control', () => {
  const args = input();
  args.session.poseState.sway = true;
  const policyInput = {
    settings,
    pace: fast,
    pose: args.session.poseState,
    voiceActive: true,
  };
  args.session.policy.update({ ...policyInput, now: 8 });
  args.session.policy.update({ ...policyInput, now: 10, pace: freshFast(10) });
  const rows = diagnosticSnapshot({
    ...args,
    overlays: { body: true, pace: true, card: null },
  });
  for (const id of ['pose', 'pace']) {
    const row = rows.find((row) => row.id === id);
    assert.equal(row.displayed, true);
    assert.equal(row.rule, 'displayed');
    assert.equal(row.candidates[0].status, 'displayed');
  }
  assert.deepEqual(rows.find((row) => row.id === 'pace').candidates[0].confirmation, {
    start: 8,
    end: 10,
    duration: 2,
    units: 8,
    rate: 240,
  });
  args.session.policy.update({ ...policyInput, now: 11, enabled: false });
  args.session.muted = true;
  for (const id of ['pose', 'pace']) {
    const paused = diagnosticSnapshot(args).find((row) => row.id === id);
    assert.equal(paused.displayed, false);
    assert.equal(paused.rule, 'muted');
  }
});

test('a disabled goal has no current cue even when an old historical cue exists', () => {
  const args = input();
  args.settings = { ...settings, pace: false };
  args.session.currentCue = { id: 'fast', time: 9 };
  args.session.policy.update({ settings: args.settings, pace: fast, voiceActive: true, now: 10 });
  const row = diagnosticSnapshot({ ...args, overlays: { pace: false, card: null } }).find(
    (item) => item.id === 'pace',
  );
  assert.equal(row.displayed, false);
  assert.equal(row.rule, 'off');
});

test('expression diagnostics use temporal face evidence independently of body tracking', () => {
  const args = input();
  args.session.expressionState = { status: 'low-variation', remind: true, lowVariationMs: 9000 };
  args.session.faceState.expression = args.session.expressionState;
  args.session.headState = null;
  args.session.poseState = null;
  observe(args.session.diagnostics, { kind: 'pose', status: 'missing', at: 10000 }, 10);
  args.session.policy.update({ settings, face: args.session.faceState, now: 10 });
  const row = diagnosticSnapshot({ ...args, overlays: { smile: true } }).find(
    (row) => row.id === 'face',
  );
  assert.equal(row.detection, 'tracked');
  assert.equal(row.rule, 'displayed');
  assert.equal(row.displayed, true);
  assert.equal(row.measurements.lowVariationMs, 9000);
  assert.equal(row.measurements.smileLimit, undefined);
  assert.equal(row.candidates[0].id, 'smile');
  assert.equal(row.candidates[0].status, 'displayed');
  args.session.policy.update({ settings, face: args.session.faceState, now: 11, enabled: false });
  args.session.muted = true;
  assert.equal(diagnosticSnapshot(args).find((item) => item.id === 'face').rule, 'muted');
  args.session.muted = false;
  args.session.faceState = { status: 'missing', remind: false };
  observe(args.session.diagnostics, { kind: 'face', status: 'missing', at: 10000 }, 10);
  args.session.policy.update({ settings, face: null, now: 12 });
  const missing = diagnosticSnapshot(args).find((item) => item.id === 'face');
  assert.equal(missing.detection, 'missing');
  assert.equal(missing.rule, 'unavailable');
  assert.equal(missing.displayed, false);
});

test('tracked face with insufficient or collecting expression evidence is not a normal result', () => {
  const args = input();
  for (const status of ['collecting', 'unavailable']) {
    args.session.expressionState = { status, remind: false, reason: '等待可靠面部与表情变化证据' };
    const row = diagnosticSnapshot(args).find((item) => item.id === 'face');
    assert.equal(row.detection, 'tracked');
    assert.equal(row.rule, 'unavailable');
    assert.equal(row.expressionStatus, status);
    assert.equal(row.displayed, false);
  }
  args.settings = { ...settings, smile: false };
  assert.equal(diagnosticSnapshot(args).find((item) => item.id === 'face').rule, 'off');
});

test('lean-only advice has a policy decision and follows the same pause rules', () => {
  const args = input();
  args.session.poseState.lean = 15;
  const policyInput = { settings, pose: args.session.poseState };
  args.session.policy.update({ ...policyInput, now: 8 });
  args.session.policy.update({ ...policyInput, now: 10 });
  const visible = diagnosticSnapshot({ ...args, overlays: { body: true } }).find(
    (item) => item.id === 'pose',
  );
  assert.equal(visible.rule, 'displayed');
  assert.equal(visible.candidates[0].id, 'lean');
  assert.equal(visible.candidates[0].status, 'displayed');
  args.session.policy.update({ ...policyInput, now: 11, enabled: false });
  args.session.muted = true;
  const row = diagnosticSnapshot(args).find((item) => item.id === 'pose');
  assert.equal(row.measurements.overlayCondition, true);
  assert.equal(row.candidates[0].id, 'lean');
  assert.equal(row.candidates[0].status, 'muted');
  assert.equal(row.rule, 'muted');
});

test('no acoustic or caption data is explained as insufficient, never as success', () => {
  const args = input();
  args.pace = { rate: null, totalUnits: 0, duration: 0, coverage: 0, lag: 10, reliable: false };
  const rows = diagnosticSnapshot(args);
  assert.equal(rows.find((row) => row.id === 'pace').detection, 'collecting');
  assert.match(rows.find((row) => row.id === 'pace').reason, /等待足够.*稳定词/);
  assert.equal(rows.find((row) => row.id === 'voice').detection, 'collecting');
});

test('loading and model errors remain explicit and stopped inputs clear live timings', () => {
  const args = input();
  observe(args.session.diagnostics, { kind: 'pose', status: 'loading', at: 10000 }, 10);
  let row = diagnosticSnapshot(args).find((item) => item.id === 'pose');
  assert.equal(row.detection, 'loading');
  assert.equal(row.rule, 'unavailable');
  observe(
    args.session.diagnostics,
    { kind: 'pose', status: 'error', at: 10000, message: 'Model failed\nretry' },
    10,
  );
  row = diagnosticSnapshot(args).find((item) => item.id === 'pose');
  assert.equal(row.detection, 'error');
  assert.match(row.reason, /Model failed retry/);
  args.session.phase = 'finished';
  row = diagnosticSnapshot(args).find((item) => item.id === 'pose');
  assert.equal(row.detection, 'off');
  assert.equal(row.inferenceMs, null);
  assert.equal(row.resultAgeMs, null);
  assert.deepEqual(row.measurements, {});
});

test('last-device startup failures survive cleanup before a periodic snapshot', () => {
  const diagnostics = createDiagnostics();
  observe(
    diagnostics,
    { kind: 'pose', status: 'error', at: 10000, message: 'Camera permission denied\nretry' },
    0,
  );
  observe(diagnostics, { kind: 'pose', status: 'off', at: 10001 }, 0);
  assert.equal(diagnostics.inputs.pose.status, 'off');
  assert.deepEqual(diagnostics.failures, [
    { time: 0, kind: 'pose', message: 'Camera permission denied retry' },
  ]);
  assert.deepEqual(
    diagnostics.history,
    [],
    'errors are retained even if no timer tick sampled them',
  );
  for (let t = 1; t <= 110; t++)
    observe(diagnostics, { kind: 'asr', status: 'error', message: 'Timeout' }, t);
  assert.equal(diagnostics.failures.length, 100);
  assert.equal(diagnostics.failures.at(-1).time, 110);
  assert.deepEqual(createDiagnostics().failures, [], 'new sessions start with an empty error log');
});

test('ASR result age follows completed results, not queue telemetry or browser status callbacks', () => {
  const args = input(),
    diagnostics = args.session.diagnostics;
  let row = diagnosticSnapshot(args).find((item) => item.id === 'asr');
  assert.equal(row.detection, 'collecting');
  assert.equal(row.resultAgeMs, null);
  observe(
    diagnostics,
    {
      kind: 'asr',
      status: 'active',
      at: 10000,
      inferenceMs: 30,
      measurements: { resultAt: 10000, start: 0, end: 8, busy: false },
    },
    10,
  );
  observe(
    diagnostics,
    {
      kind: 'asr',
      status: 'active',
      at: 13000,
      inferenceMs: 30,
      measurements: { resultAt: 10000, resultStart: 0, resultEnd: 8, busy: true, queueDepth: 1 },
    },
    13,
  );
  row = diagnosticSnapshot({ ...args, now: 14, wallNow: 14000 }).find((item) => item.id === 'asr');
  assert.equal(row.resultAgeMs, 4000);
  assert.equal(row.measurements.resultTimeSeconds, 10);
  assert.ok(!('resultAt' in row.measurements));
  observe(diagnostics, { kind: 'asr', status: 'active', at: 15000 }, 15);
  row = diagnosticSnapshot({ ...args, now: 16, wallNow: 16000 }).find((item) => item.id === 'asr');
  assert.equal(
    row.resultAgeMs,
    6000,
    'status-only browser callbacks retain the last real result time',
  );
  assert.equal(row.measurements.resultEnd, 8);
  observe(diagnostics, { kind: 'asr', status: 'loading', at: 17000 }, 17);
  row = diagnosticSnapshot({ ...args, now: 17, wallNow: 17000 }).find((item) => item.id === 'asr');
  assert.equal(row.detection, 'loading');
  assert.equal(row.resultAgeMs, null);
});

test('voice diagnostics preserve the non-silent denominator and unavailable coverage', () => {
  const args = input();
  args.session.acousticState = {
    status: 'pause',
    remind: false,
    reason: '停顿中，保留证据',
    voicedSeconds: 3,
    analyzedSeconds: 6,
    coverage: 0.5,
    silenceSeconds: 1,
    speechSeconds: 6,
    confirmationSeconds: 0,
    changeSeconds: 0,
    resetReason: null,
    blockedReasons: [],
  };
  let row = diagnosticSnapshot(args).find((item) => item.id === 'voice');
  assert.equal(row.measurements.coverage, 0.5);
  assert.equal(row.measurements.analyzedSeconds, 6);
  assert.equal(row.measurements.silenceSeconds, 1);
  assert.equal(row.measurements.speechSeconds, 6);
  args.session.acousticState = {
    status: 'unavailable',
    remind: false,
    reason: '采样缺失',
    coverage: null,
    resetReason: 'quality',
    blockedReasons: ['pitch-quality'],
  };
  row = diagnosticSnapshot(args).find((item) => item.id === 'voice');
  assert.equal(row.measurements.coverage, null);
  assert.equal(row.acousticResetReason, 'quality');
  assert.deepEqual(row.acousticBlockedReasons, ['pitch-quality']);
});

test('history samples changes and one-second intervals without exporting raw landmarks or text', () => {
  const args = input();
  observe(
    args.session.diagnostics,
    {
      kind: 'face',
      status: 'active',
      at: 10000,
      points: [{ x: 0.3, y: 0.4 }],
      measurements: { smile: 0.3, secret: 'raw text', nested: { audio: [1] } },
    },
    10,
  );
  const rows = diagnosticSnapshot(args),
    diagnostics = args.session.diagnostics;
  assert.equal(diagnostics.inputs.face.points.length, 1);
  recordDiagnostics(diagnostics, rows, 10);
  recordDiagnostics(diagnostics, rows, 10.25);
  assert.equal(diagnostics.history.length, 1);
  recordDiagnostics(diagnostics, rows, 11);
  assert.equal(diagnostics.history.length, 2);
  const serialized = JSON.stringify(diagnostics.history);
  assert.ok(!serialized.includes('points'));
  assert.ok(!serialized.includes('raw text'));
  assert.ok(!serialized.includes('nested'));
  rows[0].rule = 'muted';
  recordDiagnostics(diagnostics, rows, 11.25);
  assert.equal(diagnostics.history.length, 3);
  for (let t = 12; t < 3620; t++) recordDiagnostics(diagnostics, rows, t);
  assert.equal(diagnostics.history.length, 3600);
  assert.ok(diagnostics.droppedSamples > 0);
});
