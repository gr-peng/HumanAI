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
const fast = { rate: 200, reliable: true, duration: 12, totalUnits: 40, coverage: 1, lag: 0 };
function input() {
  const session = {
    phase: 'active',
    diagnostics: createDiagnostics(),
    deviceStates: { camera: 'active', audio: 'active' },
    poseState: { valid: true, calibrated: true, sway: false, range: 0.1 },
    headState: { ready: true, tilted: false, delta: 0 },
    faceState: { status: 'active', smile: 0.4, remind: false },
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

test('policy explains persistence, speech waiting and cooldown without changing scheduling', () => {
  const policy = new CuePolicy(),
    args = { settings, pace: fast, voiceActive: true };
  assert.equal(policy.choose({ ...args, now: 0 }), null);
  assert.equal(policy.decisions[0].status, 'waiting');
  assert.match(policy.decisions[0].reason, /2 秒/);
  assert.equal(policy.choose({ ...args, now: 3 }), null);
  assert.match(policy.decisions[0].reason, /停顿/);
  assert.equal(policy.choose({ ...args, now: 4, voiceActive: false }).id, 'fast');
  assert.equal(policy.decisions[0].status, 'displayed');
  assert.equal(policy.choose({ ...args, now: 5 }), null);
  assert.equal(policy.decisions[0].status, 'cooldown');
  policy.choose({ ...args, now: 6, pace: null });
  assert.deepEqual(policy.decisions, []);
});

test('policy separately explains mute, snooze, priority and the existing slow-pause limitation', () => {
  const policy = new CuePolicy(),
    args = { settings, pace: fast, voiceActive: false };
  policy.choose({ ...args, now: 0, enabled: false });
  assert.equal(policy.decisions[0].status, 'muted');
  policy.snooze(1);
  policy.choose({ ...args, now: 2 });
  assert.equal(policy.decisions[0].status, 'snoozed');
  const cue = policy.choose({
    ...args,
    now: 40,
    settings: { ...settings, timer: true, duration: 1 },
  });
  assert.equal(cue.id, 'time');
  assert.equal(policy.decisions.find((row) => row.id === 'fast').status, 'priority');
  const slow = new CuePolicy();
  slow.choose({ ...args, pace: { ...fast, rate: 90 }, now: 0, voiceActive: true });
  assert.equal(slow.decisions[0].id, 'slow');
  slow.choose({ ...args, pace: { ...fast, rate: 90 }, now: 3, voiceActive: false });
  assert.deepEqual(slow.decisions, [], 'step 1 must not silently implement step 2');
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

test('actual overlay visibility remains separate from card cooldown and pause', () => {
  const args = input();
  args.session.poseState.sway = true;
  args.session.policy.choose({
    settings,
    pace: fast,
    pose: args.session.poseState,
    voiceActive: false,
    now: 0,
  });
  args.session.policy.choose({
    settings,
    pace: fast,
    pose: args.session.poseState,
    voiceActive: false,
    now: 3,
  });
  args.session.policy.choose({
    settings,
    pace: fast,
    pose: args.session.poseState,
    voiceActive: false,
    now: 4,
  });
  const row = diagnosticSnapshot({ ...args, overlays: { body: true } }).find(
    (row) => row.id === 'pose',
  );
  assert.equal(row.displayed, true);
  assert.equal(row.rule, 'displayed');
  assert.equal(row.candidates[0].status, 'cooldown');
  args.session.policy.choose({
    settings,
    pace: fast,
    pose: args.session.poseState,
    voiceActive: false,
    now: 5,
    enabled: false,
  });
  args.session.muted = true;
  const paused = diagnosticSnapshot(args).find((row) => row.id === 'pose');
  assert.equal(paused.displayed, false);
  assert.equal(paused.rule, 'muted');
});

test('disabling a goal does not hide evidence that its existing card is still displayed', () => {
  const args = input();
  args.settings = { ...settings, pace: false };
  args.session.currentCue = { id: 'fast', time: 9 };
  const row = diagnosticSnapshot({ ...args, overlays: { card: 'fast' } }).find(
    (item) => item.id === 'pace',
  );
  assert.equal(row.displayed, true);
  assert.equal(row.rule, 'off');
  assert.match(row.reason, /此前的提示仍在显示/);
});

test('smile candidate exposes the current body/head coupling instead of saying normal', () => {
  const args = input();
  args.session.faceState.remind = true;
  args.session.headState = null;
  const row = diagnosticSnapshot(args).find((row) => row.id === 'face');
  assert.equal(row.detection, 'tracked');
  assert.equal(row.rule, 'suppressed');
  assert.match(row.reason, /身体.*头部/);
  args.session.muted = true;
  assert.equal(diagnosticSnapshot(args).find((item) => item.id === 'face').rule, 'muted');
});

test('lean-only overlay can be suppressed by pause without a scheduler candidate', () => {
  const args = input();
  args.session.poseState.lean = 15;
  args.session.muted = true;
  const row = diagnosticSnapshot(args).find((item) => item.id === 'pose');
  assert.equal(row.measurements.overlayCondition, true);
  assert.deepEqual(row.candidates, []);
  assert.equal(row.rule, 'muted');
  assert.match(row.reason, /叠加条件成立/);
});

test('no acoustic or caption data is explained as insufficient, never as success', () => {
  const args = input();
  args.pace = { rate: null, totalUnits: 0, duration: 0, coverage: 0, lag: 10, reliable: false };
  const rows = diagnosticSnapshot(args);
  assert.equal(rows.find((row) => row.id === 'pace').detection, 'collecting');
  assert.match(rows.find((row) => row.id === 'pace').reason, /至少需要/);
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
