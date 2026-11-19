// A frontal-camera geometry cue. Landmarks cannot measure the load on either foot.
const required = [11, 12, 23, 24, 25, 26, 27, 28];

export function stanceFeatures(points, aspect = 4 / 3, world) {
  if (
    !required.every((i) => {
      const p = points?.[i];
      return (
        (p?.visibility ?? 0) >= 0.65 && p.x >= 0.02 && p.x <= 0.98 && p.y >= 0.02 && p.y <= 0.98
      );
    })
  )
    return null;

  const [ls, rs, lh, rh, lk, rk, la, ra] = required.map((i) => points[i]);
  const shoulders = ls.x - rs.x;
  const hips = lh.x - rh.x;
  const scale = Math.abs(shoulders);
  if (
    scale < 0.045 ||
    shoulders * hips <= 0 ||
    Math.abs(hips) < scale * 0.35 ||
    Math.min(lk.y - lh.y, rk.y - rh.y, la.y - lk.y, ra.y - rk.y) < 0.045
  )
    return null;

  const kneeAngle = (hipIndex, kneeIndex, ankleIndex) => {
    const ids = [hipIndex, kneeIndex, ankleIndex];
    const useWorld = ids.every((i) =>
      [world?.[i]?.x, world?.[i]?.y, world?.[i]?.z].every(Number.isFinite),
    );
    const [hip, knee, ankle] = ids.map((i) => (useWorld ? world[i] : points[i]));
    const ratio = useWorld ? 1 : aspect;
    const a = [(hip.x - knee.x) * ratio, hip.y - knee.y, useWorld ? hip.z - knee.z : 0];
    const b = [(ankle.x - knee.x) * ratio, ankle.y - knee.y, useWorld ? ankle.z - knee.z : 0];
    const length = Math.hypot(...a) * Math.hypot(...b);
    if (length < 1e-6) return null;
    const cos = a.reduce((sum, component, i) => sum + component * b[i], 0) / length;
    return (Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI;
  };
  const left = kneeAngle(23, 25, 27),
    right = kneeAngle(24, 26, 28);
  if (left === null || right === null) return null;
  const wLeft = world?.[27],
    wRight = world?.[28];
  const depth = Math.abs(wLeft?.z - wRight?.z);
  return {
    width: Math.abs(la.x - ra.x) / scale,
    crossed: (la.x - ra.x) * shoulders < 0 && (lk.x - rk.x) * shoulders <= 0,
    hipOffset: Math.abs((lh.x + rh.x - la.x - ra.x) / 2) / scale,
    kneeGap: Math.abs(left - right),
    straightKnee: Math.max(left, right),
    footStagger: (Math.abs(la.y - ra.y) * 2) / (la.y + ra.y - lh.y - rh.y),
    depth: Number.isFinite(depth) ? depth : 0,
  };
}

export class StanceTracker {
  reset() {
    this.last = undefined;
    this.since = undefined;
    this.candidate = null;
    this.smooth = null;
  }

  update(features, time) {
    if (!features) {
      this.reset();
      return { status: 'missing', cue: null };
    }
    if (this.last === undefined || time - this.last > 0.5) this.reset();
    const previous = this.smooth;
    this.last = time;
    this.smooth = Object.fromEntries(
      Object.entries(features).map(([key, value]) => [
        key,
        typeof value === 'number' && previous ? previous[key] * 0.55 + value * 0.45 : value,
      ]),
    );
    const f = this.smooth;
    const staying = this.candidate === 'split';
    const kind =
      f.crossed && f.width > 0.08
        ? 'crossed'
        : f.width > 0.22 &&
            f.hipOffset > (staying ? 0.12 : 0.16) &&
            f.straightKnee > 160 &&
            f.kneeGap > (staying ? 9 : 13) &&
            (f.footStagger > 0.09 || f.depth > 0.14)
          ? 'split'
          : null;
    if (kind !== this.candidate || this.since === undefined) {
      this.candidate = kind;
      this.since = time;
    }
    const held = time - this.since;
    return {
      status: kind && held < 0.65 ? 'confirming' : 'tracked',
      cue: held >= 0.65 ? kind : null,
      features: f,
    };
  }
}

export const stanceCues = {
  split: {
    title: '疑似三七步 · 试着站稳双脚',
    evidence: '髋部偏向一侧、两腿弯曲程度不同，且双脚有前后错位。摄像头只能看到姿态。',
  },
  crossed: {
    title: '双脚交叉 · 试着让脚并排落地',
    evidence: '双膝和双脚在正面画面中持续交叉。',
  },
};
