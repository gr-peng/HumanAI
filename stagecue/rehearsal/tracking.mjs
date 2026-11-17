import { clamp, quantile } from '../shared/math.mjs';

// Far below a 16 kHz sample; keep half-open windows stable under float arithmetic.
const TIME_EPSILON = 1e-7;

// Rehearsal counts written English words, not inferred pronunciations. Keep the
// recording workflow's shared countUnits contract unchanged.
export function countPaceWords(text) {
  return (
    String(text)
      .normalize('NFKC')
      .match(
        /[A-Za-z](?:\.[A-Za-z])+\.?|\d+(?:,\d{3})*(?:\.\d+)?(?![\p{L}\p{N}])|[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu,
      ) || []
  ).length;
}

// One explanation for the metric, advice panel, diagnostics and review.
export function paceExplanation(pace) {
  return (
    {
      ready: '稳定词语速可用',
      unsupported: '缺少逐词音频时间 · 备用字幕不提供语速',
      collecting: '等待足够的稳定词与音频时间',
      unstable: '稳定词不足或未继续更新 · 暂停语速判断',
      'waiting-new-words': '等待下一批稳定词 · 保留已有偏快判断',
      expired: '偏快证据已过期 · 等待新的讲话依据',
      'missing-timestamps': '缺少可靠词时间 · 暂停语速判断',
      backlog: '音频处理落后 · 暂停语速判断',
      gap: '音频有缺失 · 暂停语速判断',
      silent: '当前停顿 · 不建立新提醒',
      resuming: '恢复讲话中 · 慢速判断等待完整窗口',
      error: '字幕不可用 · 暂停语速判断',
    }[pace?.reason || 'collecting'] || '语速暂不可用'
  );
}

export class PaceTracker {
  constructor(language = 'english') {
    this.language = language;
    this.segments = [];
    this.results = new Map();
    this.gaps = [];
    this.audioOrigin = null;
    this.capturedEnd = 0;
    this.processedEnd = 0;
    this.lastVoiceEnd = null;
    this.voiceActive = false;
    this.resumeVoiceSeconds = 0;
    this.resumeAt = null;
    this.lastStableAdvanceAt = null;
    this.latestStableStart = -Infinity;
  }
  add(segment) {
    if (
      !Number.isFinite(segment.start) ||
      !Number.isFinite(segment.end) ||
      !(segment.end > segment.start) ||
      (segment.state && segment.state !== 'final')
    )
      return false;
    if (segment.resultId && this.segments.some((s) => s.resultId === segment.resultId))
      return false;
    if (this.segments.some((s) => s.start < segment.end && s.end > segment.start)) return false;
    this.segments.push({ ...segment, units: countPaceWords(segment.text || '') });
    this.segments.sort((a, b) => a.start - b.start);
    return true;
  }
  update(event, receivedAt = Math.max(this.capturedEnd, event.audioEnd)) {
    const previous = this.results.get(event.resultId);
    if (
      previous &&
      (previous.state === 'final' || previous.invalidated || event.revision <= previous.revision)
    )
      return false;
    // The speech adapter validates the event envelope. Copy the timed prefix so
    // callers cannot mutate a previous revision after it has been accepted.
    const words = event.words || [];
    const count = event.state === 'final' ? words.length : event.stableWordCount;
    if (!Number.isInteger(count) || count < 0 || count > words.length) return false;
    const invalidated = this.gaps.some((gap) => gap.start < event.end && gap.end > event.start);
    const stableWords = words.slice(0, count);
    const last = stableWords.at(-1);
    const maxStableCount = Math.max(previous?.maxStableCount ?? 0, count);
    // Arrival freshness is separate from the age of the audio being described.
    // ACKs, repeated revisions, timestamp-only changes and restoring a retracted
    // prefix cannot keep a stalled stream alive.
    if (
      !invalidated &&
      count > (previous?.maxStableCount ?? 0) &&
      countPaceWords(last?.text || '') > 0 &&
      Number.isFinite(last?.start) &&
      last.start >= event.start &&
      last.start <= event.audioEnd &&
      last.start > this.latestStableStart &&
      Number.isFinite(receivedAt)
    ) {
      this.lastStableAdvanceAt = receivedAt;
      this.latestStableStart = last.start;
    }
    const next = words[count];
    // The first provisional onset bounds the preceding stable words without
    // counting provisional text. Without that bound, exclude the last stable
    // onset as an anchor: token starts must never be treated as word ends.
    const nextTime =
      Number.isFinite(next?.start) &&
      next.start >= event.start &&
      next.start <= event.audioEnd &&
      (!Number.isFinite(last?.start) || next.start >= last.start)
        ? next.start
        : null;
    const countedEnd =
      event.state === 'final'
        ? event.end
        : (nextTime ?? (Number.isFinite(last?.start) ? last.start : event.start));
    this.results.set(event.resultId, {
      ...event,
      invalidated,
      pending: count < words.length,
      countedEnd,
      maxStableCount,
      words: stableWords.map((word) => ({ ...word, units: countPaceWords(word.text) })),
    });
    return !invalidated;
  }
  progress({ audioOrigin, capturedEnd, processedEnd }) {
    if (
      ![audioOrigin, capturedEnd, processedEnd].every(Number.isFinite) ||
      audioOrigin < 0 ||
      capturedEnd < audioOrigin ||
      processedEnd < audioOrigin ||
      (this.audioOrigin !== null && audioOrigin !== this.audioOrigin)
    )
      return false;
    this.audioOrigin = audioOrigin;
    this.capturedEnd = Math.max(this.capturedEnd, capturedEnd);
    this.processedEnd = Math.min(this.capturedEnd, Math.max(this.processedEnd, processedEnd));
    return true;
  }
  activity({ start, end, voiceActive }) {
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return;
    this.voiceActive = !!voiceActive;
    if (!voiceActive) return;
    const previousVoiceEnd = this.lastVoiceEnd ?? this.audioOrigin ?? start;
    if (this.lastVoiceEnd === null || start - previousVoiceEnd >= 3) {
      this.resumeVoiceSeconds = 0;
      if (start - previousVoiceEnd >= 3) this.resumeAt = start;
    }
    this.resumeVoiceSeconds += Math.max(0, end - Math.max(start, this.lastVoiceEnd ?? start));
    this.lastVoiceEnd = Math.max(this.lastVoiceEnd ?? end, end);
  }
  invalidate({ start, end }) {
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return;
    const merged = [];
    for (const gap of [...this.gaps, { start, end }].sort((a, b) => a.start - b.start)) {
      const last = merged.at(-1);
      if (last && gap.start <= last.end) last.end = Math.max(last.end, gap.end);
      else merged.push({ ...gap });
    }
    this.gaps = merged;
    for (const result of this.results.values()) {
      if (result.state !== 'final' && start < result.end && end > result.start)
        result.invalidated = true;
    }
  }
  measure(start, end, now, live = false, minimumSeconds = 5) {
    const duration = Math.max(0, end - start);
    let units = 0,
      totalUnits = 0,
      missingTimes = false,
      pending = false,
      latestWordStart = null;
    for (const result of this.results.values()) {
      if (result.invalidated) continue;
      const overlaps = result.start < end && result.end > start;
      if (overlaps && result.pending) pending = true;
      let previousTime = -Infinity;
      for (let index = 0; index < result.words.length; index++) {
        const word = result.words[index];
        if (word.start === null) {
          // An unknown word can only lie between its known neighbours. These
          // bounds limit missing-data warnings; they never supply a word time.
          const after = result.words.slice(index + 1).find((next) => Number.isFinite(next.start));
          const lower = Number.isFinite(previousTime) ? previousTime : result.start;
          const upper = after?.start ?? result.audioEnd;
          if (word.units && lower <= end && upper >= start) missingTimes = true;
          continue;
        }
        const valid =
          Number.isFinite(word.start) &&
          word.start >= result.start &&
          word.start <= result.audioEnd &&
          word.start >= previousTime;
        if (!valid) {
          if (overlaps && word.units) missingTimes = true;
        } else {
          previousTime = word.start;
          totalUnits += word.units;
          if (word.units && word.start < end - TIME_EPSILON)
            latestWordStart = Math.max(latestWordStart ?? word.start, word.start);
          if (word.start >= start - TIME_EPSILON && word.start < end - TIME_EPSILON)
            units += word.units;
        }
      }
    }
    const processed = Math.max(start, Math.min(end, this.processedEnd));
    const missing = this.gaps.reduce(
      (seconds, gap) =>
        seconds + Math.max(0, Math.min(gap.end, processed) - Math.max(gap.start, start)),
      0,
    );
    const coverage = duration ? Math.max(0, processed - start - missing) / duration : 0;
    const lag = Math.max(0, Math.max(now, this.capturedEnd) - this.processedEnd);
    // This is a conservative freshness gate, not a measured ASR word latency.
    // Successful audio acknowledgements alone do not make old stable words live.
    const stalled =
      live &&
      this.voiceActive &&
      this.lastVoiceEnd !== null &&
      this.capturedEnd - this.lastVoiceEnd <= 0.4 &&
      (latestWordStart === null ||
        this.processedEnd - latestWordStart > 2.5 ||
        this.lastStableAdvanceAt === null ||
        Math.max(now, this.capturedEnd) - this.lastStableAdvanceAt > 2.5);
    const reason =
      this.audioOrigin === null
        ? 'unsupported'
        : missing > 0
          ? 'gap'
          : missingTimes
            ? 'missing-timestamps'
            : lag > 1.5
              ? 'backlog'
              : duration < minimumSeconds - TIME_EPSILON
                ? 'collecting'
                : stalled
                  ? 'unstable'
                  : units < 3
                    ? pending
                      ? 'unstable'
                      : 'collecting'
                    : 'ready';
    return {
      rate: duration ? Math.round((units * 60) / duration) : null,
      units,
      duration,
      coverage,
      lag,
      age: Math.max(0, Math.max(now, this.capturedEnd) - end),
      reliable: reason === 'ready',
      reason,
      windowStart: start,
      end,
      totalUnits,
    };
  }
  confirmedEnd() {
    let latest = null;
    for (const result of this.results.values()) {
      if (result.invalidated) continue;
      if (
        !latest ||
        result.start > latest.start ||
        (result.start === latest.start && result.audioEnd >= latest.audioEnd)
      )
        latest = result;
    }
    return Math.max(
      this.audioOrigin ?? 0,
      Math.min(this.processedEnd, latest?.countedEnd ?? this.audioOrigin ?? 0),
    );
  }
  recentPace(now) {
    const words = [];
    for (const result of this.results.values()) {
      if (result.invalidated) continue;
      for (const word of result.words) {
        if (
          word.units &&
          Number.isFinite(word.start) &&
          word.start >= result.start &&
          word.start <= Math.min(result.audioEnd, this.processedEnd) &&
          word.start >= (this.resumeAt ?? this.audioOrigin ?? 0)
        )
          words.push(word);
      }
    }
    words.sort((a, b) => a.start - b.start);
    const end = words.at(-1)?.start ?? this.audioOrigin ?? 0;
    // Several subword-derived words may share an onset. They do not provide
    // independent timing evidence, and every word at the right anchor is excluded.
    const points = [];
    for (const word of words.filter((word) => word.start >= end - 4 - TIME_EPSILON)) {
      if (Math.abs((points.at(-1)?.start ?? -Infinity) - word.start) < TIME_EPSILON)
        points.at(-1).units += word.units;
      else points.push({ start: word.start, units: word.units });
    }
    // Use the shortest recent suffix with enough independent evidence. A full
    // four-second average would keep a finished fast phrase in the judgement.
    while (points.length > 6 && end - points[1].start >= 2 - TIME_EPSILON) points.shift();
    const start = points[0]?.start ?? end;
    // Local evidence has its own arrival/expiry states. The eight-second
    // metric's live word-age gate must not clear a valid batched candidate.
    const result = this.measure(start, end, now, false, 2);
    const tail = points.slice(-4);
    const tailSeconds = tail.length ? end - tail[0].start : 0;
    const tailRate =
      tailSeconds > 0
        ? Math.round(
            (tail.slice(0, -1).reduce((sum, point) => sum + point.units, 0) * 60) / tailSeconds,
          )
        : null;
    const recentGap = this.gaps.some((gap) => gap.start < this.processedEnd && gap.end > start);
    const updateAge =
      this.lastStableAdvanceAt === null
        ? null
        : Math.max(0, Math.max(now, this.capturedEnd) - this.lastStableAdvanceAt);
    const qualityReason = recentGap
      ? 'gap'
      : result.reason !== 'ready'
        ? result.reason
        : points.length < 6
          ? 'collecting'
          : 'ready';
    // A normally delayed word batch can be older than 1.5 seconds between
    // callbacks. Wait for that next batch, bounded by both arrival silence and
    // audio age; neither old revisions nor a steady stream of ancient words
    // can extend advice indefinitely.
    const evidenceState =
      qualityReason !== 'ready'
        ? 'unavailable'
        : updateAge === null || updateAge > 1.5 + TIME_EPSILON || result.age > 3 + TIME_EPSILON
          ? 'expired'
          : result.age > 1.5 + TIME_EPSILON
            ? 'waiting-new-words'
            : 'fresh';
    const reason =
      qualityReason !== 'ready'
        ? qualityReason
        : evidenceState === 'fresh'
          ? 'ready'
          : evidenceState;
    const reliable = evidenceState === 'fresh' || evidenceState === 'waiting-new-words';
    return {
      ...result,
      tailRate,
      // Reuse these counted onsets to check the new part of a cue candidate.
      // The policy must not infer new words by subtracting revisable totals.
      onsets: points,
      wordCount: words.length,
      updateAge,
      evidenceState,
      reason,
      reliable,
      canStart:
        evidenceState === 'fresh' &&
        this.voiceActive &&
        this.lastVoiceEnd !== null &&
        this.capturedEnd - this.lastVoiceEnd <= 0.4,
      canCue: reliable && this.lastVoiceEnd !== null && this.capturedEnd - this.lastVoiceEnd <= 3,
    };
  }
  snapshot(now, windowSeconds = 8) {
    const end = this.confirmedEnd();
    const current = this.measure(
      Math.max(this.audioOrigin ?? end, end - windowSeconds),
      end,
      now,
      true,
    );
    const trend = this.measure(Math.max(this.audioOrigin ?? end, end - 30), end, now, true);
    // A frozen, previously good window cannot conceal a newer audio gap.
    for (const metric of [current, trend]) {
      if (this.gaps.some((gap) => gap.start < this.processedEnd && gap.end > metric.windowStart)) {
        metric.reliable = false;
        metric.reason = 'gap';
      } else if (
        metric.reason === 'collecting' &&
        this.processedEnd - (this.audioOrigin ?? 0) >= 5 &&
        [...this.results.values()].some((result) => result.pending && !result.invalidated)
      ) {
        metric.reason = 'unstable';
      }
    }
    const silent = this.lastVoiceEnd === null || this.capturedEnd - this.lastVoiceEnd > 0.4;
    const longPause = this.lastVoiceEnd === null || this.capturedEnd - this.lastVoiceEnd > 3;
    // Keep established advice through a short breath (CuePolicy still forbids
    // new directions in silence). After a long pause, refill the whole window
    // before slow advice, so the old silence cannot produce "speed up".
    // Fast advice uses only recent words after resuming and has its own gate.
    const resuming =
      this.resumeVoiceSeconds < 3 ||
      (this.resumeAt !== null && current.windowStart < this.resumeAt);
    return {
      ...current,
      reason: current.reliable
        ? silent
          ? 'silent'
          : resuming
            ? 'resuming'
            : 'ready'
        : current.reason,
      canCue: current.reliable && !longPause && !resuming,
      canStart:
        this.voiceActive &&
        this.lastVoiceEnd !== null &&
        this.capturedEnd - this.lastVoiceEnd <= 0.4,
      trendRate: trend.rate,
      trendReliable: trend.reliable,
      trendReason: trend.reason,
      trendCoverage: trend.coverage,
      trendDuration: trend.duration,
      trendWindowStart: trend.windowStart,
      trendEnd: trend.end,
      trendAge: trend.age,
      fast: this.recentPace(now),
    };
  }
  summary() {
    const result = this.measure(this.audioOrigin ?? 0, this.capturedEnd, this.capturedEnd);
    // A rehearsal-wide average must not quietly exclude unprocessed audio.
    if (result.coverage < 1 && result.reason === 'ready') {
      result.reliable = false;
      result.reason = 'backlog';
    }
    return { ...result, basis: 'elapsed-audio-including-pauses', unit: 'words/minute' };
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
