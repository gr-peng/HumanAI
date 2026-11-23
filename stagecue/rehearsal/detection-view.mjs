// Model points are normalized to the unmirrored source frame. Use that same
// intrinsic size for the overlay; shared CSS applies contain + mirror exactly
// once to BOTH video and canvas. No layout/DPR/letterbox offsets enter the points.
export function drawDetections(
  canvas,
  video,
  { posePoints, poseConnections = [], facePoints, faceConnections = [] },
) {
  const width = video.videoWidth,
    height = video.videoHeight;
  if (width > 0 && height > 0 && (canvas.width !== width || canvas.height !== height)) {
    canvas.width = width;
    canvas.height = height;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (!(width > 0 && height > 0)) return;
  const finite = (p) =>
    p &&
    Number.isFinite(p.x) &&
    Number.isFinite(p.y) &&
    p.x >= 0 &&
    p.x <= 1 &&
    p.y >= 0 &&
    p.y <= 1;
  const bodyGood = (p) => finite(p) && (p.visibility ?? 0) >= 0.65;
  function lines(points, edges, good, color, radius, lineWidth) {
    if (!points) return;
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = lineWidth;
    for (const { start: a, end: b } of edges) {
      if (!good(points[a]) || !good(points[b])) continue;
      ctx.beginPath();
      ctx.moveTo(points[a].x * width, points[a].y * height);
      ctx.lineTo(points[b].x * width, points[b].y * height);
      ctx.stroke();
    }
    // Draw ALL valid points, including iris centers and any unconnected nodes.
    for (const point of points) {
      if (!good(point)) continue;
      ctx.beginPath();
      ctx.arc(point.x * width, point.y * height, radius, 0, 2 * Math.PI);
      ctx.fill();
    }
  }
  lines(posePoints, poseConnections, bodyGood, '#bdec9b', 2.5, 1.5);
  // FaceLandmarker does not provide usable per-point visibility scores.
  // Thin standard mesh edges keep the complete face graph readable.
  lines(facePoints, faceConnections, finite, '#8dddfb', 1, 0.35);
}

// Presentation only: keep detailed measurements and rule reasons in diagnostics.
// Missing evidence takes precedence over a rule that has not fired.
export function detectionPresentation(row) {
  const pendingReason = {
    pose: '等待清晰的身体关键点。',
    head: '等待清晰的头部关键点。',
    face: '等待清晰的面部关键点。',
    pace: '等待足够的稳定转写及可用时间。',
    voice: '等待足够的清晰人声。',
    asr: '等待语音转写。',
  }[row.id];
  const input = {
    off: ['未开启', ''],
    loading: ['加载中', '正在准备检测。'],
    error: ['检测失败', '请查看设备或字幕服务状态。'],
    missing: ['暂无法判断', pendingReason],
    stale: ['暂无法判断', '最新检测结果已过期，等待更新。'],
    calibrating: ['校准中', '请保持自然姿态，等待基线建立。'],
    collecting: ['数据不足', pendingReason],
  }[row.detection];
  if (input) return { state: input[0], reason: input[1] };
  if (row.id === 'asr') return { state: '字幕更新中', reason: '临时文字可能修订。' };
  if (row.displayed)
    return {
      state: '正在提醒',
      reason: row.rule === 'off' ? '此类提醒已关闭，当前提示结束后不再显示。' : '',
    };
  if (row.id === 'face' && row.rule === 'unavailable')
    return {
      state: row.expressionStatus === 'collecting' ? '数据不足' : '暂无法判断',
      reason: row.reason,
    };
  if (
    row.id === 'voice' &&
    row.detection === 'tracked' &&
    row.rule === 'unmet' &&
    row.measurements?.rangeSemitones === null
  )
    return { state: '部分数据不足', reason: '音高暂不可用；文字候选见字幕。' };
  const rule = {
    off: ['提醒未开启', ''],
    unavailable: ['暂无法判断', '当前依据不足以判断。'],
    unmet: ['未触发提醒', ''],
    waiting: ['等待确认', '正在等待后续依据。'],
    cooldown: ['等待提醒间隔', ''],
    muted: ['提醒已暂停', ''],
    snoozed: ['提醒已延后', ''],
    priority: ['等待提醒', '当前优先显示其他提醒。'],
    suppressed: ['暂未显示提醒', '当前画面不满足显示条件。'],
    monitoring: ['检测中', ''],
  }[row.rule] || ['暂无法判断', ''];
  return { state: rule[0], reason: rule[1] };
}

export function createDetectionView(container, summary, exportButton) {
  const cards = new Map();
  function field(tag, className, parent) {
    const el = document.createElement(tag);
    el.className = className;
    parent.append(el);
    return el;
  }
  return function render(rows, hasHistory) {
    summary.textContent = '状态概览';
    for (const row of rows) {
      let card = cards.get(row.id);
      if (!card) {
        const box = field('article', 'detection-row', container);
        box.dataset.module = row.id;
        card = {
          box,
          title: field('strong', '', box),
          state: field('p', 'detection-state', box),
          reason: field('p', '', box),
        };
        cards.set(row.id, card);
      }
      card.box.dataset.detection = row.detection;
      card.box.dataset.rule = row.rule;
      card.title.textContent = row.label;
      const { state, reason } = detectionPresentation(row);
      card.state.textContent = state;
      card.reason.textContent = reason;
      card.reason.hidden = !reason;
    }
    exportButton.disabled = !hasHistory;
  };
}
