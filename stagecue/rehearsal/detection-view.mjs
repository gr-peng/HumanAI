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

const valueNames = {
  sourceWidth: '模型输入宽 px',
  sourceHeight: '模型输入高 px',
  landmarkCount: '模型输出点数',
  overlayCondition: '符合画面提示条件',
  shoulderVisibility: '肩部可见度',
  keypointVisibility: '头部所需点可见度',
  shoulderRangeLimit: '晃动幅度阈值／肩宽',
  requiredReversals: '要求转向次数',
  requiredSpanSeconds: '要求轨迹秒数',
  deltaDegrees: '头部偏离°',
  limitDegrees: '偏斜阈值°',
  requiredSeconds: '要求持续秒数',
  requiredNeutralMs: '要求低系数持续 ms',
  smileLimit: '微笑系数阈值',
  durationSeconds: '统计窗口秒数',
  lagSeconds: '转写滞后秒数',
  acousticEndSeconds: '声学片段结束秒数',
  recentIssues: '近期文字候选数',
  reliable: '满足语速数据条件',
  valid: '关键点可用',
  calibrated: '已校准',
  sway: '符合晃动条件',
  upperOnly: '仅上半身',
  tilted: '符合歪头条件',
  remind: '符合微笑提示条件',
  browserMode: '在线识别',
  resultTimeSeconds: '最近结果会话秒数',
  resultStart: '最近结果片段开始秒数',
  resultEnd: '最近结果片段结束秒数',
  quality: '肩部可见度',
  progress: '校准进度',
  range: '横移幅度／肩宽',
  reversals: '方向反转次数',
  span: '轨迹秒数',
  lean: '躯干偏离°',
  delta: '头部偏离°',
  smile: '微笑系数',
  neutralMs: '低微笑系数持续 ms',
  rate: '语速',
  coverage: '转写覆盖比例',
  lag: '转写滞后秒数',
  duration: '统计窗口秒数',
  rangeSemitones: '音高变化半音',
  voicedFrames: '有声帧数',
  levelDb: '相对音量 dB',
  rms: '声音电平',
  voiceActive: '有人声',
  queueDepth: '排队请求数',
  busy: '正在识别',
  bufferSeconds: '音频缓冲秒数',
  sampleRate: '采样率 Hz',
  sampleEnd: '音频末端秒数',
  start: '片段开始秒数',
  end: '片段结束秒数',
  partial: '临时请求',
  requestMs: '请求耗时 ms',
  frameTime: '视频位置秒数',
  aspectRatio: '画面宽高比',
  minRate: '目标最低',
  maxRate: '目标最高',
};

export function createDetectionView(container, summary, exportButton) {
  const cards = new Map();
  function field(tag, className, parent) {
    const el = document.createElement(tag);
    el.className = className;
    parent.append(el);
    return el;
  }
  return function render(rows, hasHistory) {
    summary.textContent = rows
      .filter((r) => ['pose', 'face', 'asr'].includes(r.id))
      .map((r) => `${r.label}：${r.detectionLabel}`)
      .join(' · ');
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
          metrics: field('p', 'detection-values', box),
          timing: field('p', 'small-muted', box),
        };
        cards.set(row.id, card);
      }
      card.box.dataset.detection = row.detection;
      card.box.dataset.rule = row.rule;
      card.title.textContent = row.label;
      card.state.textContent = `输入：${row.detectionLabel} → 规则：${row.ruleLabel} → 提示：${row.displayed ? '正在显示' : '未显示'}`;
      card.reason.textContent = row.reason;
      card.metrics.textContent =
        Object.entries(row.measurements || {})
          .filter(
            ([, v]) => (typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean',
          )
          .map(
            ([key, value]) =>
              `${valueNames[key] || key} ${typeof value === 'number' ? Math.round(value * 100) / 100 : value ? '是' : '否'}`,
          )
          .join(' · ') || '尚无可用测量值';
      const ms = (value) => (Number.isFinite(value) ? `${Math.round(value)} ms` : '未测得');
      card.timing.textContent = `最近推理 ${ms(row.inferenceMs)} · 结果年龄 ${ms(row.resultAgeMs)}`;
    }
    exportButton.disabled = !hasHistory;
  };
}
