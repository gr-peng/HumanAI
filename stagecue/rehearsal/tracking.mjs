import { clamp, quantile } from '../shared/math.mjs';
import { countUnits } from '../shared/text.mjs';
export class PaceTracker {
  constructor(language = 'english') {
    this.language = language;
    this.segments = [];
  }
  add(segment) {
    if (!(segment.end > segment.start) || !Number.isFinite(segment.end)) return false;
    if (this.segments.some((s) => s.start < segment.end && s.end > segment.start)) return false;
    this.segments.push({ ...segment, units: countUnits(segment.text || '', this.language) });
    this.segments.sort((a, b) => a.start - b.start);
    return true;
  }
  snapshot(now, windowSeconds = 30) {
    const latest = this.segments.at(-1),
      end = latest?.end ?? 0,
      start = Math.max(this.segments[0]?.start ?? 0, end - windowSeconds);
    let duration = 0,
      units = 0;
    for (const s of this.segments) {
      const overlap = Math.max(0, Math.min(s.end, end) - Math.max(s.start, start));
      if (s.valid !== false) {
        duration += overlap;
        units += (s.units * overlap) / (s.end - s.start);
      }
    }
    const span = end - start,
      coverage = span > 0 ? duration / span : 0,
      lag = Math.max(0, now - end);
    const reliable = duration >= 8 && coverage >= 0.85 && lag <= 15 && units >= 3;
    return {
      rate: duration ? Math.round((units * 60) / duration) : null,
      units,
      duration,
      coverage,
      lag,
      reliable,
      end,
      totalUnits: this.segments.filter((s) => s.valid !== false).reduce((n, s) => n + s.units, 0),
    };
  }
}

export function poseFeatures(points, aspect = 4 / 3) {
  const visible = (p) =>
    p &&
    Number.isFinite(p.x) &&
    Number.isFinite(p.y) &&
    (p.visibility ?? 0) >= 0.65 &&
    p.x > 0 &&
    p.x < 1 &&
    p.y > 0 &&
    p.y < 1;
  if (!points || !visible(points[11]) || !visible(points[12])) return null;
  const l = points[11],
    r = points[12],
    width = Math.hypot((l.x - r.x) * aspect, l.y - r.y);
  if (width < 0.07) return null;
  const x = (l.x + r.x) / 2,
    y = (l.y + r.y) / 2;
  const hips = visible(points[23]) && visible(points[24]);
  const hx = hips ? (points[23].x + points[24].x) / 2 : null;
  const hy = hips ? (points[23].y + points[24].y) / 2 : null;
  return {
    x: x * aspect,
    y,
    width,
    lean: hips ? (Math.atan2((x - hx) * aspect, hy - y) * 180) / Math.PI : null,
    quality: Math.min(l.visibility, r.visibility),
    upperOnly: !hips,
  };
}

export class PoseTracker {
  constructor() {
    this.reset();
  }
  reset() {
    this.baseline = null;
    this.calibration = [];
    this.samples = [];
    this.lastValid = null;
  }
  update(features, now) {
    if (!features) {
      if (this.lastValid !== null && now - this.lastValid > 1.5) {
        this.samples = [];
        if (!this.baseline) this.calibration = [];
      }
      return { valid: false, calibrated: !!this.baseline, progress: 0 };
    }
    if (this.lastValid !== null && now - this.lastValid > 1.5) {
      this.samples = [];
      if (!this.baseline) this.calibration = [];
    }
    this.lastValid = now;
    if (!this.baseline) {
      this.calibration.push({ ...features, t: now });
      const seconds = now - this.calibration[0].t;
      if (seconds >= 3 && this.calibration.length >= 15) {
        this.baseline = {
          width: quantile(
            this.calibration.map((x) => x.width),
            0.5,
          ),
          lean: quantile(
            this.calibration.filter((x) => x.lean !== null).map((x) => x.lean),
            0.5,
          ),
        };
      }
      if (!this.baseline)
        return {
          valid: true,
          calibrated: false,
          progress: clamp(seconds / 3, 0, 1),
          upperOnly: features.upperOnly,
        };
    }
    this.samples.push({ ...features, t: now });
    this.samples = this.samples.filter((s) => now - s.t <= 8);
    const values = this.samples.map((s) => s.x / this.baseline.width);
    const range = quantile(values, 0.9) - quantile(values, 0.1);
    // Count sustained changes of direction; one deliberate step is not repeated sway.
    let reversals = 0,
      direction = 0,
      anchor = values[0] || 0;
    for (const v of values) {
      const d = v - anchor;
      if (Math.abs(d) > 0.1) {
        const sign = Math.sign(d);
        if (direction && sign !== direction) reversals++;
        direction = sign;
        anchor = v;
      }
    }
    const span = this.samples.length ? now - this.samples[0].t : 0;
    return {
      valid: true,
      calibrated: true,
      progress: 1,
      range,
      reversals,
      span,
      sway: span >= 4 && range > 0.42 && reversals >= 2,
      lean: features.lean === null ? null : Math.abs(features.lean - this.baseline.lean),
      upperOnly: features.upperOnly,
    };
  }
}
