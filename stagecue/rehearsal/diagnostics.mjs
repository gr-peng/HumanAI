import { paceExplanation } from './tracking.mjs';

// Read-only explanations of the existing rules. This module does not schedule cues.
const detectionLabels = {
  off: '未开启',
  loading: '加载中',
  error: '检测失败',
  missing: '质量不足',
  stale: '结果已过期',
  calibrating: '校准中',
  collecting: '积累数据中',
  tracked: '已检测',
};
const ruleLabels = {
  off: '提醒未开启',
  unavailable: '暂无法判断',
  unmet: '条件未满足',
  waiting: '等待提醒',
  cooldown: '冷却中',
  muted: '已暂停',
  snoozed: '已延后',
  priority: '等待优先级',
  suppressed: '显示条件未满足',
  displayed: '正在提示',
  monitoring: '仅观测',
};
const scalarValues = (values = {}) =>
  Object.fromEntries(
    Object.entries(values).filter(
      ([, value]) =>
        value === null ||
        typeof value === 'boolean' ||
        (typeof value === 'number' && Number.isFinite(value)),
    ),
  );

export function createDiagnostics() {
  return {
    inputs: {},
    history: [],
    failures: [],
    lastSampleAt: -Infinity,
    lastSignature: '',
    droppedSamples: 0,
  };
}

export function observe(diagnostics, event, sessionSeconds) {
  if (!['pose', 'face', 'audio', 'asr'].includes(event?.kind)) return;
  const previous = diagnostics.inputs[event.kind];
  const measurements = scalarValues(event.measurements);
  const message =
    event.status === 'error' && typeof event.message === 'string'
      ? event.message.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 400)
      : null;
  if (event.status === 'error') {
    diagnostics.failures.push({
      time: sessionSeconds,
      kind: event.kind,
      message: message || '未提供错误详情',
    });
    if (diagnostics.failures.length > 100) diagnostics.failures.shift();
  }
  if (event.kind === 'asr' && !['off', 'loading'].includes(event.status)) {
    // A browser status callback and local queue updates are not new ASR results.
    // Carry only the last result metadata across status-only callbacks.
    if (!Object.hasOwn(measurements, 'resultAt')) {
      for (const key of ['resultAt', 'resultStart', 'resultEnd'])
        if (Object.hasOwn(previous?.measurements || {}, key))
          measurements[key] = previous.measurements[key];
    } else if (Number.isFinite(measurements.resultAt)) {
      measurements.resultStart ??= measurements.start ?? null;
      measurements.resultEnd ??= measurements.end ?? null;
    }
  }
  diagnostics.inputs[event.kind] = {
    kind: event.kind,
    status: event.status,
    at: event.at,
    sessionTime: sessionSeconds,
    inferenceMs: event.inferenceMs ?? null,
    measurements,
    message,
    // Latest landmarks exist only in memory for drawing, never in history.
    points: event.points || null,
    poseConnections: event.poseConnections || [],
  };
}

export function diagnosticSnapshot({
  session,
  settings,
  pace,
  now,
  wallNow = performance.now(),
  cameraActive,
  audioActive,
  overlays = {},
}) {
  const inputs = session.diagnostics?.inputs || {};
  const live = ['starting', 'active'].includes(session.phase);
  const age = (input) => {
    const at = input?.kind === 'asr' ? input.measurements.resultAt : input?.at;
    return Number.isFinite(at) ? Math.max(0, wallNow - at) : null;
  };
  const inputState = (input, active, deviceState, visual = false) => {
    if (!live) return 'off';
    if (input?.status === 'error' || deviceState === 'error') return 'error';
    if (input?.status === 'loading' || deviceState === 'loading') return 'loading';
    if (!active || input?.status === 'off') return 'off';
    if (!input) return 'collecting';
    if (visual && age(input) >= 1000) return 'stale';
    return input.status === 'missing' ? 'missing' : 'tracked';
  };
  const cameraState = inputState(inputs.pose, cameraActive, session.deviceStates.camera, true);
  const soundState = inputState(inputs.audio, audioActive, session.deviceStates.audio);
  const pose = session.poseState,
    head = session.headState,
    face = session.faceState;
  const poseDetection =
    cameraState !== 'tracked'
      ? cameraState
      : !pose?.valid
        ? 'missing'
        : !pose.calibrated
          ? 'calibrating'
          : 'tracked';
  const headDetection =
    cameraState !== 'tracked'
      ? cameraState
      : !head
        ? 'missing'
        : !head.ready
          ? 'calibrating'
          : 'tracked';
  const faceDetection =
    !settings.smile && !settings.showDetection && !settings.pace && !settings.voice && !inputs.face
      ? 'off'
      : inputState(inputs.face, cameraActive, null, true);
  const current = session.currentCue;
  const cardVisible =
    session.phase === 'active' &&
    current &&
    session.policy.active.some((cue) => cue.id === current.id) &&
    !session.muted &&
    now >= session.policy.snoozedUntil;
  const cardId = Object.hasOwn(overlays, 'card') ? overlays.card : cardVisible ? current.id : null;
  const row = (id, label, input, detection, goal, measurements, ids, reason, overlay = false) => {
    const decisions = (session.policy.decisions || []).filter((item) => ids.includes(item.id));
    const decision = decisions.find((item) => item.status === 'displayed') || decisions[0];
    let rule = 'unmet';
    const displayed = !!(overlay || ids.includes(cardId));
    if (!goal || session.phase !== 'active') {
      rule = 'off';
      reason = !goal
        ? displayed
          ? '本轮已关闭这类提醒；此前的提示仍在显示，等待本次展示结束'
          : '本轮未开启这类提醒；检测可单独查看'
        : displayed
          ? '当前未处于练习阶段；此前的提示仍在画面上'
          : '当前未处于练习阶段';
    } else if (displayed) {
      rule = 'displayed';
      reason = overlay ? '画面叠加提示正在显示' : '提醒卡正在显示';
    } else if (!['tracked', 'collecting'].includes(detection)) {
      rule = 'unavailable';
      reason =
        detection === 'calibrating'
          ? '自然保持姿态，等待个人基线建立'
          : detection === 'stale'
            ? '最新观测已过期，暂停规则判断'
            : detection === 'loading'
              ? '等待模型或设备加载'
              : detection === 'error'
                ? `检测失败：${input?.message || '查看连接状态后重试'}`
                : detection === 'off'
                  ? '所需输入未开启'
                  : '输入不足或关键点不清晰，暂无法判断';
    } else if (decision) {
      rule = decision.status === 'displayed' ? 'suppressed' : decision.status;
      reason =
        decision.status === 'displayed' ? '调度已发送；当前画面未显示该提醒' : decision.reason;
    }
    return {
      id,
      label,
      detection,
      detectionLabel: detectionLabels[detection],
      rule,
      ruleLabel: ruleLabels[rule],
      reason,
      displayed,
      inputTimeSeconds: detection === 'off' ? null : (input?.sessionTime ?? null),
      resultAgeMs: detection === 'off' ? null : age(input),
      inferenceMs: detection === 'off' ? null : (input?.inferenceMs ?? null),
      measurements: detection === 'off' ? {} : scalarValues(measurements),
      candidates: decisions.map(
        ({ id, status, reason, ageSeconds, evidenceState, confirmation }) => ({
          id,
          status,
          reason,
          ageSeconds,
          ...(evidenceState ? { evidenceState } : {}),
          ...(confirmation ? { confirmation } : {}),
        }),
      ),
    };
  };
  const rows = [
    row(
      'pose',
      '身体',
      inputs.pose,
      poseDetection,
      settings.posture,
      {
        ...pose,
        sourceWidth: inputs.pose?.measurements.sourceWidth,
        sourceHeight: inputs.pose?.measurements.sourceHeight,
        landmarkCount: inputs.pose?.measurements.landmarkCount,
        shoulderVisibility: inputs.pose?.points
          ? Math.min(
              inputs.pose.points[11]?.visibility ?? 0,
              inputs.pose.points[12]?.visibility ?? 0,
            )
          : null,
        shoulderRangeLimit: 0.42,
        requiredReversals: 2,
        requiredSpanSeconds: 4,
        overlayCondition: !!(pose?.calibrated && (pose.sway || pose.lean > 12)),
      },
      ['sway', 'lean'],
      '现有晃动规则需要轨迹至少 4 秒、幅度大于 42% 肩宽且至少两次转向',
      overlays.body,
    ),
    row(
      'head',
      '头部',
      inputs.pose,
      headDetection,
      settings.head,
      {
        deltaDegrees: head?.delta ?? null,
        limitDegrees: 12,
        requiredSeconds: 2,
        tilted: head?.tilted ?? false,
        keypointVisibility: inputs.pose?.points
          ? Math.min(...[2, 5, 11, 12].map((index) => inputs.pose.points[index]?.visibility ?? 0))
          : null,
      },
      ['head'],
      '相对头位偏斜需超过 12° 并持续 2 秒',
      overlays.head,
    ),
    row(
      'face',
      '面部',
      inputs.face,
      faceDetection,
      settings.smile,
      {
        ...inputs.face?.measurements,
        smile: face?.smile ?? null,
        ...session.expressionState?.measurements,
        remind: !!session.expressionState?.remind,
        lowVariationMs: session.expressionState?.lowVariationMs ?? 0,
      },
      ['smile'],
      session.expressionState?.reason || '等待可靠面部与表情变化证据',
      overlays.smile,
    ),
  ];
  const faceRow = rows.find((item) => item.id === 'face');
  if (
    settings.smile &&
    session.phase === 'active' &&
    faceRow.detection === 'tracked' &&
    !faceRow.displayed &&
    !faceRow.candidates.length &&
    !['varied', 'low-variation'].includes(session.expressionState?.status)
  ) {
    faceRow.rule = 'unavailable';
    faceRow.ruleLabel = ruleLabels.unavailable;
    faceRow.reason = session.expressionState?.reason || '等待可靠面部与表情变化证据';
    faceRow.expressionStatus = session.expressionState?.status || 'collecting';
  }
  const paceDetection = session.asrFailed
    ? 'error'
    : soundState !== 'tracked'
      ? soundState
      : pace?.reliable || pace?.fast?.reliable
        ? 'tracked'
        : pace?.reason === 'backlog'
          ? 'stale'
          : ['gap', 'missing-timestamps', 'unsupported'].includes(pace?.reason)
            ? 'missing'
            : 'collecting';
  const fastRule =
    pace?.fast?.evidenceState === 'waiting-new-words'
      ? '等待下一批稳定词，保留已有偏快状态，不新建或首次显示'
      : pace?.fast?.canCue
        ? '近期2–4秒稳定词及末尾节奏，首次显示须新增稳定词区间继续偏快'
        : paceExplanation(pace?.fast);
  rows.push(
    row(
      'pace',
      '语速',
      inputs.asr,
      paceDetection,
      settings.pace,
      {
        rate: pace?.rate ?? null,
        durationSeconds: pace?.duration ?? 0,
        coverage: pace?.coverage ?? 0,
        lagSeconds: pace?.lag ?? null,
        ageSeconds: pace?.age ?? null,
        windowStart: pace?.windowStart ?? null,
        windowEnd: pace?.end ?? null,
        reason: pace?.reason ?? null,
        reliable: !!pace?.reliable,
        canCue: !!pace?.canCue,
        currentCanStart: !!pace?.canStart,
        trendRate: pace?.trendRate ?? null,
        trendReliable: !!pace?.trendReliable,
        trendWindowStart: pace?.trendWindowStart ?? null,
        trendWindowEnd: pace?.trendEnd ?? null,
        trendAgeSeconds: pace?.trendAge ?? null,
        fastRate: pace?.fast?.rate ?? null,
        fastTailRate: pace?.fast?.tailRate ?? null,
        fastReliable: !!pace?.fast?.reliable,
        fastCanCue: !!pace?.fast?.canCue,
        fastCanStart: !!pace?.fast?.canStart,
        fastWordCount: pace?.fast?.wordCount ?? null,
        fastReason: pace?.fast?.reason ?? null,
        fastWindowStart: pace?.fast?.windowStart ?? null,
        fastWindowEnd: pace?.fast?.end ?? null,
        fastAgeSeconds: pace?.fast?.age ?? null,
        fastUpdateAgeSeconds: pace?.fast?.updateAge ?? null,
        fastEvidenceState: pace?.fast?.evidenceState ?? null,
        minRate: settings.minRate,
        maxRate: settings.maxRate,
        voiceActive: session.voiceActive,
      },
      ['fast', 'slow'],
      `偏快：${fastRule}；偏慢：${pace?.canCue ? '已确认8秒含停顿语速，至少2秒新增稳定词区间继续偏慢；近期恢复则撤下' : paceExplanation(pace)}。两类首次显示均要求当前RMS发声；音频证据年龄、距新增词到达时间与处理积压分别记录。`,
      overlays.pace,
    ),
  );
  const voice = session.acousticState;
  const recentIssues = session.issues.filter(
    (issue) => now - issue.endTime <= 25 && !issue.feedback,
  ).length;
  const voiceDetection =
    soundState !== 'tracked'
      ? soundState
      : recentIssues
        ? 'tracked'
        : !voice || ['off', 'collecting'].includes(voice.status)
          ? 'collecting'
          : voice.status === 'stale'
            ? 'stale'
            : ['unavailable', 'soft', 'pause'].includes(voice.status)
              ? 'missing'
              : 'tracked';
  rows.push(
    row(
      'voice',
      '语调与流畅度',
      inputs.audio,
      voiceDetection,
      settings.voice,
      {
        ...inputs.audio?.measurements,
        rangeSemitones: voice?.pitchRange ?? null,
        levelRangeDb: voice?.levelRange ?? null,
        rhythmCv: voice?.rhythmCv ?? null,
        voicedSeconds: voice?.voicedSeconds ?? 0,
        coverage: voice?.coverage ?? null,
        analyzedSeconds: voice?.analyzedSeconds ?? 0,
        silenceSeconds: voice?.silenceSeconds ?? 0,
        speechSeconds: voice?.speechSeconds ?? 0,
        confirmationSeconds: voice?.confirmationSeconds ?? 0,
        changeSeconds: voice?.changeSeconds ?? 0,
        acousticEndSeconds: voice?.end ?? null,
        recentIssues,
      },
      ['flat', 'fluency'],
      voice?.reason || '等待连续声学依据；流畅度候选依赖已识别文字',
      overlays.voice,
    ),
  );
  const voiceRow = rows.find((item) => item.id === 'voice');
  voiceRow.acousticStatus = voice?.status ?? 'collecting';
  voiceRow.acousticResetReason = voice?.resetReason ?? null;
  voiceRow.acousticBlockedReasons = [...(voice?.blockedReasons ?? [])];
  if (
    settings.voice &&
    session.phase === 'active' &&
    voice &&
    !voiceRow.displayed &&
    !voiceRow.candidates.length &&
    ['collecting', 'soft', 'pause', 'unavailable', 'stale'].includes(voice.status)
  ) {
    voiceRow.rule = 'unavailable';
    voiceRow.ruleLabel = ruleLabels.unavailable;
    voiceRow.reason = voice.reason;
  }
  let asrDetection = inputState(inputs.asr, audioActive, session.deviceStates.audio);
  if (asrDetection === 'tracked' && age(inputs.asr) === null) asrDetection = 'collecting';
  const { resultAt, ...asrMeasurements } = inputs.asr?.measurements || {};
  asrMeasurements.resultTimeSeconds = Number.isFinite(resultAt)
    ? Math.max(0, inputs.asr.sessionTime - (inputs.asr.at - resultAt) / 1000)
    : null;
  rows.push(
    row(
      'asr',
      '字幕引擎',
      inputs.asr,
      asrDetection,
      false,
      { ...asrMeasurements, browserMode: session.browserMode },
      [],
      '',
    ),
  );
  rows.at(-1).rule = 'monitoring';
  rows.at(-1).ruleLabel = ruleLabels.monitoring;
  rows.at(-1).reason = session.browserMode
    ? '浏览器在线识别；结果到达时间不是声学词时间'
    : '本机整段请求协议；队列和推理耗时不等于文字准确率';
  return rows;
}

// Store at most one periodic sample/second plus state transitions, bounded in memory.
export function recordDiagnostics(diagnostics, rows, time) {
  const signature = JSON.stringify(
    rows.map(({ id, detection, rule, displayed }) => [id, detection, rule, displayed]),
  );
  if (time - diagnostics.lastSampleAt < 1 && signature === diagnostics.lastSignature) return;
  diagnostics.lastSampleAt = time;
  diagnostics.lastSignature = signature;
  diagnostics.history.push({
    time,
    modules: rows.map((row) => ({
      ...row,
      measurements: { ...row.measurements },
      candidates: row.candidates.map((candidate) => ({ ...candidate })),
    })),
  });
  if (diagnostics.history.length > 3600) {
    const excess = diagnostics.history.length - 3600;
    diagnostics.history.splice(0, excess);
    diagnostics.droppedSamples += excess;
  }
}
