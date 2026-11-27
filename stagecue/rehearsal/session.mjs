import { PaceTracker, PoseTracker } from './tracking.mjs';
import { CuePolicy } from './cues.mjs';
import { HeadCoach, ScriptGuide } from './coaching.mjs';
import { createDiagnostics } from './diagnostics.mjs';
import { StanceTracker } from './stance.mjs';
import { ExpressionCoach } from './expression.mjs';
import { AcousticCoach } from './acoustics.mjs';

// State for one rehearsal page. Device handles and DOM elements stay in the entry/view.
export function createRehearsalState() {
  return {
    phase: 'idle',
    generation: 0,
    startTime: null,
    endTime: 0,
    startedAt: null,
    pace: new PaceTracker(),
    pose: new PoseTracker(),
    stance: new StanceTracker(),
    stanceState: null,
    policy: new CuePolicy(),
    poseState: null,
    poseAt: 0,
    voiceActive: false,
    cues: [],
    currentCue: null,
    muted: false,
    settingsHistory: [],
    metricHistory: [],
    lastMetricAt: -1,
    finalizing: null,
    deviceStates: { camera: 'off', audio: 'off' },
    lateResultWarning: false,
    head: new HeadCoach(),
    headState: null,
    reference: new ScriptGuide(),
    emphasis: null,
    scriptName: '',
    issues: [],
    liveIssues: [],
    acoustics: new AcousticCoach(),
    acousticState: { status: 'off', remind: false },
    lastPoints: null,
    faceState: { status: 'off' },
    expression: new ExpressionCoach(),
    expressionState: { status: 'off' },
    faceFailed: false,
    localMode: false,
    sampleReplay: false,
    asrFailed: false,
    captionResults: new Map(),
    partialSegment: null,
    committedEnd: 0,
    diagnostics: createDiagnostics(),
  };
}

// Preserve the original per-round reset list: device lifecycle is coordinated by app.mjs.
export function resetRehearsalState(session, settings, script, prepared = {}) {
  session.startTime = null;
  session.endTime = 0;
  session.startedAt = null;
  session.sampleReplay = false;
  session.pace = new PaceTracker(settings.language);
  session.pose = new PoseTracker();
  session.stance.reset();
  session.stanceState = null;
  session.policy = new CuePolicy();
  session.poseState = null;
  session.poseAt = 0;
  session.cues = [];
  session.currentCue = null;
  session.muted = false;
  session.settingsHistory = [{ time: 0, ...settings }];
  session.metricHistory = [];
  session.lastMetricAt = -1;
  session.lateResultWarning = false;
  session.head = new HeadCoach();
  session.headState = null;
  session.issues = [];
  session.liveIssues = [];
  session.acoustics = new AcousticCoach();
  session.acousticState = { status: 'off', remind: false };
  session.reference = new ScriptGuide(script, settings.language);
  session.emphasis = prepared.emphasis || null;
  session.scriptName = prepared.name || '';
  session.faceFailed = false;
  session.lastPoints = null;
  session.faceState = { status: 'off' };
  session.expression = new ExpressionCoach();
  session.expressionState = { status: 'off' };
  session.voiceActive = false;
  session.asrFailed = false;
  session.captionResults = new Map();
  session.diagnostics = createDiagnostics();
}

// The session clock is in seconds; performance timestamps are milliseconds.
export function sessionTime(session, timestamp = performance.now()) {
  return session.startTime === null
    ? 0
    : ['finished', 'finishing'].includes(session.phase)
      ? session.endTime
      : (timestamp - session.startTime) / 1000;
}

export function sessionReport(session) {
  return {
    schema: 'stagecue-session-v4',
    ...(session.sampleReplay ? { source: 'sample-video' } : {}),
    startedAt: session.startedAt,
    durationSeconds: session.endTime,
    language: session.pace.language,
    settings: session.settingsHistory,
    segments: session.pace.segments,
    captions: [...session.captionResults.values()],
    script: { ...session.reference.describe(), name: session.scriptName },
    scriptAlignments: session.reference.snapshots(),
    emphasis: session.emphasis,
    voiceAnalysis: { rule: 'voice-variation-v2', evidenceRetentionSeconds: 120 },
    cues: session.cues,
    issues: session.issues,
    metrics: session.metricHistory,
    pace: {
      unit: 'words/minute',
      measure: 'speech-rate-including-pauses',
      counting: 'rehearsal-english-v1',
      currentWindowSeconds: 8,
      trendWindowSeconds: 30,
      windowEnd: 'count-supported-audio-boundary',
      fastWindowSeconds: 4,
      summary: session.pace.summary(),
    },
    limitations: [
      'ASR-derived rate and disfluency candidates; not manually verified',
      'Partial syllables may be omitted by ASR',
      'Script alignment compares words, not intended meaning or pronunciation',
      'Missing word times remain null; token starts do not provide word ends',
      'Temporal face variation from reliable video, independent of speech or microphone state; not emotion or speaking-intent assessment',
      'Voice variation uses local periodicity, envelope and rhythm estimates; not semantic emphasis or a speech-quality score',
      'No raw audio or video included',
    ],
  };
}
