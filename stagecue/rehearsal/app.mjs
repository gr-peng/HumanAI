import { $, format, createRehearsalView } from './view.mjs';
import { poseFeatures, paceExplanation } from './tracking.mjs';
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
import {
  createRehearsalState,
  resetRehearsalState,
  sessionTime,
  sessionReport,
} from './session.mjs';
import { FaceInput } from './face-input.mjs';
import { BrowserSpeech } from './browser-speech.mjs';
import { LocalSpeech } from './local-speech.mjs';
import { observe, diagnosticSnapshot, recordDiagnostics } from './diagnostics.mjs';
import { createDetectionView } from './detection-view.mjs';

const session = createRehearsalState();
const scriptInput = createScriptInput();
const transcriptRows = new Map();
let confirmIssue = null,
  inspectedLiveIssue = null,
  partialRow = null,
  partialMarksEnabled = null,
  displayCaseHints = captionCaseHints(),
  displayWarningShown = false;
const demoScript = `Hello everyone. Today I want to share a simple idea: good technology should help people feel more confident.
Imagine you are preparing for a short presentation. You know your topic, but you sometimes speak too quickly or repeat a word.
Our tool gives you gentle feedback while you practice. It shows live captions, highlights possible mistakes, and reminds you to stand naturally.
After recording, you can review each suggestion and choose what to change. The goal is not a perfect performance. The goal is to help you express your own ideas clearly.
Thank you for listening.`;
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
    timingSource: session.browserMode
      ? 'browser-result-arrival'
      : segment.timingSource || 'captured-audio-segment',
  });
  renderScriptStatus();
  return snapshot;
}
function renderScriptStatus() {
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
  // Online recognition has its own status; AudioInput still supplies local levels.
  if (event.kind === 'asr' && (session.browserMode || session.localMode)) return;
  observe(session.diagnostics, event, now());
}
function observeBrowserResult(segment) {
  if (!segment) return;
  observe(
    session.diagnostics,
    {
      kind: 'asr',
      status: segment.valid === false ? 'error' : 'active',
      at: performance.now(),
      inferenceMs: null,
      measurements: { start: segment.start, end: segment.end, resultAt: performance.now() },
    },
    now(),
  );
}
const announce = (message) => {
  $('notice').textContent = message;
  $('notice').hidden = !message;
};
function settings() {
  return {
    captionProvider: $('captionProvider').value,
    language: 'english',
    unit: '词/分',
    minRate: Number($('minRate').value),
    maxRate: Number($('maxRate').value),
    duration: Number($('duration').value),
    cooldown: Number($('cooldown').value),
    pace: $('goalPace').checked,
    posture: $('goalPose').checked,
    timer: $('goalTime').checked,
    voice: $('goalVoice').checked,
    head: $('goalHead').checked,
    smile: $('goalSmile').checked,
    hasScript: !!$('referenceScript').value.trim(),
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
  el.textContent = text;
  el.classList.toggle('error', state === 'error');
  if (state === 'error') announce(text);
  if (kind === 'audio' && state === 'error' && session.browserMode && !audio.active)
    browserSpeech.cancel();
  if (kind === 'audio' && session.localMode) {
    if (state === 'error' && !audio.active) {
      cancelLocalSpeech();
      session.asrFailed = true;
      session.lateResultWarning = true;
    }
    return;
  }
  if (kind === 'audio' && session.browserMode) {
    $('asrBadge').textContent =
      state === 'error' ? '在线语音暂不可用' : '浏览器流式 · 在线语音服务';
    return;
  }
  if (kind === 'audio')
    $('asrBadge').textContent =
      state === 'transcribing'
        ? '增量识别 · 临时文字可能修订'
        : state === 'active'
          ? '约 1.2 秒采样 · 延迟取决于本机推理'
          : state === 'error'
            ? '语音检测已暂停'
            : '本机识别';
}
const camera = new PoseInput($('cameraVideo'), {
  now,
  onReady: markReady,
  onStatus: (s, t) => status('camera', s, t),
  onObservation: observeInput,
  onFrame: (points, t, aspect) => {
    session.poseState = session.pose.update(poseFeatures(points, aspect), t);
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
    if (session.localMode && Number.isFinite(start) && Number.isFinite(end))
      session.pace.activity({ start, end, voiceActive: speechDetected ?? speaking });
    const amount = clamp(rms * 15, 0, 1);
    $('micLamp').style.background = audio.active ? '#6a974d' : '#9aaa9f';
    [...$('levelBars').children].forEach((bar, i) => {
      bar.style.height = `${4 + amount * (9 + Math.sin(i * 1.9) * 6)}px`;
      bar.style.background = amount > 0.05 ? '#6b914d' : '#b5c5ae';
    });
  },
  onPartial: showPartial,
  onSamples: (samples, position) => {
    if (session.localMode) localSpeech.feed(samples, position);
  },
  onResult: (segment) => {
    if (segment.acoustics && segment.valid !== false) {
      session.voiceWindows.push({ ...segment.acoustics, start: segment.start, end: segment.end });
      session.voiceWindows = session.voiceWindows.slice(-3);
    }
    if (!session.browserMode && !session.localMode) acceptSegment(segment);
  },
});
const browserSpeech = new BrowserSpeech({
  now,
  onPartial: (segment) => {
    observeBrowserResult(segment);
    showPartial(segment);
  },
  onResult: (segment) => {
    observeBrowserResult(segment);
    acceptSegment(segment);
  },
  onStatus: (s, t) => {
    observe(
      session.diagnostics,
      { kind: 'asr', status: s, at: performance.now(), message: t },
      now(),
    );
    status('audio', s, t);
  },
});
const localSpeech = new LocalSpeech({
  onEvent: (event) => {
    if (event.displayText !== undefined)
      event = { ...event, displayText: captionDisplayText(event, displayCaseHints) };
    if (typeof event.displayWarning === 'string' && event.displayWarning && !displayWarningShown) {
      displayWarningShown = true;
      $('speechServiceStatus').textContent = event.displayWarning;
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
    $('speechServiceStatus').textContent = message;
    $('asrBadge').textContent = state === 'error' ? '英文字幕已暂停' : message;
    observe(
      session.diagnostics,
      { kind: 'asr', status: state, at: performance.now(), message },
      now(),
    );
    if (state === 'error') {
      session.lateResultWarning = true;
      clearPartial();
      announce(`${message} 可结束本轮后选择备用字幕；不会自动启用在线语音。`);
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
  const a = session.voiceWindows.at(-1),
    fresh = a && t - a.end <= 15,
    extra = [];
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
  const flat =
    fresh &&
    session.voiceWindows.length >= 2 &&
    session.voiceWindows
      .slice(-2)
      .every((v) => v.rangeSemitones !== null && v.rangeSemitones < 2 && v.voicedFrames >= 12);
  $('toneAdvice').textContent = !s.voice
    ? '本轮关闭'
    : !fresh || a.rangeSemitones === null
      ? '等待音高信号'
      : flat
        ? '音高变化较少'
        : '正在观察语调变化';
  $('toneEvidence').textContent =
    fresh && a.rangeSemitones !== null
      ? `最近片段音高变化约 ${a.rangeSemitones.toFixed(1)} 半音。${flat ? '连续两段变化较少。' : '不判断情绪或表达好坏。'}`
      : '需要足够清晰的人声；不会把安静当作语调问题。';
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
  if (audio.active && s.voice && flat)
    extra.push({
      id: 'flat',
      type: 'voice',
      priority: 1,
      title: '试着给关键词一点重音',
      evidence: '连续两个片段音高变化较少；若是有意平稳表达，可以忽略。',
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

async function start() {
  if (!['idle', 'finished'].includes(session.phase)) return;
  if (!$('useCamera').checked && !$('useMic').checked) {
    announce('至少选择摄像头或麦克风，再开始练习。');
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    announce('浏览器无法访问设备。请使用 Chrome / Edge 打开 http://127.0.0.1:8793 。');
    return;
  }
  session.browserMode = $('useMic').checked && settings().captionProvider === 'browser';
  session.localMode = $('useMic').checked && settings().captionProvider === 'streaming';
  if (session.browserMode && !$('onlineSpeechConsent').checked) {
    announce('请先勾选在线语音说明，或选择本地模式。');
    return;
  }
  if (session.browserMode && !browserSpeech.Recognition) {
    announce('当前浏览器不支持流式识别，请选择本地增量字幕。');
    return;
  }
  const epoch = ++session.generation;
  announce('');
  scriptInput.cancelImport();
  resetRehearsalState(session, settings(), $('referenceScript').value, scriptInput.options());
  transcriptRows.clear();
  $('scriptReview').replaceChildren();
  $('scriptReviewPanel').hidden = true;
  $('issueDialog').close();
  confirmIssue = null;
  displayCaseHints = captionCaseHints($('referenceScript').value);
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
  const jobs = [];
  for (const [kind, enabled, input] of [
    ['camera', $('useCamera').checked, camera],
    ['audio', $('useMic').checked, audio],
  ]) {
    if (enabled)
      jobs.push(
        (async () => {
          if (kind === 'audio' && session.localMode) await localSpeech.prepare();
          if (epoch !== session.generation) return;
          await input.start('english', { transcribe: !session.browserMode && !session.localMode });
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
    setPhase('idle');
    $('emptyTitle').textContent = '设备尚未连接';
    $('emptyText').textContent = '查看连接状态中的原因，调整后再试一次。';
    return;
  }
  if (session.browserMode && audio.active) {
    try {
      browserSpeech.start(settings().language);
    } catch (error) {
      status('audio', 'error', error.message);
    }
  }
  setPhase('active');
}

async function stop(message = '') {
  if (session.phase === 'finishing') return session.finalizing;
  if (!['starting', 'active'].includes(session.phase)) return;
  const wasStarting = session.phase === 'starting';
  session.generation++;
  session.endTime = now();
  face.stop();
  camera.stop();
  if (wasStarting) {
    browserSpeech.cancel();
    audio.cancel();
    cancelLocalSpeech();
    setPhase('finished');
    finishReview();
    return;
  }
  setPhase('finishing');
  if (message) announce(message);
  session.finalizing = (async () => {
    const finished = await Promise.all([
      audio.finish(),
      browserSpeech.finish(),
      session.localMode ? localSpeech.finish() : Promise.resolve({ incomplete: false }),
    ]);
    const incomplete = finished.some((result) => result?.incomplete);
    if (incomplete) {
      session.lateResultWarning = true;
      announce('设备已关闭。最后一段识别等待超时，复盘仅包含已完成的片段。');
    }
    setPhase('finished');
    clearPartial();
    finishReview();
    session.finalizing = null;
  })();
  return session.finalizing;
}

function finishReview() {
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
  const needsFace = s.smile || s.showDetection || s.pace || !$('liveCaption').hidden;
  if (session.phase === 'active' && camera.active && needsFace && !session.faceFailed) face.start();
  else if ((!camera.active || !needsFace) && (face.model || face.loading)) face.stop();
  view.renderFaceStatus(s);
  const validPose = camera.active && t - session.poseAt < 1 ? session.poseState : null;
  const validFace =
    camera.active &&
    session.faceState.status === 'active' &&
    performance.now() - session.faceState.at < 1000
      ? session.faceState
      : null;
  view.renderMetrics(t, s, p, validPose);
  if (session.phase === 'active') {
    const events = session.policy.update({
      now: t,
      pace: audio.active ? p : null,
      pose: validPose,
      face: validFace,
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
        pose: validPose?.calibrated
          ? { range: validPose.range, sway: validPose.sway, upperOnly: validPose.upperOnly }
          : null,
      });
      session.lastMetricAt = t;
    }
  } else {
    session.policy.active = [];
    session.policy.decisions = [];
  }
  session.currentCue = session.policy.active[0] || null;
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
      voice: !$('voiceCue').hidden,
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
    ? `本轮最近故障 · ${format(failure.time)} ${{ pose: '身体输入', face: '面部输入', audio: '音频输入', asr: '字幕引擎' }[failure.kind]}：${failure.message}。当前输入状态见下方。`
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
$('start').addEventListener('click', () =>
  start().catch((error) => {
    face.stop();
    camera.stop();
    browserSpeech.cancel();
    audio.cancel();
    cancelLocalSpeech();
    setPhase('idle');
    announce(error.message);
  }),
);
$('stop').addEventListener('click', () => stop());
$('recalibrate').addEventListener('click', () => {
  session.pose.reset();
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
  'cooldown',
  'duration',
])
  $(id).addEventListener('input', () => {
    if (id === 'goalPace' || id === 'goalSmile') session.faceFailed = false;
    if (id === 'goalSmile') {
      face.neutralSince = null;
      session.faceState.remind = false;
    }
    $('cooldownLabel').textContent = `${$('cooldown').value} 秒`;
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
  scriptInput.cancelImport();
  session.generation++;
  face.stop();
  camera.stop();
  browserSpeech.cancel();
  audio.cancel();
  cancelLocalSpeech();
});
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
  scriptInput.setText(demoScript);
  $('language').value = 'english';
  announce('讲稿已填入。可把 simple 读成 small，或说 I I want，观察稳定文字中的实时待核对候选。');
};
function captionPrivacy() {
  const online = $('captionProvider').value === 'browser';
  $('onlineSpeechNotice').hidden = !online;
  $('speechServiceStatus').hidden = $('captionProvider').value !== 'streaming';
  $('livePrivacyBadge').textContent = online ? '在线语音可选 · 画面本地' : '本机处理';
  $('livePrivacyText').textContent = online
    ? '开启在线字幕后，麦克风音频由浏览器语音服务处理。画面仍在本机。'
    : '音视频只在本机内存处理。结束练习后释放设备。';
  if (['idle', 'finished'].includes(session.phase))
    $('emptyText').textContent = online
      ? '浏览器流式识别需联网；开始前请阅读并勾选在线语音说明。'
      : '开启摄像头与麦克风开始练习，画面与声音不会上传，也不会自动保存。';
}
$('captionProvider').onchange = captionPrivacy;
captionPrivacy();
async function checkSpeechService() {
  if (!['idle', 'finished'].includes(session.phase) || $('captionProvider').value !== 'streaming')
    return;
  try {
    const response = await fetch('/api/rehearsal/speech/status');
    const service = await response.json();
    if (!['idle', 'finished'].includes(session.phase)) return;
    $('speechServiceStatus').textContent =
      service.state === 'ready'
        ? '本机英文字幕已就绪 · 临时文字会修订，稳定部分仍需核对'
        : service.state === 'error'
          ? `本机英文字幕不可用：${service.message}。可选择备用字幕。`
          : '正在加载本机英文字幕模型…';
    if (service.state === 'loading') setTimeout(checkSpeechService, 750);
  } catch {
    $('speechServiceStatus').textContent =
      '无法连接本机英文字幕服务，请检查启动终端或选择备用字幕。';
  }
}
checkSpeechService();
