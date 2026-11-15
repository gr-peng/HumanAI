import { quantile } from '../shared/math.mjs';
import { resample } from '../shared/audio.mjs';
import { tokens } from '../shared/text.mjs';
export class ScriptGuide {
  constructor(script = '', language = 'english') {
    this.language = language;
    this.script = tokens(script, language);
    this.cursor = 0;
  }
  preview(text) {
    const cursor = this.cursor;
    try {
      return this.compare(text);
    } finally {
      this.cursor = cursor;
    }
  }
  compare(text) {
    const said = tokens(text, this.language),
      ref = this.script;
    if (said.length < 3 || ref.length < 3) return [];
    let best = null;
    const first = Math.max(0, this.cursor - 10),
      last = Math.min(ref.length - said.length, this.cursor + 100);
    for (let start = first; start <= last; start++) {
      let matches = 0;
      for (let i = 0; i < said.length; i++) if (said[i].key === ref[start + i]?.key) matches++;
      if (!best || matches > best.matches) best = { start, matches };
    }
    if (!best || best.matches < 3 || best.matches / said.length < 0.7) return [];
    this.cursor = best.start + said.length;
    const issues = [];
    for (let i = 1; i < said.length - 1; i++)
      if (
        said[i].key !== ref[best.start + i].key &&
        said[i - 1].key === ref[best.start + i - 1].key &&
        said[i + 1].key === ref[best.start + i + 1].key
      ) {
        issues.push({
          type: 'script',
          start: said[i].start,
          end: said[i].end,
          quote: said[i].text,
          expected: ref[best.start + i].text,
          message: `与讲稿不同：讲稿为「${ref[best.start + i].text}」。可能是改述或识别误差`,
        });
      }
    return issues;
  }
}

export function voiceStats(samples, rate = 16000) {
  const x = resample(samples, rate, 8000),
    pitches = [],
    levels = [];
  for (let start = 0; start + 512 <= x.length; start += 1280) {
    let power = 0,
      avg = 0;
    for (let i = 0; i < 512; i++) {
      power += x[start + i] ** 2;
      avg += x[start + i];
    }
    const rms = Math.sqrt(power / 512);
    if (rms < 0.008) continue;
    levels.push(20 * Math.log10(rms));
    avg /= 512;
    let best = 0.6,
      bestLag = 0;
    for (let lag = 20; lag <= 114; lag++) {
      let dot = 0,
        a = 0,
        b = 0;
      for (let i = 0; i < 512 - lag; i++) {
        const u = x[start + i] - avg,
          v = x[start + i + lag] - avg;
        dot += u * v;
        a += u * u;
        b += v * v;
      }
      const corr = dot / Math.sqrt(a * b || 1);
      if (corr > best) {
        best = corr;
        bestLag = lag;
      }
    }
    if (bestLag) pitches.push(8000 / bestLag);
  }
  x.fill(0);
  const semi = pitches.map((p) => 12 * Math.log2(p));
  return {
    voicedFrames: pitches.length,
    rangeSemitones: pitches.length >= 12 ? quantile(semi, 0.9) - quantile(semi, 0.1) : null,
    levelDb: levels.length >= 12 ? quantile(levels, 0.5) : null,
  };
}

export function headFeatures(points, aspect = 4 / 3) {
  if (!points || ![2, 5, 11, 12].every((i) => (points[i]?.visibility ?? 0) >= 0.75)) return null;
  const [left, right] = [points[2], points[5]].sort((a, b) => a.x - b.x);
  if ((right.x - left.x) * aspect < 0.025) return null;
  return {
    tilt: (Math.atan2(right.y - left.y, (right.x - left.x) * aspect) * 180) / Math.PI,
    x: (points[11].x + points[12].x) / 2,
    y: Math.min(left.y, right.y),
    shoulderWidth: Math.abs(points[11].x - points[12].x),
  };
}

export class HeadCoach {
  constructor() {
    this.reset();
  }
  reset() {
    this.samples = [];
    this.baseline = null;
    this.since = null;
    this.last = null;
  }
  update(points, t, aspect) {
    const f = headFeatures(points, aspect);
    if (!f) {
      this.since = null;
      this.last = null;
      if (this.baseline === null) this.samples = [];
      return null;
    }
    if (this.last !== null && t - this.last > 1) {
      this.since = null;
      if (this.baseline === null) this.samples = [];
    }
    this.last = t;
    if (this.baseline === null) {
      this.samples.push({ ...f, t });
      if (this.samples.length >= 15 && t - this.samples[0].t >= 3)
        this.baseline = quantile(
          this.samples.map((s) => s.tilt),
          0.5,
        );
      return { ...f, ready: false };
    }
    const delta = f.tilt - this.baseline;
    if (Math.abs(delta) > 12) this.since ??= t;
    else this.since = null;
    return { ...f, ready: true, delta, tilted: this.since !== null && t - this.since >= 2 };
  }
}
