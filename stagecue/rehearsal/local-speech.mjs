const RATE = 16000;
const BLOCK = 3200;
const MAX_BUFFER = 3 * RATE;
const aborted = () => new DOMException('已取消', 'AbortError');

// Keep the fractional sampling position across worklet blocks (including 44.1 kHz).
export class StreamingResampler {
  constructor(sampleRate) {
    this.rate = sampleRate;
    this.seen = 0;
    this.output = 0;
    this.last = 0;
  }
  push(samples, startSample) {
    if (startSample !== this.seen) throw new Error('音频采样不连续，字幕已暂停。');
    const end = this.seen + samples.length;
    const values = [];
    while ((this.output * this.rate) / RATE <= end - 1) {
      const position = (this.output * this.rate) / RATE;
      const left = Math.floor(position),
        fraction = position - left;
      const a = left < this.seen ? this.last : samples[left - this.seen];
      const b = fraction ? samples[left + 1 - this.seen] : a;
      values.push(a + (b - a) * fraction);
      this.output++;
    }
    this.seen = end;
    this.last = samples.at(-1) ?? this.last;
    return Float32Array.from(values);
  }
}

// A result is a complete revision of one utterance, never an append-only delta.
export class CaptionRevisions {
  constructor() {
    this.results = new Map();
  }
  accept(event, sessionId) {
    if (typeof event?.sessionId === 'string' && event.sessionId !== sessionId) return false;
    if (
      !event ||
      event.sessionId !== sessionId ||
      typeof event.resultId !== 'string' ||
      !event.resultId ||
      !Number.isInteger(event.revision) ||
      event.revision < 1 ||
      !['partial', 'stable', 'final'].includes(event.state) ||
      typeof event.text !== 'string' ||
      (event.displayText !== undefined &&
        (typeof event.displayText !== 'string' ||
          event.displayText.length !== event.text.length ||
          event.displayText.toLowerCase() !== event.text.toLowerCase())) ||
      !Number.isFinite(event.start) ||
      !Number.isFinite(event.end) ||
      event.start < 0 ||
      event.end < event.start ||
      !Number.isFinite(event.audioEnd) ||
      event.audioEnd < event.end
    )
      throw new Error('本机字幕服务返回了无效的修订或音频时间，字幕已暂停。');
    const previous = this.results.get(event.resultId);
    if (previous && (previous.state === 'final' || event.revision <= previous.revision))
      return false;
    if (
      !Array.isArray(event.words) ||
      !Number.isInteger(event.stableWordCount) ||
      event.stableWordCount < 0 ||
      event.stableWordCount > event.words.length ||
      (event.state === 'final' && event.stableWordCount !== event.words.length) ||
      (event.state === 'partial' && event.stableWordCount !== 0) ||
      (event.state === 'stable' && event.stableWordCount === 0) ||
      typeof event.stableText !== 'string'
    )
      throw new Error('本机字幕服务返回了无效的稳定词前缀，字幕已暂停。');
    let lastStart = event.start,
      lastEnd = event.start;
    for (const word of event.words) {
      if (!word || typeof word.text !== 'string' || !word.text.trim())
        throw new Error('本机字幕服务返回了无效的单词记录，字幕已暂停。');
      // Missing model timings are legitimate unknowns; the pace consumer can
      // decline a judgement without losing the transcript. Never invent an end.
      for (const key of ['start', 'end']) {
        const time = word[key];
        if (
          time !== null &&
          (!Number.isFinite(time) || time < event.start || time > event.audioEnd)
        )
          throw new Error('本机字幕服务返回了无效的单词音频时间，字幕已暂停。');
      }
      if (
        (word.start !== null && word.start < lastStart) ||
        (word.end !== null && word.end < lastEnd) ||
        (word.start !== null && word.end !== null && word.end < word.start)
      )
        throw new Error('本机字幕服务返回了倒序的单词音频时间，字幕已暂停。');
      if (word.start !== null) lastStart = word.start;
      if (word.end !== null) lastEnd = word.end;
    }
    const prefix = event.words
      .slice(0, event.stableWordCount)
      .map((word) => word.text.trim())
      .join(' ');
    if (prefix.toLowerCase() !== event.stableText.toLowerCase())
      throw new Error('本机字幕服务返回了不一致的稳定词前缀，字幕已暂停。');
    this.results.set(event.resultId, event);
    return true;
  }
}

function encode(samples) {
  const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

export class LocalSpeech {
  constructor({
    onEvent,
    onStatus,
    onObservation = () => {},
    onProgress = () => {},
    onGap = () => {},
    fetchImpl = (...args) => fetch(...args),
  }) {
    Object.assign(this, {
      onEvent,
      onStatus,
      onObservation,
      onProgress,
      onGap,
      fetchImpl,
      generation: 0,
    });
    this.queue = [];
    this.buffered = 0;
    this.active = false;
  }
  async request(action, data, { signal = this.controller?.signal, keepalive = false } = {}) {
    const response = await this.fetchImpl(`/api/rehearsal/speech/${action}`, {
      method: action === 'status' ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', 'x-stagecue-speech-token': this.token || '' },
      ...(action === 'status' ? {} : { body: JSON.stringify(data) }),
      signal,
      keepalive,
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || result.message || '本机字幕服务请求失败。');
    return result;
  }
  async prepare() {
    this.cancel();
    const generation = this.generation;
    const controller = (this.controller = new AbortController());
    this.revisions = new CaptionRevisions();
    this.failed = false;
    this.sent = 0;
    this.received = 0;
    this.lastResultAt = null;
    this.onStatus('loading', '正在准备本机英文字幕…');
    const timeout = setTimeout(() => controller.abort(), 90000);
    try {
      for (;;) {
        const status = await this.request('status');
        if (generation !== this.generation) throw aborted();
        this.token = status.token;
        this.engine = status.engine;
        if (status.state === 'ready') break;
        if (status.state === 'error') throw new Error(status.message || '本机英文字幕服务不可用。');
        await new Promise((resolve) => setTimeout(resolve, 300));
        if (generation !== this.generation || controller.signal.aborted) throw aborted();
      }
      this.active = true;
      this.onStatus('active', '本机英文字幕已就绪');
    } catch (error) {
      if (generation === this.generation) {
        this.failed = true;
        this.onStatus(
          'error',
          error.name === 'AbortError' ? '本机英文字幕准备超时。' : error.message,
        );
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }
  feed(samples, { sampleRate, startSample, audioOrigin }) {
    if (!this.active) return;
    try {
      if (!this.resampler) {
        this.resampler = new StreamingResampler(sampleRate);
        this.captureOrigin = audioOrigin;
        this.sampleOffset = startSample;
        this.audioOrigin = audioOrigin + startSample / sampleRate;
        this.committedEnd = this.audioOrigin;
        this.sessionId = crypto.randomUUID();
        if (startSample > 0)
          this.onGap({
            start: audioOrigin,
            end: this.audioOrigin,
            text: '',
            valid: false,
            reason: '字幕准备期间的收音未转写；声音分析已独立运行。',
          });
      }
      if (sampleRate !== this.resampler.rate || audioOrigin !== this.captureOrigin)
        throw new Error('收音时间基准发生变化，字幕已暂停。');
      const block = this.resampler.push(samples, startSample - this.sampleOffset);
      this.queue.push(block);
      this.buffered += block.length;
      this.received += block.length;
      if (this.buffered + (this.inFlight || 0) > MAX_BUFFER)
        throw new Error('本机识别积压超过 3 秒，字幕和语速判断已暂停。请结束后重试。');
      this.observe();
      this.progress();
      this.pump();
    } catch (error) {
      this.fail(error);
    }
  }
  progress() {
    // Successful audio requests advance even when the recognizer emits no text.
    // This is accepted-audio progress, not a promise that its last word is stable.
    this.onProgress({
      audioOrigin: this.captureOrigin,
      capturedEnd: this.audioOrigin + this.received / RATE,
      processedEnd: this.audioOrigin + this.sent / RATE,
    });
  }
  observe(event) {
    if (event) {
      this.lastResultAt = performance.now();
      this.lastEvent = event;
    }
    this.onObservation({
      kind: 'asr',
      status: 'active',
      at: performance.now(),
      inferenceMs: event?.inferenceMs ?? null,
      measurements: {
        queueDepth: Math.ceil(this.buffered / BLOCK),
        busy: !!this.processing,
        bufferSeconds: (this.buffered + (this.inFlight || 0)) / RATE,
        sampleEnd: (this.audioOrigin || 0) + this.received / RATE,
        resultAt: this.lastResultAt,
        resultStart: this.lastEvent?.start ?? null,
        resultEnd: this.lastEvent?.end ?? null,
        ...(event ? { start: event.start, end: event.end } : {}),
      },
    });
  }
  take(count) {
    const block = new Float32Array(count);
    let offset = 0;
    while (offset < count) {
      const first = this.queue[0],
        length = Math.min(first.length, count - offset);
      block.set(first.subarray(0, length), offset);
      offset += length;
      if (length === first.length) this.queue.shift();
      else this.queue[0] = first.slice(length);
      first.fill(0);
    }
    this.buffered -= count;
    return block;
  }
  dispatch(events = []) {
    for (const event of events) {
      if (!this.revisions.accept(event, this.sessionId)) continue;
      if (event.state === 'final') this.committedEnd = event.end;
      this.observe(event);
      this.onEvent({ ...event, valid: true });
    }
  }
  pump() {
    if (this.processing || this.failed || !this.sessionId) return this.processing;
    const generation = this.generation;
    this.processing = (async () => {
      if (!this.started) {
        await this.request('start', { sessionId: this.sessionId, audioOrigin: this.audioOrigin });
        if (generation !== this.generation) return;
        this.started = true;
      }
      while (this.buffered >= BLOCK || (this.ending && this.buffered)) {
        const block = this.take(Math.min(BLOCK, this.buffered));
        this.inFlight = block.length;
        const result = await this.request('audio', {
          sessionId: this.sessionId,
          startSample: this.sent,
          audio: encode(block),
        });
        block.fill(0);
        if (generation !== this.generation) return;
        this.sent += this.inFlight;
        this.inFlight = 0;
        this.dispatch(result.events);
        if (generation !== this.generation) return;
        this.progress();
      }
    })()
      .catch((error) => {
        if (generation === this.generation) this.fail(error);
      })
      .finally(() => {
        if (generation === this.generation) this.processing = null;
      });
    return this.processing;
  }
  fail(error) {
    const start = this.committedEnd ?? this.audioOrigin ?? 0;
    const end = (this.audioOrigin || 0) + this.received / RATE;
    this.cancel();
    this.failed = true;
    this.onGap({ start, end, text: '', valid: false, reason: error.message });
    this.onStatus('error', error.message);
  }
  async finish() {
    if (!this.active && !this.sessionId) {
      const incomplete = !!this.failed || !!this.controller;
      this.cancel();
      return { incomplete };
    }
    this.active = false;
    this.ending = true;
    const generation = this.generation;
    const timeout = setTimeout(() => {
      if (generation === this.generation)
        this.fail(new Error('最后一段字幕等待超时，仅保留已完成结果。'));
    }, 20000);
    try {
      await this.pump();
      // A pending startup or request may have ended before the last short block was queued.
      if (this.buffered) await this.pump();
      if (generation !== this.generation || this.failed) return { incomplete: true };
      if (this.sessionId) {
        const result = await this.request('finish', { sessionId: this.sessionId });
        if (generation !== this.generation) return { incomplete: true };
        this.dispatch(result.events);
        if (generation !== this.generation) return { incomplete: true };
        this.progress();
      }
      return { incomplete: false };
    } catch (error) {
      if (generation === this.generation) this.fail(error);
      return { incomplete: true };
    } finally {
      clearTimeout(timeout);
      if (generation === this.generation) this.cancel();
    }
  }
  cancel() {
    const sessionId = this.sessionId;
    this.generation++;
    this.active = false;
    this.controller?.abort();
    this.controller = null;
    if (sessionId)
      this.request('cancel', { sessionId }, { signal: null, keepalive: true }).catch(() => {});
    for (const block of this.queue) block.fill(0);
    this.queue = [];
    this.buffered = 0;
    this.inFlight = 0;
    this.processing = null;
    this.resampler = null;
    this.captureOrigin = this.sampleOffset = null;
    this.lastEvent = null;
    this.committedEnd = null;
    this.sessionId = null;
    this.started = false;
    this.ending = false;
  }
}
