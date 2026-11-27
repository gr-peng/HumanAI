import { resample } from '../shared/audio.mjs';
import { assets } from '../shared/runtime/assets.mjs';
import { createPoseModel } from '../shared/runtime/models.mjs';
import { captureVideoFrame } from './video-frame.mjs';
import { voiceStats } from './coaching.mjs';
const abort = () => new DOMException('已取消', 'AbortError');
export function deviceError(error, label) {
  if (error.name === 'NotAllowedError')
    return `${label}权限未允许。请在地址栏的网站权限中允许访问，再重新开始。`;
  if (error.name === 'NotFoundError') return `未找到${label}，请连接设备后重试。`;
  if (error.name === 'NotReadableError') return `${label}暂时不可用，可能正在被其他应用占用。`;
  return `${label}：${error.message || '启动失败，请重试。'}`;
}

export class PoseInput {
  constructor(video, { onFrame, onStatus, onReady, now, onObservation = () => {} }) {
    Object.assign(this, {
      video,
      onFrame,
      onStatus,
      onReady,
      now,
      onObservation,
      generation: 0,
      active: false,
    });
  }
  observe(status, details = {}) {
    this.onObservation({
      kind: 'pose',
      status,
      at: performance.now(),
      points: null,
      poseConnections: [],
      ...details,
    });
  }
  async start(_language, { streamFor } = {}) {
    const generation = ++this.generation;
    try {
      this.onStatus('permission', '等待摄像头权限…');
      this.observe('loading', { message: '等待摄像头权限' });
      const stream = await (streamFor?.('video') ??
        navigator.mediaDevices.getUserMedia({
          video: {
            width: { ideal: 960 },
            height: { ideal: 720 },
            frameRate: { ideal: 24, max: 30 },
            facingMode: 'user',
          },
          audio: false,
        }));
      if (generation !== this.generation) {
        stream.getTracks().forEach((t) => t.stop());
        throw abort();
      }
      this.stream = stream;
      this.video.srcObject = stream;
      await this.video.play();
      if (generation !== this.generation) throw abort();
      this.onEnded = () => {
        this.stop();
        this.onStatus('error', '摄像头已断开，视觉反馈已暂停。');
        this.observe('error', { message: '摄像头已断开' });
      };
      stream.getTracks().forEach((t) => t.addEventListener('ended', this.onEnded));
      this.active = true;
      this.last = -Infinity;
      this.lastVideo = -1;
      this.poseInterval = 80;
      this.onReady();
      this.onStatus('active', '摄像头已连接');
      // Preview and Face can use the stream while Pose loads or if it fails.
      // Only stop() owns the shared camera tracks; model errors release Pose alone.
      void this.startPose(generation);
    } catch (error) {
      if (generation === this.generation) {
        this.stop();
        this.observe('error', { message: error.message });
      }
      throw error;
    }
  }
  async startPose(generation) {
    this.observe('loading', { message: '加载本地姿态模型' });
    try {
      const model = await createPoseModel(
        {
          runningMode: 'VIDEO',
          numPoses: 1,
          minPoseDetectionConfidence: 0.6,
          minPosePresenceConfidence: 0.6,
          minTrackingConfidence: 0.6,
        },
        () => generation === this.generation,
      );
      if (!model) return;
      if (generation !== this.generation) {
        model.close();
        return;
      }
      this.model = model;
      this.poseConnections = model.constructor.POSE_CONNECTIONS || [];
      this.loop();
    } catch (error) {
      if (generation !== this.generation) return;
      this.stopPose();
      this.observe('error', { message: error.message });
    }
  }
  loop = () => {
    if (!this.active || !this.model) return;
    const timestamp = performance.now();
    if (
      timestamp - this.last >= (this.poseInterval ?? 80) &&
      this.video.readyState >= 2 &&
      this.video.currentTime !== this.lastVideo
    ) {
      this.last = timestamp;
      this.lastVideo = this.video.currentTime;
      try {
        this.inputFrame = captureVideoFrame(this.video, this.inputFrame);
        const result = this.model.detectForVideo(this.inputFrame, timestamp);
        const points = result.landmarks[0] || null;
        const inferenceMs = performance.now() - timestamp;
        this.poseInterval = Math.max(80, Math.min(200, inferenceMs * 2));
        this.observe(points ? 'active' : 'missing', {
          at: timestamp,
          inferenceMs,
          points,
          poseConnections: this.poseConnections || [],
          measurements: {
            frameTime: this.video.currentTime,
            aspectRatio: this.video.videoWidth / this.video.videoHeight,
            sourceWidth: this.video.videoWidth,
            sourceHeight: this.video.videoHeight,
            landmarkCount: points?.length || 0,
          },
        });
        const world = result.worldLandmarks?.[0];
        this.onFrame(points, this.now(), this.video.videoWidth / this.video.videoHeight, world);
      } catch (error) {
        this.stopPose();
        this.observe('error', { message: error.message });
        return;
      }
    }
    this.frame = requestAnimationFrame(this.loop);
  };
  stop() {
    this.generation++;
    this.active = false;
    this.stream?.getTracks().forEach((t) => {
      t.removeEventListener('ended', this.onEnded);
      t.stop();
    });
    this.stream = null;
    this.video.srcObject = null;
    this.stopPose();
    this.observe('off');
  }
  stopPose() {
    cancelAnimationFrame(this.frame);
    this.model?.close();
    this.model = null;
    this.inputFrame = undefined;
    this.poseConnections = [];
    this.onFrame(null, this.now(), 4 / 3);
  }
}

export class AudioInput {
  constructor({
    onLevel,
    onResult,
    onPartial = () => {},
    onSamples = () => {},
    onStatus,
    onReady,
    now,
    onObservation = () => {},
  }) {
    Object.assign(this, {
      onLevel,
      onResult,
      onPartial,
      onSamples,
      onStatus,
      onReady,
      onObservation,
      now,
      generation: 0,
      requestId: 0,
      active: false,
      chunks: [],
      count: 0,
      voiceSamples: 0,
      queue: [],
      processing: false,
      previewAt: 0,
    });
  }
  observe(kind, status, details = {}) {
    this.onObservation({
      kind,
      status,
      at: performance.now(),
      ...details,
    });
  }
  observeAsr(status, details = {}) {
    if (status === 'loading' || status === 'off') this.lastAsrResult = null;
    if (Number.isFinite(details.inferenceMs))
      this.lastAsrResult = {
        inferenceMs: details.inferenceMs,
        resultAt: performance.now(),
        resultStart: details.measurements?.start,
        resultEnd: details.measurements?.end,
      };
    this.observe('asr', status, {
      inferenceMs: this.lastAsrResult?.inferenceMs ?? null,
      ...details,
      measurements: {
        queueDepth: this.queue.length + (this.partialJob ? 1 : 0),
        busy: this.processing,
        resultAt: this.lastAsrResult?.resultAt ?? null,
        resultStart: this.lastAsrResult?.resultStart ?? null,
        resultEnd: this.lastAsrResult?.resultEnd ?? null,
        ...details.measurements,
      },
    });
  }
  request(data, type, timeoutMs = 90000) {
    const worker = this.worker,
      id = ++this.requestId;
    return new Promise((resolve, reject) => {
      const finish = (err, value) => {
        clearTimeout(timer);
        worker.onmessage = null;
        worker.onerror = null;
        this.pending = null;
        err ? reject(err) : resolve(value);
      };
      const timer = setTimeout(
        () => finish(new Error('本地语音识别超时，请结束后重新开始。')),
        timeoutMs,
      );
      this.pending = finish;
      worker.onmessage = ({ data: message }) => {
        if (message.id !== id) return;
        if (message.type === 'progress' && !this.active)
          this.onStatus('loading', '加载本地语音模型…');
        if (message.type === type) finish(null, message);
        if (message.type === 'error') finish(new Error(message.error));
      };
      worker.onerror = (e) => finish(new Error(e.message || '语音线程启动失败'));
      worker.postMessage({ ...data, id }, data.audio ? [data.audio] : []);
    });
  }
  async start(language, { transcribe = true, streamFor } = {}) {
    const generation = ++this.generation;
    this.language = language;
    this.transcribe = transcribe;
    this.chunks = [];
    this.count = 0;
    this.voiceSamples = 0;
    this.queue = [];
    this.processing = false;
    this.lastVoice = -Infinity;
    this.previewAt = 0;
    this.partialJob = null;
    this.onStatus('loading', '加载本地语音模型…');
    this.observe('audio', 'loading');
    this.observeAsr(transcribe ? 'loading' : 'off');
    try {
      if (transcribe) this.worker = new Worker(assets.speechWorker, { type: 'module' });
      if (transcribe) await this.request({ type: 'init' }, 'ready');
      if (generation !== this.generation) throw abort();
      if (transcribe) this.observeAsr('active');
      this.onStatus('permission', '等待麦克风权限…');
      const stream = await (streamFor?.('audio') ??
        navigator.mediaDevices.getUserMedia({
          audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
          video: false,
        }));
      if (generation !== this.generation) {
        stream.getTracks().forEach((t) => t.stop());
        throw abort();
      }
      this.stream = stream;
      const context = (this.context = new AudioContext());
      await context.audioWorklet.addModule(assets.audioWorklet);
      if (generation !== this.generation) throw abort();
      await context.resume();
      if (generation !== this.generation) throw abort();
      this.source = context.createMediaStreamSource(stream);
      // Capture has no speaker output. An outputless worklet is pulled actively;
      // routing through a silent speaker sink can slow Chromium's audio clock.
      this.node = new AudioWorkletNode(context, 'stagecue-capture', { numberOfOutputs: 0 });
      this.source.connect(this.node);
      this.active = true;
      this.onReady();
      this.segmentStart = this.now();
      this.samplesSeen = 0;
      this.audioOrigin = this.segmentStart;
      this.node.port.onmessage = ({ data }) => {
        if (this.active && generation === this.generation) this.consume(data);
      };
      this.onEnded = () => {
        this.cancel();
        this.onStatus('error', '麦克风已断开，语速反馈已暂停。');
        this.observe('audio', 'error', { message: '麦克风已断开' });
      };
      stream.getTracks().forEach((t) => t.addEventListener('ended', this.onEnded));
      this.onStatus('active', '增量收音 · 临时字幕随识别更新');
      this.observe('audio', 'active', { measurements: { sampleRate: context.sampleRate } });
    } catch (error) {
      if (generation === this.generation) {
        this.cancel();
        this.observe('audio', 'error', { message: error.message });
        if (transcribe) this.observeAsr('error', { message: error.message });
      }
      throw error;
    }
  }
  consume(samples) {
    this.onSamples(samples, {
      sampleRate: this.context.sampleRate,
      startSample: this.samplesSeen,
      audioOrigin: this.audioOrigin,
    });
    let energy = 0;
    for (const v of samples) energy += v * v;
    const rms = Math.sqrt(energy / samples.length);
    const speaking = rms > 0.012;
    if (speaking) this.lastVoice = this.now();
    this.onLevel({
      rms,
      voiceActive: this.now() - this.lastVoice < 0.4,
      speechDetected: speaking,
      start: this.audioOrigin + this.samplesSeen / this.context.sampleRate,
      end: this.audioOrigin + (this.samplesSeen + samples.length) / this.context.sampleRate,
    });
    this.chunks.push(samples);
    this.count += samples.length;
    this.samplesSeen += samples.length;
    if (speaking) this.voiceSamples += samples.length;
    const duration = this.count / this.context.sampleRate;
    this.observe('audio', 'active', {
      measurements: {
        rms,
        voiceActive: this.now() - this.lastVoice < 0.4,
        sampleRate: this.context.sampleRate,
        bufferSeconds: duration,
        sampleEnd: this.audioOrigin + this.samplesSeen / this.context.sampleRate,
      },
    });
    if (
      duration >= 8 ||
      (duration >= 2 &&
        this.voiceSamples / this.context.sampleRate > 0.25 &&
        this.now() - this.lastVoice > 0.6)
    )
      this.flush();
    else if (
      this.transcribe !== false &&
      duration >= 1.2 &&
      duration - this.previewAt >= 1.2 &&
      speaking
    ) {
      this.previewAt = duration;
      this.preview();
    }
  }
  preview() {
    // One replaceable pending snapshot; finalized windows always take priority.
    const raw = new Float32Array(this.count);
    let offset = 0;
    for (const chunk of this.chunks) {
      raw.set(chunk, offset);
      offset += chunk.length;
    }
    const audio = resample(raw, this.context.sampleRate);
    raw.fill(0);
    if (this.partialJob) new Float32Array(this.partialJob.audio).fill(0);
    this.partialJob = {
      start: this.segmentStart,
      end: this.audioOrigin + this.samplesSeen / this.context.sampleRate,
      audio: audio.buffer,
      language: this.language,
      partial: true,
    };
    this.observeAsr('active');
    this.pump();
  }
  flush() {
    if (!this.count || !this.context) return;
    const rate = this.context.sampleRate,
      duration = this.count / rate,
      end = this.audioOrigin + this.samplesSeen / rate;
    const start = this.segmentStart;
    this.segmentStart = end;
    this.previewAt = 0;
    if (this.partialJob) {
      new Float32Array(this.partialJob.audio).fill(0);
      this.partialJob = null;
    }
    if (duration < 0.4) {
      this.chunks.forEach((x) => x.fill(0));
      this.chunks = [];
      this.count = 0;
      this.voiceSamples = 0;
      return;
    }
    const raw = new Float32Array(this.count);
    let offset = 0;
    for (const chunk of this.chunks) {
      raw.set(chunk, offset);
      offset += chunk.length;
      chunk.fill(0);
    }
    const voiced = this.voiceSamples / rate;
    this.chunks = [];
    this.count = 0;
    this.voiceSamples = 0;
    const audio = resample(raw, rate);
    raw.fill(0);
    if (voiced < 0.25) {
      audio.fill(0);
      this.onResult({ start, end, text: '', valid: true, silence: true, inferenceMs: 0 });
      return;
    }
    const job = {
      start,
      end,
      audio: audio.buffer,
      language: this.language,
      acoustics: voiceStats(audio),
    };
    if (this.transcribe === false) {
      audio.fill(0);
      this.onResult({ ...job, audio: undefined, text: '', acousticOnly: true, valid: true });
      return;
    }
    if (this.queue.length) {
      const skipped = this.queue.shift();
      new Float32Array(skipped.audio).fill(0);
      this.onResult({
        ...skipped,
        audio: undefined,
        text: '',
        valid: false,
        reason: '识别跟不上，已跳过过期片段',
      });
      this.observeAsr('active', {
        message: '识别跟不上，已跳过过期片段',
        measurements: { skippedStart: skipped.start, skippedEnd: skipped.end },
      });
    }
    this.queue.push(job);
    this.observeAsr('active');
    this.pump();
  }
  async pump() {
    if (this.processing) return;
    this.processing = true;
    const generation = this.generation;
    try {
      while ((this.queue.length || this.partialJob) && generation === this.generation) {
        const job = this.queue.length ? this.queue.shift() : this.partialJob;
        if (job === this.partialJob) this.partialJob = null;
        this.onStatus('transcribing', '正在增量识别 · 临时文字可能修订');
        const requestedAt = performance.now();
        this.observeAsr('active', {
          measurements: { start: job.start, end: job.end, partial: !!job.partial },
        });
        const result = await this.request(
          { type: 'transcribe', audio: job.audio, language: job.language },
          'result',
          45000,
        );
        if (generation !== this.generation) break;
        this.observeAsr('active', {
          inferenceMs: result.inferenceMs,
          measurements: {
            start: job.start,
            end: job.end,
            partial: !!job.partial,
            requestMs: performance.now() - requestedAt,
          },
        });
        const segment = {
          start: job.start,
          end: job.end,
          text: result.text,
          valid: true,
          inferenceMs: result.inferenceMs,
          acoustics: job.acoustics,
        };
        if (job.partial) {
          if (this.active) this.onPartial(segment);
        } else this.onResult(segment);
        this.onStatus(
          this.active ? 'active' : 'finishing',
          this.active ? '持续收音 · 增量字幕' : '正在完成最后一段…',
        );
      }
    } catch (error) {
      if (generation === this.generation) {
        this.cancel();
        this.onStatus('error', error.message);
        this.observeAsr('error', { message: error.message });
      }
    } finally {
      if (generation === this.generation) {
        this.processing = false;
        this.observeAsr('active');
      }
    }
  }
  releaseCapture() {
    this.active = false;
    if (this.node) this.node.port.onmessage = null;
    this.stream?.getTracks().forEach((t) => {
      t.removeEventListener('ended', this.onEnded);
      t.stop();
    });
    this.stream = null;
    this.source?.disconnect();
    this.node?.disconnect();
    this.source = null;
    this.node = null;
    this.onLevel({ rms: 0, voiceActive: false });
    this.observe('audio', 'off');
    const context = this.context;
    this.context = null;
    if (context && context.state !== 'closed') context.close().catch(() => {});
  }
  async finish() {
    if (this.active) this.flush();
    this.releaseCapture();
    const end = performance.now() + 20000;
    while ((this.processing || this.queue.length) && performance.now() < end)
      await new Promise((resolve) => setTimeout(resolve, 60));
    const incomplete = this.processing || this.queue.length > 0;
    this.cancel();
    return { incomplete };
  }
  cancel() {
    this.generation++;
    this.releaseCapture();
    this.pending?.(abort());
    this.worker?.terminate();
    this.worker = null;
    this.chunks.forEach((x) => x.fill(0));
    this.chunks = [];
    this.count = 0;
    for (const job of this.queue) new Float32Array(job.audio).fill(0);
    this.queue = [];
    this.processing = false;
    if (this.partialJob) new Float32Array(this.partialJob.audio).fill(0);
    this.partialJob = null;
    this.onPartial(null);
    this.observeAsr('off');
  }
}
