import { quantile } from '../shared/math.mjs';

const BROWS = [
  'browInnerUp',
  'browOuterUpLeft',
  'browOuterUpRight',
  'browDownLeft',
  'browDownRight',
];
const CORNERS = ['mouthSmileLeft', 'mouthSmileRight', 'mouthFrownLeft', 'mouthFrownRight'];
export const EXPRESSION_CHANNELS = [
  ...BROWS,
  ...CORNERS,
  'jawOpen',
  'mouthPucker',
  'eyeBlinkLeft',
  'eyeBlinkRight',
];
const REQUIRED_MS = 3000;
const ENTRY_SPAN_MS = 4000;
const MAINTAIN_MS = 1500;
const SUPPORT_FRESH_MS = 1800;
const CHANGE_CONFIRM_MS = 600;
const FRESH_MS = 1000;
const EVIDENCE_WINDOW_MS = 6000;
const ORIENTATION_GAP_MS = 1800;

// A return towards the original expression can hide movement from a single anchor.
// Require repeated observations on both sides of a robust range; one or two
// coefficient excursions are not enough to establish expression recovery.
function repeatedRange(samples, keys) {
  if (samples.length < 7 || samples.at(-1).at - samples[0].at < 1800) return 0;
  let range = 0;
  for (const key of keys) {
    const values = samples.map((sample) => sample[key]);
    const low = quantile(values, 0.2),
      high = quantile(values, 0.8);
    const middle = (low + high) / 2;
    if (
      values.filter((value) => value < middle).length >= 3 &&
      values.filter((value) => value > middle).length >= 3
    )
      range = Math.max(range, high - low);
  }
  return range;
}

// Geometry is a conservative observation gate, not a head-pose or emotion model.
export function expressionGeometry(points, aspectRatio = 4 / 3) {
  const selected = [points?.[33], points?.[263], points?.[1], points?.[152]];
  const finitePoint = (p) => Number.isFinite(p?.x) && Number.isFinite(p?.y);
  if (
    !selected.every(finitePoint) ||
    !points.every(finitePoint) ||
    !Number.isFinite(aspectRatio) ||
    aspectRatio <= 0
  )
    return { valid: false, reason: '面部关键点不足' };
  const [left, right, nose] = selected;
  const xs = points.map((p) => p.x),
    ys = points.map((p) => p.y);
  const minX = Math.min(...xs),
    maxX = Math.max(...xs);
  const minY = Math.min(...ys),
    maxY = Math.max(...ys);
  const dx = (right.x - left.x) * aspectRatio,
    dy = right.y - left.y;
  const eyeWidth = Math.hypot(dx, dy);
  if (!(eyeWidth > 0.04)) return { valid: false, reason: '面部过小或关键点不可靠' };
  const nx = (nose.x - (left.x + right.x) / 2) * aspectRatio;
  const ny = nose.y - (left.y + right.y) / 2;
  const geometry = {
    width: maxX - minX,
    height: maxY - minY,
    yaw: (nx * dx + ny * dy) / (eyeWidth * eyeWidth),
    pitch: (-nx * dy + ny * dx) / (eyeWidth * eyeWidth),
    roll: (Math.atan2(dy, dx) * 180) / Math.PI,
  };
  let reason = null;
  let orientationLimited = false;
  if (minX < 0.01 || maxX > 0.99 || minY < 0.01 || maxY > 0.99) reason = '面部未完整入镜';
  else if (geometry.width < 0.12 || geometry.height < 0.16) reason = '面部过小，暂缓表情判断';
  else {
    // A clear, steady off-centre face is usable. This projected ratio is not
    // an angle: 0.5 places the nose at an outer eye corner along the eye line.
    if (Math.abs(geometry.yaw) > 0.5) reason = '脸部侧向较多，暂无法判断表情变化';
    else if (Math.abs(geometry.roll) > 25) reason = '头部倾斜较多，暂无法判断表情变化';
    else if (geometry.pitch < 0.05 || geometry.pitch > 0.9)
      reason = '面部俯仰较大，暂无法判断表情变化';
    orientationLimited = !!reason;
  }
  return { ...geometry, valid: !reason, reason, orientationLimited };
}

// Only finite model coefficients are evidence. Missing channels stay missing.
export function expressionCoefficients(categories) {
  const scores = new Map((categories || []).map((c) => [c.categoryName, c.score]));
  return Object.fromEntries(
    EXPRESSION_CHANNELS.map((name) => {
      const value = scores.get(name);
      return [name, Number.isFinite(value) && value >= 0 && value <= 1 ? value : null];
    }),
  );
}

export class ExpressionCoach {
  constructor() {
    this.reset();
  }
  reset() {
    this.samples = [];
    this.anchors = [];
    this.geometryAnchor = null;
    this.lastFrameAt = null;
    this.lastEvidenceAt = null;
    this.gapSince = null;
    this.blinkGapSince = null;
    this.blinkExcludedMs = 0;
    this.orientationGapSince = null;
    this.evidence = [];
    this.lowVariationMs = 0;
    this.lowVariationActive = false;
    this.lastLowAt = null;
    this.changeCandidate = null;
    this.intervalStartAt = null;
    this.changedAt = null;
    this.state = this.result('collecting', '等待可靠面部数据');
  }
  result(status, reason, at = null, measurements = {}) {
    return {
      status,
      reason,
      at,
      remind: status === 'low-variation',
      lowVariationMs: this.lowVariationMs,
      measurements: {
        requiredMs: REQUIRED_MS,
        entrySpanMs: ENTRY_SPAN_MS,
        maintainMs: MAINTAIN_MS,
        evidenceWindowMs: EVIDENCE_WINDOW_MS,
        changeConfirmMs: CHANGE_CONFIRM_MS,
        ...measurements,
      },
    };
  }
  pause(reason, at, immediate = false, keepSupportedCue = false, clock = 'gapSince') {
    const previous = this.state;
    if (clock !== 'gapSince') this.gapSince = null;
    this[clock] ??= at;
    this.lastEvidenceAt = null;
    if (immediate || at - this[clock] >= FRESH_MS) {
      const gapSince = this[clock];
      this.reset();
      // Hard loss already erased the interval. Recovery starts a new clock;
      // the old loss time must not repeatedly erase newly arriving good frames.
      if (!immediate) this[clock] = gapSince;
    }
    this.state = this.result('unavailable', reason, at);
    if (keepSupportedCue && previous.remind && this.supported(at) && at - this[clock] < FRESH_MS)
      this.state = { ...this.state, status: 'low-variation', remind: true };
    return this.state;
  }
  expireEvidence(at) {
    const cutoff = at - EVIDENCE_WINDOW_MS;
    this.evidence = this.evidence
      .filter((span) => span.end > cutoff)
      .map((span) => ({ start: Math.max(span.start, cutoff), end: span.end }));
    this.lowVariationMs = this.evidence.reduce((sum, span) => sum + span.end - span.start, 0);
    if (this.intervalStartAt !== null)
      this.intervalStartAt = Math.max(this.intervalStartAt, cutoff);
    // Freshness controls visibility, not whether this is an established episode.
    // A brief turn may hide advice while rebuilding comparison. If enough recent
    // evidence remains, an actual new low-change observation can resume it.
    if (this.lowVariationMs < MAINTAIN_MS) this.lowVariationActive = false;
  }
  supported(at) {
    return (
      this.lowVariationActive &&
      this.lowVariationMs >= MAINTAIN_MS &&
      this.lastLowAt !== null &&
      at - this.lastLowAt < SUPPORT_FRESH_MS
    );
  }
  pauseOrientation(face, at) {
    const since = this.orientationGapSince ?? at;
    if (at - since >= ORIENTATION_GAP_MS) this.reset();
    this.orientationGapSince = since;
    // Hide the cue now, but retain recent measured intervals for a brief turn.
    // The next usable pose must establish its own comparison reference.
    this.samples = [];
    this.anchors = [];
    this.geometryAnchor = null;
    this.lastEvidenceAt = null;
    this.lastFrameAt = face.at;
    this.gapSince = null;
    this.changedAt = null;
    this.changeCandidate = null;
    return (this.state = this.result('unavailable', face.geometry.reason, at));
  }
  update(face, { at, enabled }) {
    this.expireEvidence(at);
    if (!enabled) {
      this.reset();
      return (this.state = this.result('off', '表情提醒未开启', at));
    }
    if (face?.status !== 'active' || !Number.isFinite(face.at) || at - face.at >= FRESH_MS)
      return this.pause('面部数据不足或已过期', at, true);
    const values = face.blendshapes;
    if (!EXPRESSION_CHANNELS.every((key) => Number.isFinite(values?.[key])))
      return this.pause('表情系数不完整，暂无法判断', at, true);
    if (!face.geometry?.valid)
      return face.geometry?.orientationLimited
        ? this.pauseOrientation(face, at)
        : this.pause(face.geometry?.reason || '画面不足以判断表情变化', at, true);
    if (this.orientationGapSince !== null) {
      if (at - this.orientationGapSince >= ORIENTATION_GAP_MS) this.reset();
      this.orientationGapSince = null;
      this.gapSince = null;
    }
    const newFrame = face.at !== this.lastFrameAt;
    if (
      newFrame &&
      this.lastFrameAt !== null &&
      (face.at < this.lastFrameAt || face.at - this.lastFrameAt >= FRESH_MS)
    )
      this.reset();
    const blinking = Math.max(values.eyeBlinkLeft, values.eyeBlinkRight) > 0.45;
    if (!blinking && this.blinkGapSince !== null) {
      if (at - this.blinkGapSince >= FRESH_MS) this.reset();
      else this.blinkExcludedMs += at - this.blinkGapSince;
      this.blinkGapSince = null;
      this.gapSince = null;
    }
    // Evidence comes only from new, reliable visual observations. Speaking,
    // silence and microphone availability do not change this analysis.
    if (newFrame) {
      this.lastFrameAt = face.at;
      if (!blinking) {
        // A known short blink does not make preceding open-eye samples sparse.
        // This clock affects median preparation only: evidence below still uses
        // actual frame time and never counts the excluded blink interval.
        const openEyeAt = face.at - this.blinkExcludedMs;
        this.samples.push({ at: face.at, openEyeAt, ...values });
        this.samples = this.samples
          .filter((sample) => openEyeAt - sample.openEyeAt <= 900)
          .slice(-3);
      }
    }
    // A browser repaint is not a new face observation.
    if (!newFrame) {
      if (this.state.remind && !this.supported(at))
        this.state = this.result('collecting', '近期可用表情证据不足', at);
      return this.state;
    }
    if (blinking) {
      // A normal brief blink adds no evidence and need not flicker an already
      // supported cue. Prolonged closure becomes unavailable after one second.
      return this.pause('眨眼期间暂缓采样', at, false, true, 'blinkGapSince');
    }
    const geometry = face.geometry;
    if (
      this.geometryAnchor &&
      (Math.abs(geometry.yaw - this.geometryAnchor.yaw) > 0.12 ||
        Math.abs(geometry.roll - this.geometryAnchor.roll) > 10 ||
        Math.abs(geometry.pitch - this.geometryAnchor.pitch) > 0.15)
    ) {
      // Rebase coefficients when a usable face changes pose; that difference
      // is neither expression recovery nor a reason to erase prior evidence.
      // Repeated movements still age out through the bounded evidence window.
      this.gapSince = null;
      this.pause('头部短暂移动，暂停比较表情', at, false, true);
      this.geometryAnchor = geometry;
      this.samples = [{ at: face.at, openEyeAt: face.at - this.blinkExcludedMs, ...values }];
      this.anchors = [];
      this.changedAt = null;
      this.changeCandidate = null;
      return this.state;
    }
    this.geometryAnchor ??= geometry;
    if (this.samples.length < 3) {
      // These are new, valid open-eye frames. Rebuilding a dense comparison
      // window must not extend an earlier blink/loss into another reset.
      this.gapSince = null;
      this.pause('等待连续可比较的表情数据', at, false, true);
      if (this.state.remind) return this.state;
      return (this.state = this.result('collecting', '正在积累可靠表情数据', at));
    }
    // A median of three new frames rejects isolated coefficient spikes. Compare
    // mouth corners only at similar jaw/pucker values so ordinary syllables do
    // not automatically count as expression changes.
    const current = {
      at: face.at,
      ...Object.fromEntries(
        EXPRESSION_CHANNELS.map((key) => [
          key,
          quantile(
            this.samples.map((sample) => sample[key]),
            0.5,
          ),
        ]),
      ),
    };
    let browChange = 0,
      mouthChange = 0;
    this.anchors = this.anchors.filter((anchor) => face.at - anchor.at <= EVIDENCE_WINDOW_MS);
    const browAnchor = this.anchors[0];
    if (browAnchor)
      browChange = Math.max(...BROWS.map((key) => Math.abs(current[key] - browAnchor[key])));
    const mouthAnchor = this.anchors.find(
      (anchor) =>
        Math.abs(current.jawOpen - anchor.jawOpen) <= 0.08 &&
        Math.abs(current.mouthPucker - anchor.mouthPucker) <= 0.08,
    );
    if (mouthAnchor)
      mouthChange = Math.max(...CORNERS.map((key) => Math.abs(current[key] - mouthAnchor[key])));
    // This first dense aggregate establishes a reference. Its preparation is
    // not a gap between comparable observations; start that clock from here.
    if (!this.anchors.length) this.gapSince = null;
    this.anchors.push(current);
    const recent = this.anchors.filter((anchor) => face.at - anchor.at <= 3000);
    const browRange = repeatedRange(recent, BROWS);
    const mouthRange = repeatedRange(
      recent.filter(
        (anchor) =>
          Math.abs(current.jawOpen - anchor.jawOpen) <= 0.08 &&
          Math.abs(current.mouthPucker - anchor.mouthPucker) <= 0.08,
      ),
      CORNERS,
    );
    const repeatedChange = browRange >= 0.1 || mouthRange >= 0.14;
    const changes = [
      ...BROWS.filter(() => browAnchor).map((key) => ({
        key,
        delta: current[key] - browAnchor[key],
        limit: 0.1,
      })),
      ...CORNERS.filter(() => mouthAnchor).map((key) => ({
        key,
        delta: current[key] - mouthAnchor[key],
        limit: 0.14,
      })),
    ].filter((change) => Math.abs(change.delta) >= change.limit);
    const previousChange = this.changeCandidate;
    const change =
      changes.find(
        (item) =>
          item.key === previousChange?.key && Math.sign(item.delta) === previousChange.direction,
      ) || changes.sort((a, b) => Math.abs(b.delta) / b.limit - Math.abs(a.delta) / a.limit)[0];
    if (change || repeatedChange) {
      const continuing =
        change &&
        previousChange?.key === change.key &&
        previousChange.direction === Math.sign(change.delta) &&
        face.at - previousChange.at < FRESH_MS;
      this.changeCandidate = change
        ? {
            key: change.key,
            direction: Math.sign(change.delta),
            at: face.at,
            since: continuing ? previousChange.since : face.at,
            frames: continuing ? previousChange.frames + 1 : 1,
          }
        : null;
      this.lastEvidenceAt = null;
      this.gapSince = null;
      if (
        repeatedChange ||
        (this.changeCandidate.frames >= 3 &&
          face.at - this.changeCandidate.since >= CHANGE_CONFIRM_MS)
      ) {
        this.evidence = [];
        this.lowVariationMs = 0;
        this.lowVariationActive = false;
        this.lastLowAt = null;
        this.intervalStartAt = face.at;
        this.changedAt = face.at;
        this.anchors = [current];
        this.changeCandidate = null;
      }
    } else if (browAnchor) {
      this.changeCandidate = null;
      this.gapSince = null;
      // Stable brows are independently observable. An unmatched mouth shape is
      // unknown, not proof of movement or a reason to discard the brow interval.
      if (this.lastEvidenceAt !== null) {
        this.evidence.push({ start: this.lastEvidenceAt, end: face.at });
        this.expireEvidence(at);
      }
      this.lastLowAt = face.at;
    } else {
      // The first aggregate establishes a reference; sparse frames or a new
      // articulation state do not yet demonstrate a lack of expression change.
      this.pause('等待可比较的表情数据', at, false, true);
      this.lastEvidenceAt = face.at;
      this.intervalStartAt ??= face.at;
      if (this.state.remind) return this.state;
      return (this.state = this.result('collecting', '等待可比较的表情数据', at));
    }
    this.lastEvidenceAt = change || repeatedChange ? null : face.at;
    const measurements = {
      browChange,
      mouthChange,
      browRange,
      mouthRange,
      browComparable: !!browAnchor,
      mouthComparable: !!mouthAnchor,
      observedFrames: this.samples.length,
      changePendingMs: this.changeCandidate ? face.at - this.changeCandidate.since : 0,
    };
    if (
      !this.lowVariationActive &&
      !this.changeCandidate &&
      this.lowVariationMs >= REQUIRED_MS &&
      this.intervalStartAt !== null &&
      face.at - this.intervalStartAt >= ENTRY_SPAN_MS
    )
      this.lowVariationActive = true;
    const status = this.supported(at)
      ? 'low-variation'
      : this.changedAt !== null && face.at - this.changedAt < ENTRY_SPAN_MS
        ? 'varied'
        : 'collecting';
    const reason =
      status === 'low-variation'
        ? this.changeCandidate
          ? '正在核对表情变化，暂时保留提醒'
          : mouthAnchor
            ? '近期画面中可比较的表情变化较少'
            : '近期眉部变化较少，嘴角暂不可比较'
        : status === 'varied'
          ? '近期观察到可信的表情变化'
          : '正在积累可靠画面中的表情证据';
    return (this.state = this.result(status, reason, at, measurements));
  }
}
