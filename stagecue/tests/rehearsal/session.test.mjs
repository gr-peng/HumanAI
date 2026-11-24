import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createRehearsalState,
  resetRehearsalState,
  sessionTime,
  sessionReport,
} from '../../rehearsal/session.mjs';

test('the rehearsal clock starts with the first device and freezes during final transcription', () => {
  const session = createRehearsalState();
  assert.equal(sessionTime(session, 9000), 0);
  session.startTime = 2500;
  session.phase = 'active';
  assert.equal(sessionTime(session, 6000), 3.5);
  session.endTime = 3.5;
  for (const phase of ['finishing', 'finished']) {
    session.phase = phase;
    assert.equal(sessionTime(session, 30000), 3.5);
  }
});

test('a new round clears analysis without resetting device ownership or cancellation generation', () => {
  const session = createRehearsalState();
  const firstPace = session.pace;
  const firstExpression = session.expression;
  const firstAcoustics = session.acoustics;
  session.generation = 4;
  session.localMode = true;
  session.deviceStates.audio = 'active';
  session.cues.push({ id: 'fast', time: 12 });
  session.issues.push({ type: 'repeat', time: 3 });
  session.liveIssues.push({ type: 'repeat', provisional: true, observedAt: 3 });
  session.metricHistory.push({ time: 1, rate: 200 });
  session.acousticState = { status: 'low-variation', remind: true };
  session.poseState = { calibrated: true };
  session.headState = { ready: true };
  session.faceFailed = true;
  session.muted = true;
  session.lastPoints = [{ x: 0.4, y: 0.3 }];
  session.faceState = { status: 'active', points: [{ x: 0.4, y: 0.3 }] };
  session.voiceActive = true;
  session.expressionState = { status: 'low-variation', remind: true };
  session.asrFailed = true;
  session.captionResults.set('old', { state: 'partial', text: 'old round' });
  session.diagnostics.inputs.pose = { points: session.lastPoints };
  session.diagnostics.history.push({ time: 1 });
  session.diagnostics.failures.push({ time: 2, kind: 'face', message: 'Old failure' });
  const settings = { language: 'chinese', minRate: 180, maxRate: 260, posture: true };
  resetRehearsalState(session, settings, '今天分享一个想法');
  assert.notEqual(session.pace, firstPace);
  assert.equal(session.pace.language, 'chinese');
  assert.equal(session.reference.language, 'chinese');
  assert.equal(session.reference.script.map((token) => token.text).join(''), '今天分享一个想法');
  assert.deepEqual(session.settingsHistory, [{ time: 0, ...settings }]);
  for (const key of ['cues', 'issues', 'liveIssues', 'metricHistory']) {
    assert.deepEqual(session[key], []);
  }
  assert.equal(session.poseState, null);
  assert.equal(session.headState, null);
  assert.equal(session.faceFailed, false);
  assert.equal(session.muted, false);
  assert.equal(session.lastPoints, null);
  assert.deepEqual(session.faceState, { status: 'off' });
  assert.equal(session.voiceActive, false);
  assert.deepEqual(session.expressionState, { status: 'off' });
  assert.notEqual(session.expression, firstExpression);
  assert.notEqual(session.acoustics, firstAcoustics);
  assert.deepEqual(session.acousticState, { status: 'off', remind: false });
  assert.equal(session.acoustics.frames.length, 0);
  assert.equal(session.asrFailed, false);
  assert.equal(session.captionResults.size, 0);
  assert.deepEqual(session.diagnostics.inputs, {});
  assert.deepEqual(session.diagnostics.history, []);
  assert.deepEqual(session.diagnostics.failures, []);
  assert.equal(session.generation, 4);
  assert.equal(session.localMode, true);
  assert.equal(session.deviceStates.audio, 'active');
});

test('session v4 export identifies supported pace intervals while preserving final captions and feedback', () => {
  const session = createRehearsalState();
  session.startedAt = '2026-11-15T12:00:00.000Z';
  session.endTime = 4.5;
  session.pace.add({ start: 0.5, end: 4.5, text: 'Hello everyone', valid: true });
  session.cues.push({ id: 'fast', time: 3.5, feedback: 'intentional', feedbackAt: 4 });
  session.issues.push({ type: 'repeat', time: 0.5, endTime: 4.5, feedback: null });
  session.liveIssues.push({ type: 'filler', provisional: true, observedAt: 4 });
  session.metricHistory.push({ time: 1, rate: null, rateCoverage: 1, pose: null });
  const report = JSON.parse(JSON.stringify(sessionReport(session)));
  assert.deepEqual(Object.keys(report), [
    'schema',
    'startedAt',
    'durationSeconds',
    'language',
    'settings',
    'segments',
    'captions',
    'script',
    'scriptAlignments',
    'emphasis',
    'voiceAnalysis',
    'cues',
    'issues',
    'metrics',
    'pace',
    'limitations',
  ]);
  assert.equal(report.schema, 'stagecue-session-v4');
  assert.equal(report.startedAt, session.startedAt);
  assert.equal(report.durationSeconds, 4.5);
  assert.deepEqual(report.segments, [
    { start: 0.5, end: 4.5, text: 'Hello everyone', valid: true, units: 2 },
  ]);
  assert.deepEqual(report.cues, session.cues);
  assert.deepEqual(report.issues, session.issues);
  assert.ok(!('liveIssues' in report), 'temporary candidates are not final feedback records');
  assert.deepEqual(report.metrics, session.metricHistory);
  assert.deepEqual(report.captions, []);
  assert.equal(report.pace.measure, 'speech-rate-including-pauses');
  assert.equal(report.pace.currentWindowSeconds, 8);
  assert.equal(report.pace.trendWindowSeconds, 30);
  assert.equal(report.pace.windowEnd, 'count-supported-audio-boundary');
  assert.equal(report.pace.fastWindowSeconds, 4);
  assert.equal(
    report.pace.summary.reliable,
    false,
    'final text without word times cannot supply an accurate average',
  );
  assert.ok(
    report.limitations.includes(
      'Missing word times remain null; token starts do not provide word ends',
    ),
  );
  assert.ok(!('audio' in report));
  assert.ok(!('video' in report));
});

test('export keeps latest script revision, original offsets and nullable timing independently of pace', () => {
  const session = createRehearsalState();
  const script = 'Opening. Today we share a simple idea with everyone.';
  resetRehearsalState(session, { language: 'english' }, script);
  session.reference.update({
    resultId: 's1',
    revision: 1,
    state: 'stable',
    text: 'Today we share a small idea with everyone',
    start: 1,
    end: 4,
  });
  session.reference.update({
    resultId: 's1',
    revision: 2,
    state: 'final',
    text: 'Today we share a simple idea with everyone',
    start: 1,
    end: 5,
  });
  const report = JSON.parse(JSON.stringify(sessionReport(session)));
  assert.equal(report.script.text, script);
  assert.deepEqual(report.script.scope, { start: 0, end: script.length });
  assert.equal(Object.hasOwn(report.script, 'mode'), false);
  assert.equal(report.scriptAlignments.length, 1);
  assert.equal(report.scriptAlignments[0].revision, 2);
  assert.deepEqual(report.scriptAlignments[0].issues, []);
  assert.ok(
    report.scriptAlignments[0].mappings.every(
      (mapping) => mapping.audio.start === null && mapping.audio.end === null,
    ),
  );
  assert.equal(report.scriptAlignments[0].mappings[0].script.start, 9);
  assert.equal(report.segments.length, 0, 'script alignment must not fill pace with script words');
  resetRehearsalState(session, { language: 'english' }, 'Another script.');
  assert.deepEqual(sessionReport(session).scriptAlignments, []);
  assert.equal(report.script.text, script, 'previous export remains the previous session script');
});

test('separate rehearsal sessions never share mutable tracking or feedback state', () => {
  const first = createRehearsalState();
  const second = createRehearsalState();
  first.cues.push({ id: 'time' });
  first.pace.add({ start: 0, end: 2, text: 'One idea', valid: true });
  first.policy.snooze(1);
  assert.deepEqual(second.cues, []);
  assert.deepEqual(second.pace.segments, []);
  assert.equal(second.policy.snoozedUntil, 0);
});
