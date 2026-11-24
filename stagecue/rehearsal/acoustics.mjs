import { clamp, quantile } from '../shared/math.mjs';

const RATE = 8000,
  FRAME = 480,
  HOP = 320,
  STEP = HOP / RATE;
export const VOICE_CUE = '试着让声音更有起伏 🎶';
export const ACOUSTIC_RULE = 'voice-variation-v2';
const range = (values) => (values.length ? quantile(values, 0.9) - quantile(values, 0.1) : null);
const median = (values) => (values.length ? quantile(values, 0.5) : null);
const usable = (f) => f.pitch !== null && f.db >= -48 && f.clipped < 0.02;
const strongRhythm = (m) => m.intervals >= 6 && m.rhythmCv >= 0.65 && m.rhythmRatio >= 2.5;

// Select six observed non-silent seconds, with a ten-second wall-clock limit.
// Keep intervening silence and original timestamps: never join two phrases.
function evidenceWindow(frames, end, since) {
  const fresh = frames.filter((f) => f.end > Math.max(end - 10, since));
  const active = fresh.filter((f) => !f.quiet);
  const start = active.at(-150)?.end ?? fresh[0]?.end ?? end;
  return fresh.filter((f) => f.end >= start);
}

// Cumulative mean normalized difference, first credible minimum (YIN).
// 60 ms of PCM, a 40 ms comparison and 60–400 Hz search. This is periodicity,
// not a speech recognizer or a calibrated probability of human speech.
function feature(x, end) {
  let mean = 0,
    power = 0,
    clipped = 0;
  for (const v of x) {
    mean += v;
    power += v * v;
    if (Math.abs(v) >= 0.98) clipped++;
  }
  const rms = Math.sqrt(Math.max(0, power / FRAME - (mean / FRAME) ** 2));
  const db = 20 * Math.log10(Math.max(rms, 1e-7));
  let pitch = null,
    periodicity = 0;
  if (db > -65 && clipped / FRAME < 0.02) {
    const difference = new Float64Array(135);
    let sum = 0;
    for (let lag = 1; lag <= 134; lag++) {
      let d = 0;
      for (let i = 0; i < 320; i++) d += (x[i] - x[i + lag]) ** 2;
      sum += d;
      difference[lag] = sum ? (d * lag) / sum : 1;
    }
    for (let lag = 20; lag < 133; lag++) {
      if (difference[lag] >= 0.25) continue;
      while (lag < 133 && difference[lag + 1] < difference[lag]) lag++;
      periodicity = 1 - difference[lag];
      const a = difference[lag - 1],
        b = difference[lag],
        c = difference[lag + 1];
      const shift = clamp((a - c) / (2 * (a - 2 * b + c) || 1), -0.5, 0.5);
      pitch = RATE / (lag + shift);
      break;
    }
  }
  return { end, db, pitch, periodicity, clipped: clipped / FRAME };
}

function measure(frames) {
  const active = frames.filter((f) => !f.quiet);
  const voiced = active.filter(usable);
  const pitches = voiced.map((f) => 12 * Math.log2(f.pitch));
  // Compare phrase-level envelope peaks, not every consonant/vowel level change.
  const envelope = [];
  for (let i = 0; i + 12 <= frames.length; i += 5) {
    const part = frames.slice(i, i + 12);
    if (part.some((f) => f.quiet)) continue;
    const levels = part.filter(usable).map((f) => f.db);
    if (levels.length >= 3) envelope.push(quantile(levels, 0.8));
  }
  const peaks = frames.filter((f) => f.pulse);
  const intervals = peaks
    .filter((f) => f.interval && f.end - f.interval >= frames[0].end)
    .map((f) => f.interval);
  const avg = intervals.reduce((a, b) => a + b, 0) / intervals.length;
  const rhythmCv =
    intervals.length >= 4
      ? Math.sqrt(intervals.reduce((n, v) => n + (v - avg) ** 2, 0) / intervals.length) / avg
      : null;
  let pause = 0,
    maxPause = 0;
  for (const f of frames) {
    pause = f.quiet ? pause + STEP : 0;
    maxPause = Math.max(maxPause, pause);
  }
  return {
    start: frames.length ? frames[0].end - STEP : null,
    end: frames.at(-1)?.end ?? null,
    duration: frames.length * STEP,
    analyzedSeconds: active.length * STEP,
    silenceSeconds: (frames.length - active.length) * STEP,
    voicedSeconds: voiced.length * STEP,
    coverage: active.length ? voiced.length / active.length : null,
    pitchRange: pitches.length >= 8 ? range(pitches) : null,
    pitchCenter: median(pitches),
    peakLevel: median(peaks.map((f) => f.db)),
    levelRange: envelope.length >= 3 ? range(envelope) : null,
    levelDb: median(voiced.map((f) => f.db)),
    rhythmCv,
    rhythmCenter: median(intervals),
    rhythmRatio: intervals.length >= 4 ? quantile(intervals, 0.9) / quantile(intervals, 0.1) : null,
    pulses: peaks.length,
    intervals: intervals.length,
    maxPause,
    clipped: active.filter((f) => f.clipped >= 0.02).length / (active.length || 1),
  };
}

// Per-round, bounded features only. The PCM buffer never exceeds one frame;
// sample-clock times are independent of ASR readiness, revisions and UI polling.
export class AcousticCoach {
  constructor() {
    this.reset();
  }
  reset() {
    this.pcm?.fill(0);
    this.frames = [];
    this.baseline = [];
    this.pcm = new Float32Array(FRAME);
    this.length = this.seen = this.output = this.binCount = this.binSum = 0;
    this.rate = this.origin = this.lastEvaluation = this.lastBaseline = null;
    this.lastVoiced = this.lastPeak = this.confirmationAt = this.qualitySince = null;
    this.lastChangeAt = null;
    this.observationStart = this.changeAfter = -Infinity;
    this.quietFrames = this.resetCount = 0;
    this.suspended = this.resetReason = null;
    this.cuePitch = this.cueLevel = this.cueRhythm = null;
    this.pauseWithdrawn = this.pendingChange = false;
    this.remind = false;
    this.state = {
      status: 'collecting',
      remind: false,
      reason: '等待连续、清晰的人声。',
      ruleVersion: ACOUSTIC_RULE,
    };
  }
  feed(samples, { sampleRate, startSample, audioOrigin }) {
    if (
      !Number.isFinite(sampleRate) ||
      sampleRate < RATE ||
      !Number.isInteger(startSample) ||
      startSample < 0 ||
      !Number.isFinite(audioOrigin) ||
      !samples.length
    )
      return;
    if (
      this.rate !== null &&
      (this.rate !== sampleRate || this.origin !== audioOrigin || this.seen !== startSample)
    ) {
      this.reset();
      this.state = {
        ...this.state,
        status: 'unavailable',
        reason: '收音时间不连续，重新积累声音依据。',
      };
    }
    if (this.rate === null) {
      this.rate = sampleRate;
      this.origin = audioOrigin;
      this.seen = startSample;
      this.output = Math.floor((startSample * RATE) / sampleRate);
    }
    // Box integration retains the fractional boundary across 44.1/48 kHz blocks.
    for (const sample of samples) {
      this.binSum += sample;
      this.binCount++;
      this.seen++;
      if ((this.seen * RATE) / sampleRate < this.output + 1) continue;
      this.pcm[this.length++] = this.binSum / this.binCount;
      this.binSum = this.binCount = 0;
      this.output++;
      if (this.length < FRAME) continue;
      const end = audioOrigin + this.output / RATE;
      this.observe(feature(this.pcm, end));
      this.pcm.copyWithin(0, HOP);
      this.length -= HOP;
      while (this.frames[0]?.end < end - 120) this.frames.shift();
      if (this.lastEvaluation === null || end - this.lastEvaluation >= 0.119) {
        this.evaluate(end);
      }
    }
  }
  observe(f) {
    const frames = this.frames;
    f.quiet = false;
    f.speech = usable(f);
    frames.push(f);
    this.quietFrames = f.db < -65 && f.pitch === null ? this.quietFrames + 1 : 0;
    if (this.quietFrames >= 3)
      for (const part of frames.slice(this.quietFrames === 3 ? -3 : -1)) {
        part.quiet = true;
        part.speech = false;
      }
    if (usable(f)) {
      // Bridge only observed, short unvoiced intervals, without inventing F0.
      if (this.lastVoiced !== null && f.end - this.lastVoiced <= 0.36 + 1e-7) {
        const gap = frames.filter((v) => v.end > this.lastVoiced && v.end < f.end);
        if (gap.every((v) => !v.quiet && v.pitch === null && v.clipped < 0.02))
          for (const v of gap) v.speech = true;
      }
      this.lastVoiced = f.end;
    }
    const local = frames.slice(-3).filter(usable),
      previous = frames.at(-4);
    f.pitchCenter =
      usable(f) && local.length >= 2 ? median(local.map((v) => 12 * Math.log2(v.pitch))) : null;
    f.pitchMotion =
      f.pitchCenter !== null &&
      previous?.pitchCenter != null &&
      Math.abs(f.pitchCenter - previous.pitchCenter) >= 0.35;
    f.change = false;
    // Confirm each peak once, using two right frames and its original time.
    const part = frames.slice(-5),
      peak = part[2];
    if (
      part.length !== 5 ||
      !usable(peak) ||
      part.some((v) => v.quiet) ||
      peak.end - (this.lastPeak?.end ?? -Infinity) < 0.16 - 1e-7 ||
      peak.db < part[1].db ||
      peak.db <= part[3].db ||
      peak.db - Math.min(...frames.slice(-8, -2).map((v) => v.db), part[4].db) < 1.5
    )
      return;
    peak.pulse = true;
    peak.confirmedAt = f.end;
    const before = this.lastPeak;
    if (before) {
      const between = frames.filter((v) => v.end > before.end && v.end <= peak.end);
      if (peak.end - before.end <= 6 && between.every((v) => !v.quiet && v.speech)) {
        peak.interval = peak.end - before.end;
        if (Math.abs(peak.db - before.db) >= 2.5) {
          peak.levelChange = true;
        }
        if (
          before.interval &&
          Math.max(peak.interval / before.interval, before.interval / peak.interval) >= 1.8
        ) {
          peak.rhythmChange = true;
        }
      }
    }
    this.lastPeak = peak;
  }
  clearDecision(end, reason) {
    this.observationStart = end;
    this.confirmationAt = this.qualitySince = null;
    this.remind = false;
    this.cuePitch = this.cueLevel = this.cueRhythm = null;
    this.resetReason = reason;
    this.resetCount++;
  }
  evaluate(end) {
    if (this.lastEvaluation !== null && end <= this.lastEvaluation) return;
    const previousEvaluation = this.lastEvaluation ?? -Infinity;
    this.lastEvaluation = end;
    const tail = this.frames.filter((f) => f.end > end - 1.4),
      recent = measure(tail);
    const freshVoice = tail.filter((f) => f.end > previousEvaluation && usable(f));
    const quietFor = this.quietFrames >= 3 ? this.quietFrames * STEP : 0;
    const soft =
      median(tail.map((f) => f.db)) < -48 &&
      tail.filter((f) => f.pitch !== null && f.db < -48).length >= 4;
    const noise =
      tail.filter((f) => f.pitch === null && f.db > -48).length / (tail.length || 1) > 0.8;
    const unvoicedSeconds =
      tail.filter((f) => f.end > (this.lastVoiced ?? -Infinity) && !f.quiet).length * STEP;
    const lostPitch = !quietFor && unvoicedSeconds >= 0.8;
    const bad = recent.clipped > 0.08 || noise || soft || lostPitch;
    let status, reason;
    if (bad) {
      if (this.suspended !== 'quality') {
        this.clearDecision(end, soft ? 'soft' : 'quality');
        this.changeAfter = end;
        this.lastChangeAt = null;
      }
      this.suspended = 'quality';
      status = soft ? 'soft' : 'unavailable';
      reason = soft
        ? '轻声或信号偏弱，暂不判断声音变化；轻声本身不是问题。'
        : '噪声、削波或音高依据不足，已撤下提示；恢复后重新积累。';
    } else if (quietFor) {
      if (quietFor >= 0.8 - 1e-7) {
        this.remind = false;
        this.confirmationAt = null;
        if (!this.pauseWithdrawn) this.changeAfter = end;
        this.pauseWithdrawn = true;
      }
      if (quietFor > 2 + STEP + 1e-7 && this.suspended !== 'long-pause') {
        this.clearDecision(end, 'long-pause');
        this.suspended = 'long-pause';
      }
      status = this.remind ? 'low-variation' : 'pause';
      reason =
        quietFor > 2
          ? '较长停顿，下一段重新积累；停顿本身不是声音变化不足。'
          : this.remind
            ? '短换气中，保留此前的低变化提示；停顿不计入讲话时间。'
            : '停顿中，保留仍新鲜的讲话依据；恢复后需新的讲话确认。';
    } else {
      this.pauseWithdrawn = false;
      if (['quality', 'long-pause', 'stale', 'off'].includes(this.suspended) && freshVoice.length) {
        this.clearDecision(freshVoice[0].end - STEP, 'input-resumed');
        this.changeAfter = freshVoice[0].end - STEP;
        this.lastChangeAt = null;
        this.suspended = null;
      }
    }
    const baselinePitch =
      this.baseline.length >= 8
        ? quantile(
            this.baseline.map((v) => v.pitchRange),
            0.75,
          )
        : null;
    const baselineLevel =
      this.baseline.length >= 8
        ? quantile(
            this.baseline.map((v) => v.levelRange),
            0.75,
          )
        : null;
    // Bounded baseline can relax these limits, never normalize a flat opening.
    const pitchLimit = baselinePitch === null ? 3.5 : clamp(baselinePitch * 0.65, 3.5, 4);
    const levelLimit = baselineLevel === null ? 6 : clamp(baselineLevel * 0.7, 6, 6.5);
    let m = measure(evidenceWindow(this.frames, end, this.observationStart));
    const rhythmStrong = strongRhythm(m);
    // Broader entry ranges must not also delay response to fresh expression.
    const pitchStrong = recent.pitchRange !== null && recent.pitchRange > 4.3;
    const levelStrong = recent.levelRange !== null && recent.levelRange > 7.4;
    // Entry also rejects an unfolding contrast; old tail peaks alone cannot block it.
    const entryChanging =
      (recent.pitchRange > 2.8 && tail.some((f) => f.end > end - 0.2 && f.pitchMotion)) ||
      (recent.levelRange > 4.9 && tail.some((f) => f.confirmedAt > end - 0.2 && f.levelChange));
    if (!bad && !quietFor) {
      for (const f of tail) {
        if (f.end <= this.changeAfter || f.end <= previousEvaluation) continue;
        const departed =
          this.remind &&
          usable(f) &&
          this.cuePitch !== null &&
          Math.abs(12 * Math.log2(f.pitch) - this.cuePitch) > pitchLimit + 1;
        if ((pitchStrong && f.pitchMotion) || departed) {
          f.change = true;
          this.lastChangeAt = Math.max(this.lastChangeAt ?? -Infinity, f.end);
        }
      }
      // Completed peak/interval evidence arrives once; credit its source span.
      for (const peak of tail.filter((f) => f.confirmedAt > previousEvaluation)) {
        const levelAnchor = this.remind ? this.cueLevel : m.peakLevel;
        const levelDeparture = levelAnchor === null ? 0 : Math.abs(peak.db - levelAnchor);
        const departed = this.remind && this.cueLevel !== null && levelDeparture > 6.4;
        const newRhythm =
          this.remind &&
          this.cueRhythm !== null &&
          peak.interval &&
          Math.max(peak.interval / this.cueRhythm, this.cueRhythm / peak.interval) >= 1.8;
        const span =
          (rhythmStrong && peak.rhythmChange) || newRhythm
            ? Math.min(peak.interval, 0.4)
            : // A peak back at the prior typical level must not inherit the old
              // accent's contrast for another whole syllable.
              (levelStrong && peak.levelChange && levelDeparture >= 2.5) || departed
              ? Math.min(peak.interval, 0.24)
              : 0;
        if (!span) continue;
        for (const f of tail.filter(
          (f) => f.end > Math.max(this.changeAfter, peak.end - span) && f.end <= peak.end,
        )) {
          f.change = true;
          this.lastChangeAt = Math.max(this.lastChangeAt ?? -Infinity, f.end);
        }
      }
    }
    const changeSeconds = tail.filter((f) => f.end > this.changeAfter && f.change).length * STEP;
    const pending = this.lastChangeAt !== null && end - this.lastChangeAt <= 0.2 + 1e-7;
    if (pending && !this.pendingChange) this.confirmationAt = null;
    this.pendingChange = pending;
    if (
      !bad &&
      !quietFor &&
      changeSeconds >= 0.6 - 1e-7 &&
      pending &&
      this.suspended !== 'changed'
    ) {
      this.clearDecision(end, 'sustained-variation');
      this.changeAfter = end;
      this.suspended = 'changed';
    }
    if (this.suspended === 'changed' && !bad && !quietFor) {
      if (!pending && freshVoice.length) {
        this.clearDecision(this.lastChangeAt ?? end, 'variation-ended');
        this.suspended = null;
      } else {
        status = 'varied';
        reason = '新增音高、响度或节奏变化已持续得到支持，已撤下低变化提示。';
      }
    }
    m = measure(evidenceWindow(this.frames, end, this.observationStart));
    const speechSeconds =
      this.frames.filter(
        (f) => f.end > Math.max(end - 10, this.observationStart) && f.speech && !f.quiet,
      ).length * STEP;
    const reliable =
      m.coverage !== null && m.coverage >= 0.45 && m.voicedSeconds >= 2.4 && m.clipped < 0.03;
    const rhythmVeto = strongRhythm(m);
    const low =
      reliable &&
      m.pulses >= 3 &&
      m.pitchRange <= pitchLimit &&
      m.levelRange !== null &&
      m.levelRange <= levelLimit &&
      !rhythmVeto;
    const blockedReasons = [];
    if (!reliable) blockedReasons.push('pitch-quality');
    if (m.pulses < 3) blockedReasons.push('speech-modulation');
    if (m.pitchRange > pitchLimit) blockedReasons.push('pitch-range');
    if (m.levelRange === null || m.levelRange > levelLimit) blockedReasons.push('level-range');
    if (rhythmVeto) blockedReasons.push('rhythm-change');
    if (speechSeconds < 5.5) blockedReasons.push('speech-duration');
    if (pending || entryChanging) blockedReasons.push('new-change');
    if (!status && !this.suspended) {
      if (this.remind && !reliable) this.qualitySince ??= end;
      else this.qualitySince = null;
      if (this.qualitySince !== null && end - this.qualitySince >= 0.4) {
        this.clearDecision(end, 'pitch-quality');
        this.suspended = 'quality';
        status = 'unavailable';
        reason = '有效音高覆盖持续不足，已撤下提示；不据此评价表达。';
      } else {
        if (!low || pending || entryChanging || speechSeconds < 5.5) this.confirmationAt = null;
        else if (freshVoice.length) this.confirmationAt ??= end;
        const confirmed =
          this.confirmationAt === null
            ? 0
            : this.frames.filter((f) => f.end > this.confirmationAt && f.speech && !f.quiet)
                .length * STEP;
        if (
          !this.remind &&
          low &&
          !pending &&
          !entryChanging &&
          freshVoice.length &&
          confirmed >= 0.6 - 1e-7
        ) {
          this.remind = true;
          this.cuePitch = m.pitchCenter;
          this.cueLevel = m.peakLevel;
          this.cueRhythm = m.intervals >= 4 ? m.rhythmCenter : null;
        }
        status = this.remind
          ? 'low-variation'
          : !reliable || speechSeconds < 5.5 || m.pulses < 3
            ? 'collecting'
            : low && !pending && !entryChanging
              ? 'collecting'
              : 'varied';
        reason = this.remind
          ? '近期音高和响度变化较少' +
            (m.rhythmCv === null ? '；节奏依据不足，未据此评价节奏' : '，结合可用节奏依据判断') +
            '；有意平稳表达时可以忽略。'
          : !reliable
            ? '有效音高时长或覆盖不足，继续观察；没有音高不等于停顿。'
            : speechSeconds < 5.5
              ? '正在积累讲话时间；正常停顿不清空仍新鲜的证据。'
              : m.pulses < 3
                ? '缺少足够语音调制依据，暂不判断；稳定纯音不作为平读。'
                : pending || entryChanging
                  ? '正在核对新的声音变化；单次起伏不清空已有讲话累计。'
                  : m.pitchRange > pitchLimit
                    ? '当前音高范围尚不支持低变化；不评价整场表现。'
                    : m.levelRange === null || m.levelRange > levelLimit
                      ? '当前响度包络尚不支持低变化，或响度依据不足。'
                      : rhythmVeto
                        ? '可用节奏间隔显示较明显变化，暂不提示持续低变化。'
                        : '低变化证据已积累，等待新增讲话完成短确认。';
      }
    }
    if (!status) {
      status = 'collecting';
      reason = '等待新的可靠讲话；不复用失效之前的证据。';
    }
    if (this.observationStart >= end) m = measure([]);
    if (
      !this.suspended &&
      !quietFor &&
      reliable &&
      m.pulses >= 3 &&
      speechSeconds >= 5.5 &&
      (this.lastBaseline === null || end - this.lastBaseline >= 1)
    ) {
      this.baseline.push({ end, pitchRange: m.pitchRange, levelRange: m.levelRange });
      this.baseline = this.baseline.filter((v) => v.end >= end - 120);
      this.lastBaseline = end;
    }
    const confirmationSeconds =
      this.confirmationAt === null
        ? 0
        : Math.min(
            0.6,
            this.frames.filter((f) => f.end > this.confirmationAt && f.speech && !f.quiet).length *
              STEP,
          );
    this.state = {
      status,
      reason,
      remind: this.remind,
      ruleVersion: ACOUSTIC_RULE,
      ...m,
      end,
      speechSeconds: this.observationStart >= end ? 0 : speechSeconds,
      continuousSeconds: this.observationStart >= end ? 0 : speechSeconds,
      confirmationSeconds,
      quietSeconds: quietFor,
      changeSeconds,
      lastChangeAt: this.lastChangeAt,
      resetReason: this.resetReason,
      resetCount: this.resetCount,
      blockedReasons,
      pitchLimit,
      levelLimit,
      baselineWindows: this.baseline.length,
      recent,
      trend: measure(this.frames.filter((f) => f.end > end - 30)),
    };
  }
  snapshot(now, enabled = true) {
    if (!enabled || (this.state.end !== undefined && now - this.state.end > 0.65)) {
      const status = enabled ? 'stale' : 'off';
      if (this.suspended !== status) this.clearDecision(this.state.end ?? now, status);
      this.suspended = status;
      this.changeAfter = this.state.end ?? now;
      this.lastChangeAt = null;
      this.state = {
        ...this.state,
        remind: false,
        status,
        speechSeconds: 0,
        continuousSeconds: 0,
        confirmationSeconds: 0,
        reason: enabled ? '声音依据已过期，等待新的收音。' : '声音分析未启用。',
      };
    }
    return {
      ...this.state,
      age: Number.isFinite(this.state.end) ? Math.max(0, now - this.state.end) : null,
    };
  }
}

export function acousticEvidence(state) {
  const {
    pitchRange,
    levelRange,
    rhythmCv,
    start,
    end,
    voicedSeconds,
    coverage,
    analyzedSeconds,
    speechSeconds,
    confirmationSeconds,
  } = state;
  if (pitchRange === null || !Number.isFinite(pitchRange)) return state.reason;
  return `${state.reason} 第 ${start.toFixed(1)}–${end.toFixed(1)} 秒：音高范围 ${pitchRange.toFixed(1)} 半音，响度包络变化 ${levelRange === null ? '待积累' : levelRange.toFixed(1) + ' dB'}，节奏间隔差异 ${rhythmCv === null ? '依据不足' : Math.round(rhythmCv * 100) + '%'}；有效音高 ${voicedSeconds.toFixed(1)}/${analyzedSeconds.toFixed(1)} 秒非静音采样（${Math.round(coverage * 100)}%，不含确认静音）；讲话累计 ${speechSeconds.toFixed(1)} 秒，触发确认 ${confirmationSeconds.toFixed(1)}/0.6 秒。这些是声学估计，不是语义强调或表达质量评分。`;
}
