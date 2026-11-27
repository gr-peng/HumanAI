import { $, format, createRehearsalView, createEmphasisView } from './view.mjs';
import { poseFeatures, paceExplanation } from './tracking.mjs';
import { stanceFeatures, stanceCues } from './stance.mjs';
import { clamp } from '../shared/math.mjs';
import { PoseInput, AudioInput, deviceError } from './sensors.mjs';
import { speechIssues } from '../shared/text.mjs';
import {
  captionCaseHints,
  captionDisplayText,
  renderMarkedText,
  alignmentLabel,
  scriptAudioLabel,
  renderScriptReview,
} from './transcript.mjs';
import { createScriptInput } from './script-input.mjs';
import { EmphasisCoach } from './emphasis.mjs';
import {
  createRehearsalState,
  resetRehearsalState,
  sessionTime,
  sessionReport,
} from './session.mjs';
import { FaceInput } from './face-input.mjs';
import { LocalSpeech } from './local-speech.mjs';
import { observe, diagnosticSnapshot, recordDiagnostics } from './diagnostics.mjs';
import { createDetectionView } from './detection-view.mjs';
import { acousticEvidence, VOICE_CUE } from './acoustics.mjs';
import { loadSpeechDemo, speechDemo } from '../shared/speech-demo.mjs';
import { createDemoPlayback } from './demo-playback.mjs';

const session = createRehearsalState();
let demoImport = null;
let demoPlayback = null;
const emphasis = new EmphasisCoach();
const emphasisView = createEmphasisView();
const scriptInput = createScriptInput({ onChange: prepareScript });
function publishEmphasis() {
  emphasisView.render(emphasis);
  // A late response can update its own round, including after stop, but never another script.
  if (session.emphasis?.scriptVersion === emphasis.version) session.emphasis = emphasis.report();
}
async function prepareScript({ text, analyze = true }) {
  if (text !== emphasis.text) {
    emphasis.cancel();
    publishEmphasis();
  }
  emphasis.reset(text, { analyze });
  publishEmphasis();
  if (!analyze) return;
  const pending = emphasis.request();
  publishEmphasis();
  await pending;
  publishEmphasis();
}

const demoScript = `Hello everyone. Today I want to share a simple idea: good technology should help people feel more confident.
Imagine you are preparing for a short presentation. You know your topic, but you sometimes speak too quickly or repeat a word.
Our tool gives you gentle feedback while you practice. It shows live captions, highlights possible mistakes, and reminds you to stand naturally.
After recording, you can review each suggestion and choose what to change. The goal is not a perfect performance. The goal is to help you express your own ideas clearly.
Thank you for listening.`;
const transcriptRows = new Map();
let confirmIssue = null,
  inspectedLiveIssue = null,
  partialRow = null,
  partialMarksEnabled = null,
  displayCaseHints = captionCaseHints(),
  displayWarningShown = false;
function clearPartial() {
  if (session.partialSegment) {
    const resultId = session.partialSegment.resultId || `fallback-${session.partialSegment.start}`;
    const snapshot = session.reference.snapshots().find((item) => item.resultId === resultId);
    if (snapshot && snapshot.state !== 'final') session.reference.retract(resultId);
  }
  partialRow?.remove();
  partialRow = null;
  partialMarksEnabled = null;
  session.partialSegment = null;
  session.liveIssues = [];
  if (inspectedLiveIssue) {
    $('issueDialog').close();
    inspectedLiveIssue = null;
    confirmIssue = null;
  }
  if ($('liveCaption').classList.contains('provisional')) {
    $('liveCaptionText').replaceChildren();
    $('liveCaption').hidden = true;
  }
  $('liveCaption').classList.remove('provisional');
  renderScriptStatus();
}
function updateScript(segment, final = false) {
  const resultId = segment.resultId || `fallback-${segment.start}`;
  const previous = session.reference.snapshots().find((item) => item.resultId === resultId);
  const snapshot = session.reference.update({
    ...segment,
    resultId,
    revision: segment.revision ?? (previous?.revision ?? 0) + 1,
    state: final ? 'final' : segment.state || 'partial',
    timingSource: segment.timingSource || 'captured-audio-segment',
  });
  renderScriptStatus();
  return snapshot;
}
function renderScriptStatus() {
  $('scriptReviewTitle').textContent =
    (session.phase === 'finished' ? '上一轮' : '本轮') +
    '讲稿与实际转写核对' +
    (session.scriptName ? ' · ' + session.scriptName : '');
  const latest = session.reference.snapshots().findLast((item) => item.transcriptText.trim());
  $('scriptAlignmentStatus').textContent = latest
    ? alignmentLabel(latest)
    : session.reference.describe().text.trim()
      ? '等待转写以定位讲稿'
      : '未使用讲稿';
}
function showPartial(segment) {
  if (!segment) {
    clearPartial();
    return;
  }
  if (
    !['starting', 'active'].includes(session.phase) ||
    segment.start < session.committedEnd - 0.001
  )
    return;
  session.partialSegment = segment;
  const alignment = updateScript(segment);
  if (!segment.text?.trim()) {
    clearPartial();
    return;
  }
  if (!partialRow) {
    partialRow = document.createElement('div');
    partialRow.className = 'transcript-line provisional';
    partialRow.append(document.createElement('time'), document.createElement('p'));
    $('transcript').append(partialRow);
  }
  renderPartial(segment, alignment);
  $('transcriptEmpty').hidden = true;
  $('transcript').scrollTop = $('transcript').scrollHeight;
}
const sameCandidate = (a, b) =>
  a.resultId === b.resultId &&
  a.type === b.type &&
  a.kind === b.kind &&
  a.start === b.start &&
  a.end === b.end &&
  a.quote === b.quote &&
  a.scriptStart === b.scriptStart &&
  a.scriptEnd === b.scriptEnd &&
  a.expected === b.expected;

function renderPartial(segment, alignment) {
  const displayedText = captionDisplayText(segment, displayCaseHints);
  const prefixLength = alignment.evidenceEnd || 0;
  const previous = session.liveIssues;
  partialMarksEnabled = settings().voice;
  session.liveIssues =
    partialMarksEnabled && prefixLength
      ? [
          ...speechIssues(segment.text.slice(0, prefixLength), settings().language),
          ...alignment.issues,
        ].map((issue) => {
          const candidate = {
            ...issue,
            resultId: alignment.resultId,
            revision: alignment.revision,
            provisional: true,
            evidenceState: 'stable',
            feedback: null,
          };
          // Observation age is separate from audio time. Appending new words must
          // not indefinitely renew an old candidate in the live coaching panel.
          candidate.observedAt =
            previous.find((old) => sameCandidate(old, candidate))?.observedAt ?? now();
          return candidate;
        })
      : [];
  if (inspectedLiveIssue) {
    const current = session.liveIssues.find((issue) => sameCandidate(issue, inspectedLiveIssue));
    if (current) inspectIssue(current);
    else {
      $('issueDialog').close();
      inspectedLiveIssue = null;
      confirmIssue = null;
    }
  }
  partialRow.firstChild.textContent = `${format(segment.start)} · ${prefixLength ? '部分稳定 · 候选可修订' : '临时'}`;
  const renderPartialText = (target) => {
    if (!prefixLength) {
      target.textContent = displayedText;
      return;
    }
    const stable = document.createElement('span');
    stable.className = 'caption-stable';
    renderMarkedText(
      stable,
      displayedText.slice(0, prefixLength),
      session.liveIssues,
      inspectIssue,
    );
    target.replaceChildren(stable, document.createTextNode(displayedText.slice(prefixLength)));
  };
  renderPartialText(partialRow.lastChild);
  $('liveCaption').dataset.segment = String(segment.start);
  $('liveCaption').classList.add('provisional');
  renderPartialText($('liveCaptionText'));
  $('liveCaption').hidden = false;
  drawOverlays();
}
const face = new FaceInput(
  $('cameraVideo'),
  (state) => {
    session.faceState = state;
    if (state.status === 'error') session.faceFailed = true;
  },
  { onObservation: observeInput },
);
const now = () => sessionTime(session);
function observeInput(event) {
  // LocalSpeech supplies ASR status; AudioInput still supplies local levels.
  if (event.kind === 'asr') return;
  observe(session.diagnostics, event, now());
}
const announce = (message) => {
  $('notice').textContent = message;
  $('notice').hidden = !message;
};
function settings() {
  return {
    captionProvider: 'streaming',
    language: 'english',
    unit: '词/分',
    minRate: Number($('minRate').value),
    maxRate: Number($('maxRate').value),
    duration: Number($('duration').value),
    cooldown: 3,
    pace: $('goalPace').checked,
    posture: $('goalPose').checked,
    timer: $('goalTime').checked,
    voice: $('goalVoice').checked,
    head: $('goalHead').checked,
    smile: $('goalSmile').checked,
    hasScript: !!scriptInput.text.trim(),
    showDetection: $('showDetections').checked,
  };
}
function markReady() {
  if (session.startTime === null) {
    session.startTime = performance.now();
    session.startedAt = new Date().toISOString();
  }
  if (session.phase === 'starting') $('sessionState').textContent = '设备连接中 · 已开始计时';
}
function status(kind, state, text) {
  session.deviceStates[kind] = state;
  const el = $(kind === 'camera' ? 'cameraStatus' : 'audioStatus');
  el.textContent =
    session.sampleReplay && state === 'active'
      ? kind === 'camera'
        ? '使用样片视频'
        : '使用样片音频'
      : text;
  el.classList.toggle('error', state === 'error');
  if (state === 'error') announce(text);
  if (kind === 'audio' && state === 'error' && !audio.active) {
    cancelLocalSpeech();
    session.asrFailed = true;
    session.lateResultWarning = true;
    $('asrBadge').textContent = '英文字幕已暂停';
  }
}
const camera = new PoseInput($('cameraVideo'), {
  now,
  onReady: markReady,
  onStatus: (s, t) => status('camera', s, t),
  onObservation: observeInput,
  onFrame: (points, t, aspect, world) => {
    session.poseState = session.pose.update(poseFeatures(points, aspect), t);
    session.stanceState = session.stance.update(stanceFeatures(points, aspect, world), t);
    session.poseAt = t;
    session.headState = session.head.update(points, t, aspect);
    session.lastPoints = points;
    drawPose(points);
    drawOverlays();
  },
});
const audio = new AudioInput({
  now,
  onObservation: observeInput,
  onReady: markReady,
  onStatus: (s, t) => status('audio', s, t),
  onLevel: ({ rms, voiceActive: speaking, speechDetected, start, end }) => {
    session.voiceActive = speaking;
    if (!audio.active) session.acoustics.reset();
    if (session.localMode && Number.isFinite(start) && Number.isFinite(end))
      session.pace.activity({ start, end, voiceActive: speechDetected ?? speaking });
    const amount = clamp(rms * 15, 0, 1);
    $('micLamp').style.background = audio.active ? '#6a974d' : '#9aaa9f';
    [...$('levelBars').children].forEach((bar, i) => {
      bar.style.height = `${4 + amount * (9 + Math.sin(i * 1.9) * 6)}px`;
      bar.style.background = amount > 0.05 ? '#6b914d' : '#b5c5ae';
    });
  },
  onSamples: (samples, position) => {
    session.acoustics.feed(samples, position);
    // Capture begins before ASR is ready. Keep the original microphone clock
    // for pace coverage, even when the first accepted ASR block arrives later.
    session.pace.progress({
      audioOrigin: position.audioOrigin,
      capturedEnd:
        position.audioOrigin + (position.startSample + samples.length) / position.sampleRate,
      processedEnd: Math.max(position.audioOrigin, session.pace.processedEnd),
    });
    if (session.localMode) localSpeech.feed(samples, position);
  },
  onResult: () => {},
});
const localSpeech = new LocalSpeech({
  onEvent: (event) => {
    if (event.displayText !== undefined)
      event = { ...event, displayText: captionDisplayText(event, displayCaseHints) };
    if (typeof event.displayWarning === 'string' && event.displayWarning && !displayWarningShown) {
      displayWarningShown = true;
      $('asrBadge').textContent = '字幕继续 · 大小写整理暂不可用';
      announce(event.displayWarning);
    }
    session.captionResults.set(event.resultId, event);
    session.pace.update(event, now());
    if (event.state === 'final') acceptSegment(event);
    else showPartial(event);
  },
  onStatus: (state, message) => {
    session.asrFailed = state === 'error';
    $('asrBadge').textContent = state === 'error' ? '英文字幕已暂停' : message;
    observe(
      session.diagnostics,
      { kind: 'asr', status: state, at: performance.now(), message },
      now(),
    );
    if (state === 'error') {
      session.lateResultWarning = true;
      clearPartial();
      announce(`${message} 请检查本机服务，结束本轮后重试。`);
    }
  },
  onObservation: (event) => observe(session.diagnostics, event, now()),
  onProgress: (progress) => session.pace.progress(progress),
  onGap: (segment) => {
    session.lateResultWarning = true;
    session.pace.invalidate(segment);
    if (segment.end > segment.start) acceptSegment(segment);
  },
});
function cancelLocalSpeech() {
  // Cancelling capture cannot leave an unfinished stable prefix in the average.
  const start = Math.max(session.committedEnd, session.pace.audioOrigin ?? 0);
  const end = session.pace.capturedEnd;
  if (end > start) {
    session.pace.invalidate({ start, end });
    session.lateResultWarning = true;
  }
  localSpeech.cancel();
}
const view = createRehearsalView({
  session,
  now,
  settings,
  camera,
  audio,
  recordSettings,
  onSettingsChange: render,
});
const { drawPose, drawOverlays } = view;
const renderDetection = createDetectionView(
  $('detectionRows'),
  $('detectionSummary'),
  $('exportDiagnostics'),
);

function acceptSegment(segment) {
  if (!['starting', 'active', 'finishing'].includes(session.phase)) return;
  if (!session.pace.add(segment)) return;
  const previousLiveIssues = session.liveIssues;
  const alignment = updateScript(segment, true);
  session.committedEnd = Math.max(session.committedEnd, segment.end);
  const newerPartial =
    session.partialSegment?.start >= segment.end - 0.001 ? session.partialSegment : null;
  if (!newerPartial) clearPartial();
  if (segment.valid === false) {
    session.lateResultWarning = true;
    announce('语音识别暂时跟不上收音。已跳过过期片段；数据不足时不会给出语速提醒。');
  }
  if (segment.text) {
    const displayedText = captionDisplayText(segment, displayCaseHints);
    const line = document.createElement('div');
    line.className = 'transcript-line';
    const time = document.createElement('time');
    time.textContent = format(segment.start);
    const text = document.createElement('p');
    const found = settings().voice
      ? [...speechIssues(segment.text, settings().language), ...alignment.issues].map((x) => {
          const issue = {
            ...x,
            time: segment.start,
            endTime: segment.end,
            feedback: null,
            resultId: alignment.resultId,
            revision: alignment.revision,
          };
          const live = previousLiveIssues.find((candidate) => sameCandidate(candidate, issue));
          if (live) issue.observedAt = live.observedAt;
          return issue;
        })
      : [];
    session.issues.push(...found);
    transcriptRows.set(alignment.resultId, { text, displayedText, found, segment });
    renderMarkedText(text, displayedText, found, inspectIssue);
    $('liveCaption').dataset.segment = String(segment.start);
    renderMarkedText($('liveCaptionText'), displayedText, found, inspectIssue);
    $('liveCaption').hidden = false;
    drawOverlays();
    line.append(time, text);
    $('transcript').insertBefore(line, partialRow);
    $('transcriptEmpty').hidden = true;
    $('transcript').scrollTop = $('transcript').scrollHeight;
    if (newerPartial) showPartial(newerPartial);
  }
}

function inspectIssue(issue) {
  inspectedLiveIssue = issue.provisional ? issue : null;
  const finished = session.phase === 'finished';
  for (const id of ['markIntentional', 'markAsrError', 'markSlip', 'resetIssue'])
    $(id).hidden = !finished;
  const snapshot = session.reference.snapshots().find((item) => item.resultId === issue.resultId);
  const mapping = snapshot?.mappings.find(
    (item) =>
      item.transcript && item.transcript.start <= issue.start && item.transcript.end > issue.start,
  );
  const original = Number.isFinite(issue.scriptStart)
    ? ` 讲稿原文「${session.reference.describe().text.slice(issue.scriptStart, issue.scriptEnd)}」。`
    : '';
  $('issueDetail').textContent =
    `${issue.quote ? `实际转写「${issue.quote}」：` : ''}${issue.message}。${original} ${scriptAudioLabel(issue.kind === 'omission' ? null : mapping?.audio)}；${scriptAudioLabel(snapshot?.segmentAudio)}。`;
  $('issueFeedbackState').textContent = finished
    ? `可选核对，仅记录这一处。当前：${{ intentional: '有意表达', 'asr-error': '识别错误', 'confirmed-slip': '已确认口误' }[issue.feedback] || '待核对'}。`
    : issue.provisional
      ? '稳定文字中的待核对候选，识别仍可修订；不是已确认口误，结束后可选核对。'
      : '请继续表达，结束后可选核对这一处；目前不是已确认口误。';
  confirmIssue = (feedback) => {
    if (session.phase !== 'finished' || !session.issues.includes(issue)) return;
    issue.feedback = feedback;
    const row = transcriptRows.get(issue.resultId);
    if (row) {
      renderMarkedText(row.text, row.displayedText, row.found, inspectIssue);
      if ($('liveCaption').dataset.segment === String(row.segment.start)) {
        renderMarkedText($('liveCaptionText'), row.displayedText, row.found, inspectIssue);
        drawOverlays();
      }
    }
    renderScriptReview($('scriptReview'), session.reference, session.issues, inspectIssue);
  };
  if (!$('issueDialog').open) $('issueDialog').showModal();
}

function voiceFeedback(p, t, s) {
  const extra = [];
  const a = (session.acousticState = session.acoustics.snapshot(
    t,
    s.voice && audio.active && ['starting', 'active'].includes(session.phase),
  ));
  $('paceAdvice').textContent = !s.pace
    ? '本轮关闭'
    : !p.reliable || !p.canCue
      ? paceExplanation(p)
      : p.rate > s.maxRate
        ? '已确认区间偏快'
        : p.rate < s.minRate
          ? '已确认区间偏慢'
          : '已确认区间在目标内';
  $('paceEvidence').textContent = p.reliable
    ? `第 ${p.windowStart.toFixed(1)}–${p.end.toFixed(1)} 秒约 ${p.rate} ${s.unit}（含停顿），数据落后 ${p.age.toFixed(1)} 秒；目标 ${s.minRate}–${s.maxRate}。`
    : paceExplanation(p);
  $('toneAdvice').textContent = !s.voice
    ? '本轮关闭'
    : {
        off: '等待收音',
        collecting: '正在观察声音变化',
        'low-variation': '近期声音变化较少',
        varied: '当前未达低变化条件',
        pause: '停顿中',
        soft: '轻声或信号偏弱',
        unavailable: '声音依据不足',
        stale: '声音依据已过期',
      }[a.status];
  $('toneEvidence').textContent = acousticEvidence(a);
  const recent = session.issues
    .filter((i) => i.type !== 'script' && t - (i.observedAt ?? i.endTime) <= 25 && !i.feedback)
    .concat(session.liveIssues.filter((i) => i.type !== 'script' && t - i.observedAt <= 25));
  $('flowAdvice').textContent = !s.voice
    ? '本轮关闭'
    : session.asrFailed
      ? '字幕不可用 · 暂无法判断'
      : recent.length
        ? `${recent.length} 处待核对`
        : '没有新的流畅度候选';
  $('flowEvidence').textContent = session.asrFailed
    ? '识别中断，暂不根据旧字幕判断新的重复或自我纠正。'
    : recent.length
      ? '红字为重复或犹豫待核对候选；稳定文字仍可修订，结束后可核对。'
      : '仅根据已识别文字；犹豫、重复或半截音节可能漏识别，请核对实际发言。';
  if (a.remind)
    extra.push({
      id: 'flat',
      type: 'voice',
      priority: 1,
      title: VOICE_CUE,
      ruleVersion: a.ruleVersion,
      evidenceStart: a.start,
      evidenceEnd: a.end,
      evidence: acousticEvidence(a),
    });
  if (audio.active && !session.asrFailed && s.voice && recent.length)
    extra.push({
      id: 'fluency',
      type: 'voice',
      priority: 1,
      title: '下一句，给自己一个短停顿',
      evidence: '字幕出现疑似重复或自我纠正；稳定文字仍可修订。先讲完，再核对候选片段。',
    });
  if (camera.active && s.head && session.headState?.tilted && t - session.poseAt < 1)
    extra.push({
      id: 'head',
      type: 'head',
      priority: 2,
      title: '头部回到自然位置',
      evidence: `相对本轮基线偏斜约 ${Math.round(Math.abs(session.headState.delta))}°，已持续 2 秒。`,
    });
  return extra;
}

function setPhase(value) {
  session.phase = value;
  view.renderPhase();
}

function releaseDemo() {
  demoPlayback?.close();
  demoPlayback = null;
}

async function start(playback = null) {
  if (!['idle', 'finished'].includes(session.phase)) return;
  if (scriptInput.text.length > 15000) {
    announce('讲稿超过15000字符，原文已保留；请缩短后再开始，不会自动截取或发送。');
    return;
  }
  const withVideo = !!playback || $('useCamera').checked;
  const withAudio = !!playback || $('useMic').checked;
  if (!withVideo && !withAudio) {
    announce('至少选择摄像头或麦克风，再开始练习。');
    return;
  }
  if (!playback && !navigator.mediaDevices?.getUserMedia) {
    announce('浏览器无法访问设备。请使用 Chrome / Edge 打开 http://127.0.0.1:8793 。');
    return;
  }
  session.localMode = withAudio;
  const epoch = ++session.generation;
  announce('');
  scriptInput.cancelImport();
  resetRehearsalState(session, settings(), scriptInput.text, {
    name: scriptInput.name,
    emphasis: emphasis.report(),
  });
  session.sampleReplay = !!playback;
  transcriptRows.clear();
  $('scriptReview').replaceChildren();
  $('scriptReviewPanel').hidden = true;
  $('issueDialog').close();
  confirmIssue = null;
  displayCaseHints = captionCaseHints(scriptInput.text);
  displayWarningShown = false;
  clearPartial();
  session.committedEnd = 0;
  $('history').replaceChildren();
  $('historyEmpty').hidden = false;
  $('cueCount').textContent = '0 条提醒';
  $('transcript').replaceChildren();
  $('transcriptEmpty').hidden = false;
  $('review').hidden = true;
  $('liveCaptionText').replaceChildren();
  $('liveCaption').hidden = true;
  $('emptyTitle').textContent = '正在为这次练习做准备';
  $('emptyText').textContent = '首次加载模型稍需片刻，请允许所选设备权限。';
  $('toggleCues').textContent = '暂停提醒';
  $('toggleCues').setAttribute('aria-pressed', 'false');
  setPhase('starting');
  $('scriptReviewPanel').hidden = !session.reference.describe().text.trim();
  $('scriptReviewPanel').open = true;
  // ASR has its own status/cancellation. Its preparation never gates capture
  // or turns a working microphone into a device error.
  if (session.localMode) localSpeech.prepare().catch(() => {});
  const jobs = [];
  for (const [kind, enabled, input] of [
    ['camera', withVideo, camera],
    ['audio', withAudio, audio],
  ]) {
    if (enabled)
      jobs.push(
        (async () => {
          if (epoch !== session.generation) return;
          await input.start('english', { transcribe: false, streamFor: playback?.stream });
          if (epoch === session.generation && (camera.active || audio.active)) setPhase('active');
        })().catch((error) => {
          if (epoch === session.generation && error.name !== 'AbortError')
            status(kind, 'error', deviceError(error, kind === 'camera' ? '摄像头' : '麦克风'));
        }),
      );
    else status(kind, 'off', '本轮未启用');
  }
  await Promise.allSettled(jobs);
  if (epoch !== session.generation) return;
  if (!camera.active && !audio.active) {
    render(); // Capture startup failures before device cleanup replaces their states.
    camera.stop();
    audio.cancel();
    cancelLocalSpeech();
    releaseDemo();
    setPhase('idle');
    $('emptyTitle').textContent = '设备尚未连接';
    $('emptyText').textContent = '查看连接状态中的原因，调整后再试一次。';
    return;
  }
  setPhase('active');
}

async function stop(message = '') {
  if (session.phase === 'finishing') return session.finalizing;
  if (!['starting', 'active'].includes(session.phase)) return;
  const wasStarting = session.phase === 'starting';
  session.generation++;
  session.endTime = now();
  demoPlayback?.pause();
  face.stop();
  camera.stop();
  if (wasStarting) {
    audio.cancel();
    cancelLocalSpeech();
    releaseDemo();
    setPhase('finished');
    finishReview();
    return;
  }
  setPhase('finishing');
  if (message) announce(message);
  session.finalizing = (async () => {
    const finished = await Promise.all([
      audio.finish(),
      session.localMode ? localSpeech.finish() : Promise.resolve({ incomplete: false }),
    ]).finally(releaseDemo);
    const incomplete = finished.some((result) => result?.incomplete);
    if (incomplete) {
      session.lateResultWarning = true;
      announce('设备已关闭。部分收音未完成转写，复盘仅包含已完成的片段。');
    }
    setPhase('finished');
    clearPartial();
    finishReview();
    session.finalizing = null;
  })();
  return session.finalizing;
}

function finishReview() {
  renderScriptStatus();
  status('camera', 'off', '已关闭');
  status('audio', 'off', '已关闭');
  view.renderReview();
  $('issueDialog').close();
  confirmIssue = null;
  $('scriptReviewPanel').hidden = !session.reference.describe().text.trim();
  renderScriptReview($('scriptReview'), session.reference, session.issues, inspectIssue);
  render();
}

function addCue(cue) {
  session.cues.push(cue);
  view.appendCue(cue);
}
function render() {
  const t = now(),
    s = settings(),
    p = session.pace.snapshot(session.phase === 'finishing' ? session.endTime : t),
    live = ['starting', 'active'].includes(session.phase);
  if (p.reason === 'unsupported' && s.captionProvider === 'streaming')
    p.reason = p.trendReason = 'collecting';
  if (session.asrFailed) {
    p.reliable = p.canCue = p.trendReliable = false;
    p.reason = p.trendReason = 'error';
    p.fast.reliable = p.fast.canCue = false;
    p.fast.reason = 'error';
    p.fast.evidenceState = 'unavailable';
  }
  if (partialRow && session.partialSegment && partialMarksEnabled !== s.voice) {
    const resultId = session.partialSegment.resultId || `fallback-${session.partialSegment.start}`;
    const alignment = session.reference.snapshots().find((item) => item.resultId === resultId);
    if (alignment) renderPartial(session.partialSegment, alignment);
  }
  const extraCandidates = voiceFeedback(p, t, s);
  const needsFace = s.smile || s.showDetection || s.pace || s.voice || !$('liveCaption').hidden;
  if (session.phase === 'active' && camera.active && needsFace && !session.faceFailed) face.start();
  else if ((!camera.active || !needsFace) && (face.model || face.loading)) face.stop();
  const validPose = camera.active && t - session.poseAt < 1 ? session.poseState : null;
  const stance = camera.active && t - session.poseAt < 0.5 ? session.stanceState : null;
  const stanceHint = stanceCues[stance?.cue];
  $('stanceStatus').textContent = !camera.active
    ? '站姿检测等待摄像头'
    : !s.posture
      ? '本轮站姿提醒已关闭'
      : !stance || stance.status === 'missing'
        ? '站姿暂不可判断 · 正面拍到肩、髋、膝和双脚'
        : stance.status === 'confirming'
          ? '正在确认站姿'
          : '全身关键点已跟踪';
  if (stanceHint && s.posture)
    extraCandidates.push({
      id: `stance-${stance.cue}`,
      type: 'posture',
      priority: 3,
      confirmed: true,
      ...stanceHint,
    });
  const validFace =
    camera.active &&
    session.faceState.status === 'active' &&
    performance.now() - session.faceState.at < 1000
      ? session.faceState
      : null;
  session.expressionState = session.expression.update(validFace, {
    at: performance.now(),
    enabled: s.smile && session.phase === 'active',
  });
  view.renderFaceStatus(s);
  view.renderMetrics(t, s, p, validPose);
  if (session.phase === 'active') {
    const events = session.policy.update({
      now: t,
      pace: audio.active ? p : null,
      pose: validPose,
      face: validFace ? { ...validFace, expression: session.expressionState } : null,
      voiceActive: session.voiceActive,
      settings: s,
      enabled: !session.muted,
      extraCandidates,
    });
    for (const cue of events) addCue(cue);
    if (t - session.lastMetricAt >= 1) {
      session.metricHistory.push({
        time: Math.round(t * 10) / 10,
        rate: p.reliable ? p.rate : null,
        rateCoverage: p.coverage,
        rateReason: p.reason,
        rateWindowStart: p.windowStart,
        rateWindowEnd: p.end,
        rateAge: p.age,
        processingLag: p.lag,
        canCue: p.canCue,
        canStart: p.canStart,
        trendRate: p.trendReliable ? p.trendRate : null,
        trendCoverage: p.trendCoverage,
        trendReason: p.trendReason,
        trendWindowStart: p.trendWindowStart,
        trendWindowEnd: p.trendEnd,
        trendAge: p.trendAge,
        fast: { ...p.fast, rate: p.fast.reliable ? p.fast.rate : null },
        acoustics: { ...session.acousticState },
        pose: validPose?.calibrated
          ? { range: validPose.range, sway: validPose.sway, upperOnly: validPose.upperOnly }
          : null,
        stance: stance?.features ? { ...stance.features, cue: stance.cue } : null,
      });
      session.lastMetricAt = t;
    }
  } else {
    session.policy.active = [];
    session.policy.decisions = [];
  }
  session.currentCue = session.policy.active[0] || null;
  const displayedStance = session.policy.active.find((cue) => cue.id.startsWith('stance-'));
  if (displayedStance) $('stanceStatus').textContent = displayedStance.title;
  const paceCue = session.policy.active.find((cue) => cue.type === 'pace');
  const paceWaiting = session.policy.decisions.find(
    (decision) => decision.type === 'pace' && decision.status === 'waiting',
  );
  const paceEnded = session.policy.decisions.find(
    (decision) =>
      decision.type === 'pace' &&
      ['recovered', 'expired', 'not-continued', 'direction-conflict'].includes(
        decision.evidenceState,
      ),
  );
  if (paceCue) {
    $('paceAdvice').textContent = paceCue.title;
    $('paceEvidence').textContent = paceCue.evidence;
  } else if (paceWaiting) {
    const waiting =
      paceWaiting.evidenceState === 'waiting-new-words' ? '等待后续语音确认' : '正在确认';
    $('paceAdvice').textContent =
      `${paceWaiting.id === 'fast' ? '近期偏快' : '已确认区间偏慢'} · ${waiting}`;
    $('paceEvidence').textContent = paceWaiting.evidence;
  } else if (paceEnded) {
    $('paceAdvice').textContent = {
      recovered: '近期未达偏快条件',
      expired: '近期语速依据已过期',
      'not-continued': '新增片段未继续偏快',
      'direction-conflict': '近期节奏不支持偏慢 · 暂不建议加快',
    }[paceEnded.evidenceState];
    $('paceEvidence').textContent = paceEnded.evidence || paceEnded.reason;
  }
  drawPose(session.lastPoints);
  drawOverlays();
  view.renderCueCard(t, live);
  const rows = diagnosticSnapshot({
    session,
    settings: s,
    pace: p,
    now: t,
    wallNow: performance.now(),
    cameraActive: camera.active,
    audioActive: audio.active,
    overlays: {
      head: !$('headCue').hidden,
      body: !$('idealPose').hasAttribute('hidden'),
      smile: !$('smileCue').hidden,
      pace: !$('paceCue').hidden,
      voice: !$('voiceCue').hidden || !$('toneCue').hidden,
      card: $('cueCard').classList.contains('has-cue') ? session.currentCue?.id : null,
    },
  });
  if (
    live ||
    (session.diagnostics.history.length && session.diagnostics.lastPhase !== session.phase)
  )
    recordDiagnostics(session.diagnostics, rows, t);
  session.diagnostics.lastPhase = session.phase;
  renderDetection(
    rows,
    session.diagnostics.history.length > 0 || session.diagnostics.failures.length > 0,
  );
  const failure = session.diagnostics.failures.at(-1);
  $('detectionFailure').hidden = !failure;
  $('detectionFailure').textContent = failure
    ? `本轮曾出现${{ pose: '身体检测', face: '面部检测', audio: '音频采集', asr: '字幕识别' }[failure.kind]}失败；详情保留在诊断记录中。`
    : '';
  // Keep the failing input in the trace before automatic stop clears device state.
  if (session.phase === 'active') {
    if (t >= 1800) stop('本轮已达到 30 分钟，已自动结束并释放设备。');
    else if (!camera.active && !audio.active) stop('设备连接已中断，本轮练习已结束。');
  }
}
function recordSettings() {
  if (['starting', 'active'].includes(session.phase))
    session.settingsHistory.push({ time: now(), ...settings() });
}
function handleStartError(error) {
  face.stop();
  camera.stop();
  audio.cancel();
  cancelLocalSpeech();
  releaseDemo();
  setPhase('idle');
  announce(error.message);
}
$('start').addEventListener('click', () => start().catch(handleStartError));
$('rehearsalDemo').addEventListener('click', async () => {
  if (demoImport || !['idle', 'finished'].includes(session.phase)) return;
  const controller = (demoImport = new AbortController());
  $('start').disabled = $('rehearsalDemo').disabled = true;
  announce('正在载入演示视频和讲稿…');
  try {
    const { clip, reference } = await loadSpeechDemo(controller.signal);
    if (controller.signal.aborted) return;
    demoPlayback = createDemoPlayback(clip, () => void stop());
    scriptInput.useDemo(reference, speechDemo.scriptName);
    await start(demoPlayback);
  } catch (error) {
    if (!controller.signal.aborted) {
      if (demoPlayback) handleStartError(error);
      else announce(error.message);
    }
  } finally {
    demoImport = null;
    $('start').disabled = $('rehearsalDemo').disabled = false;
  }
});
$('stop').addEventListener('click', () => stop());
$('recalibrate').addEventListener('click', () => {
  session.pose.reset();
  session.stance.reset();
  session.stanceState = null;
  session.head.reset();
  session.headState = null;
  session.poseState = null;
  announce('请自然保持姿势约 3 秒。移动摄像头或切换坐姿后，建议重新校准。');
});
$('snooze').addEventListener('click', () => {
  session.policy.snooze(now());
  render();
});
$('toggleCues').addEventListener('click', () => {
  session.muted = !session.muted;
  $('toggleCues').textContent = session.muted ? '恢复提醒' : '暂停提醒';
  $('toggleCues').setAttribute('aria-pressed', String(session.muted));
  session.settingsHistory.push({ time: now(), remindersMuted: session.muted });
  render();
});
$('showDetections').addEventListener('change', () => {
  session.faceFailed = false;
  if ($('showDetections').checked) $('detectionDetails').open = true;
  recordSettings();
  render();
});
$('exportDiagnostics').addEventListener('click', () => {
  const report = {
    schema: 'stagecue-diagnostics-v1',
    startedAt: session.startedAt,
    durationSeconds: now(),
    settings: session.settingsHistory,
    timebase: {
      time: 'session seconds',
      inputTimeSeconds: 'session seconds',
      resultAgeMs: 'milliseconds',
      inferenceMs: 'milliseconds',
    },
    history: session.diagnostics.history,
    failures: session.diagnostics.failures,
    droppedSamples: session.diagnostics.droppedSamples,
    limitations: [
      'Sampled observations and rule decisions, not recognition accuracy',
      'No raw audio, video, landmarks or transcript included',
      'ASR valid means processing completed, not transcript confidence',
    ],
  };
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }),
  );
  const a = document.createElement('a');
  a.href = url;
  a.download = `stagecue-diagnostics-${(session.startedAt || new Date().toISOString()).replace(/[:.]/g, '-')}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
for (const id of ['minRate', 'maxRate'])
  $(id).addEventListener('change', () => {
    const lo = Number($('minRate').value),
      hi = Number($('maxRate').value);
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo < 30 || hi > 600 || hi <= lo) {
      $('minRate').value = 110;
      $('maxRate').value = 160;
      announce('请填写 30–600 之间的范围，上限需要大于下限。已恢复初始范围，可重新设置。');
    }
    recordSettings();
    render();
  });
for (const id of [
  'goalPace',
  'goalPose',
  'goalTime',
  'goalVoice',
  'goalHead',
  'goalSmile',
  'duration',
])
  $(id).addEventListener('input', () => {
    if (id === 'goalPace' || id === 'goalSmile' || id === 'goalVoice') session.faceFailed = false;
    if (id === 'goalSmile') {
      session.expression.reset();
      session.expressionState = { status: 'off' };
    }
    if (id === 'goalVoice') session.acoustics.reset();
    recordSettings();
    render();
  });
$('help').addEventListener('click', () => $('helpDialog').showModal());
for (const id of ['closeHelp', 'gotIt'])
  $(id).addEventListener('click', () => $('helpDialog').close());
for (const [id, feedback] of [
  ['markIntentional', 'intentional'],
  ['markAsrError', 'asr-error'],
  ['markSlip', 'confirmed-slip'],
  ['resetIssue', null],
])
  $(id).onclick = () => {
    confirmIssue?.(feedback);
    confirmIssue = null;
    $('issueDialog').close();
  };
$('closeIssue').onclick = () => {
  $('issueDialog').close();
  confirmIssue = null;
  inspectedLiveIssue = null;
};
$('issueDialog').addEventListener('cancel', () => {
  inspectedLiveIssue = null;
  confirmIssue = null;
});
$('export').addEventListener('click', () => {
  const data = sessionReport(session);
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }),
  );
  const a = document.createElement('a');
  a.href = url;
  a.download = `stagecue-${(session.startedAt || new Date().toISOString()).replace(/[:.]/g, '-')}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden && ['starting', 'active'].includes(session.phase))
    stop('页面已进入后台，本轮已结束，摄像头和麦克风已关闭。');
});
addEventListener('pagehide', () => {
  demoImport?.abort();
  emphasis.cancel();
  scriptInput.cancelImport();
  session.generation++;
  face.stop();
  camera.stop();
  audio.cancel();
  cancelLocalSpeech();
  releaseDemo();
});
publishEmphasis();
setInterval(render, 250);
render();
fetch('/api/status')
  .then((r) => r.json())
  .then((s) => {
    const requiredMissing = s.missing.filter(
      (name) => name.includes('pose_landmarker') || name.includes('vision.mjs'),
    );
    if (requiredMissing.length) {
      announce(
        '本地视觉模型文件不完整。请运行 python stagecue/setup_models.py，或关闭摄像头使用英文字幕。',
      );
    }
  })
  .catch(() => announce('无法连接本机服务，请重新启动 StageCue。'));

$('loadDemoScript').onclick = () => {
  scriptInput.useDemo(demoScript, '一分钟英文演示稿');
  announce(
    '演示讲稿已载入。试着把 “a simple idea” 读成 “a small idea”，或把 “a short presentation” 读成 “a long presentation”，观察实时字幕的红字。',
  );
};
async function checkSpeechService() {
  if (!['idle', 'finished'].includes(session.phase)) return;
  try {
    const response = await fetch('/api/rehearsal/speech/status');
    const service = await response.json();
    if (!['idle', 'finished'].includes(session.phase)) return;
    $('asrBadge').textContent =
      service.state === 'ready'
        ? '增量字幕 · 临时结果可能修订'
        : service.state === 'error'
          ? `本机英文字幕不可用：${service.message}`
          : '正在加载本机英文字幕模型…';
    if (service.state === 'loading') setTimeout(checkSpeechService, 750);
  } catch {
    $('asrBadge').textContent = '无法连接本机英文字幕服务，请检查启动终端。';
  }
}
checkSpeechService();
