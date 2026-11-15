import { resample } from '../shared/audio.mjs';
import { assets } from '../shared/runtime/assets.mjs';
import { createPoseModel } from '../shared/runtime/models.mjs';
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
  constructor(video, { onFrame, onStatus, onReady, now }) {
    Object.assign(this, { video, onFrame, onStatus, onReady, now, generation: 0, active: false });
  }
  async start() {
    const generation = ++this.generation;
    this.onStatus('loading', '加载本地姿态模型…');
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
    if (!model) throw abort();
    if (generation !== this.generation) {
      model.close();
      throw abort();
    }
    this.model = model;
    try {
      this.onStatus('permission', '等待摄像头权限…');
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: 640 },
          height: { ideal: 480 },
          frameRate: { ideal: 15, max: 24 },
          facingMode: 'user',
        },
        audio: false,
      });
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
        this.onStatus('error', '摄像头已断开，姿态反馈已暂停。');
      };
      stream.getTracks().forEach((t) => t.addEventListener('ended', this.onEnded));
      this.active = true;
      this.last = -Infinity;
      this.lastVideo = -1;
      this.onReady();
      this.onStatus('active', '摄像头已连接');
      this.loop();
    } catch (error) {
      if (generation === this.generation) this.stop();
      throw error;
    }
  }
  loop = () => {
    if (!this.active) return;
    const timestamp = performance.now();
    if (
      timestamp - this.last >= 120 &&
      this.video.readyState >= 2 &&
      this.video.currentTime !== this.lastVideo
    ) {
      this.last = timestamp;
      this.lastVideo = this.video.currentTime;
      try {
        const result = this.model.detectForVideo(this.video, timestamp);
        this.onFrame(
          result.landmarks[0] || null,
          this.now(),
          this.video.videoWidth / this.video.videoHeight,
        );
      } catch (error) {
        this.stop();
        this.onStatus('error', `姿态检测中断：${error.message}`);
        return;
      }
    }
    this.frame = requestAnimationFrame(this.loop);
  };
  stop() {
    this.generation++;
    this.active = false;
    cancelAnimationFrame(this.frame);
    this.stream?.getTracks().forEach((t) => {
      t.removeEventListener('ended', this.onEnded);
      t.stop();
    });
    this.stream = null;
    this.video.srcObject = null;
    this.model?.close();
    this.model = null;
    this.onFrame(null, this.now(), 4 / 3);
  }
}

export class AudioInput {
  constructor({ onLevel, onResult, onPartial = () => {}, onStatus, onReady, now }) {
    Object.assign(this, {
      onLevel,
      onResult,
      onPartial,
      onStatus,
      onReady,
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
  async start(language, { transcribe = true } = {}) {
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
    if (transcribe) this.worker = new Worker(assets.speechWorker, { type: 'module' });
    try {
      if (transcribe) await this.request({ type: 'init' }, 'ready');
      if (generation !== this.generation) throw abort();
      this.onStatus('permission', '等待麦克风权限…');
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
        video: false,
      });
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
      this.node = new AudioWorkletNode(context, 'stagecue-capture');
      this.mute = context.createGain();
      this.mute.gain.value = 0;
      this.source.connect(this.node).connect(this.mute).connect(context.destination);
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
      };
      stream.getTracks().forEach((t) => t.addEventListener('ended', this.onEnded));
      this.onStatus('active', '增量收音 · 临时字幕随识别更新');
    } catch (error) {
      if (generation === this.generation) this.cancel();
      throw error;
    }
  }
  consume(samples) {
    let energy = 0;
    for (const v of samples) energy += v * v;
    const rms = Math.sqrt(energy / samples.length);
    const speaking = rms > 0.012;
    if (speaking) this.lastVoice = this.now();
    this.onLevel({ rms, voiceActive: this.now() - this.lastVoice < 0.4 });
    this.chunks.push(samples);
    this.count += samples.length;
    this.samplesSeen += samples.length;
    if (speaking) this.voiceSamples += samples.length;
    const duration = this.count / this.context.sampleRate;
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
    }
    this.queue.push(job);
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
        const result = await this.request(
          { type: 'transcribe', audio: job.audio, language: job.language },
          'result',
          45000,
        );
        if (generation !== this.generation) break;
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
      }
    } finally {
      if (generation === this.generation) this.processing = false;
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
    this.mute?.disconnect();
    this.source = null;
    this.node = null;
    this.mute = null;
    this.onLevel({ rms: 0, voiceActive: false });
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
  }
}
