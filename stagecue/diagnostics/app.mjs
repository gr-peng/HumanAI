import { countUnits, speechIssues } from '../shared/text.mjs';
import { CuePolicy } from '../rehearsal/cues.mjs';
import { ScriptGuide } from '../rehearsal/coaching.mjs';
import { parseInstructions } from '../recording/editing.mjs';
import { assets } from '../shared/runtime/assets.mjs';
import { createPoseModel, createFaceModel } from '../shared/runtime/models.mjs';
import { AudioInput } from '../rehearsal/sensors.mjs';
const output = document.getElementById('results');
const log = (name, data) => {
  output.textContent += `${name}\n${JSON.stringify(data, null, 2)}\n\n`;
};
document.getElementById('runIncremental').onclick = async () => {
  document.getElementById('runIncremental').disabled = true;
  document.getElementById('run').disabled = true;
  output.textContent = '验证公开 JFK 样本的增量识别，不访问设备…\n';
  let input;
  try {
    const response = await fetch('/fixtures/jfk.wav'),
      context = new AudioContext({ sampleRate: 16000 });
    let pcm;
    try {
      pcm = (await context.decodeAudioData(await response.arrayBuffer())).getChannelData(0).slice();
    } finally {
      await context.close();
    }
    const partial = [],
      final = [];
    let start = 0;
    input = new AudioInput({
      now: () => (start ? (performance.now() - start) / 1000 : 0),
      onLevel: () => {},
      onReady: () => {},
      onStatus: () => {},
      onPartial: (s) => {
        if (s?.text) {
          const row = { ...s, visibleAfterMs: Math.round(performance.now() - start) };
          partial.push(row);
          log('临时字幕', row);
        }
      },
      onResult: (s) => {
        final.push(s);
        log('确认字幕', s);
      },
    });
    input.worker = new Worker(assets.speechWorker, { type: 'module' });
    await input.request({ type: 'init' }, 'ready');
    Object.assign(input, {
      context: { sampleRate: 16000, state: 'closed' },
      language: 'english',
      active: true,
      segmentStart: 0,
      audioOrigin: 0,
      samplesSeen: 0,
      lastVoice: -Infinity,
    });
    start = performance.now();
    for (let at = 0; at < Math.min(pcm.length, 7.2 * 16000); at += 1280) {
      input.consume(pcm.slice(at, at + 1280));
      await new Promise((r) => setTimeout(r, 80));
    }
    for (let i = 0; i < 10; i++) {
      input.consume(new Float32Array(1280));
      await new Promise((r) => setTimeout(r, 80));
    }
    await input.finish();
    pcm.fill(0);
    if (!partial.length || !final.some((s) => s.text)) throw new Error('未得到临时及确认结果');
    log('PASS · 增量识别使用真实 Whisper 模型', {
      firstVisibleMs: partial[0].visibleAfterMs,
      partials: partial.length,
      finalSegments: final.length,
      notes: '预热后测试；设备负载、语音内容及模型首次加载会影响延迟。',
    });
  } catch (error) {
    input?.cancel();
    log('FAIL', error.message);
  } finally {
    document.getElementById('runIncremental').disabled = false;
    document.getElementById('run').disabled = false;
  }
};
document.getElementById('run').onclick = async () => {
  document.getElementById('run').disabled = true;
  output.textContent = '正在测试，首次加载可能需要几十秒…\n';
  try {
    const model = await createPoseModel({
      runningMode: 'IMAGE',
      numPoses: 1,
    });
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 480;
    try {
      const result = model.detect(canvas);
      if (result.landmarks.length !== 0) throw new Error('Empty image produced a body');
      log('PASS · 实际姿态模型：空白输入不应检出人体', { poses: result.landmarks.length });
    } finally {
      model.close();
    }
    const face = await createFaceModel({
      runningMode: 'IMAGE',
      numFaces: 1,
      outputFaceBlendshapes: true,
    });
    try {
      const result = face.detect(canvas);
      if (result.faceLandmarks.length !== 0) throw new Error('Empty image produced a face');
      log('PASS · 实际表情模型：空白输入不应检出脸部', { faces: result.faceLandmarks.length });
    } finally {
      face.close();
    }
    const issues = speechIssues('I I want re- readable code.');
    const mismatch = new ScriptGuide('We write readable code for everyone.').compare(
      'We write reliable code for everyone.',
    );
    if (issues.length !== 2 || mismatch[0]?.expected !== 'readable')
      throw new Error('Candidate guidance failed');
    log('PASS · 合成文本验证口误候选与讲稿比对', { issues, mismatch });
    const intent = parseInstructions('不要改姿态；语速改为150；重配音');
    if (
      intent.changes.motion !== false ||
      intent.changes.targetRate !== 150 ||
      intent.pending.length !== 1
    )
      throw new Error('Instruction planning failed');
    log('PASS · 补充意见保留未支持的要求', intent);
    const response = await fetch('/fixtures/jfk.wav');
    if (!response.ok) throw new Error('Missing public speech fixture');
    const context = new AudioContext({ sampleRate: 16000 });
    let samples, duration;
    try {
      const buffer = await context.decodeAudioData(await response.arrayBuffer());
      samples = buffer.getChannelData(0).slice();
      duration = buffer.duration;
    } finally {
      await context.close();
    }
    const worker = new Worker(assets.speechWorker, { type: 'module' });
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        worker.terminate();
        reject(new Error('ASR exceeded 120 seconds'));
      }, 120000);
      worker.onmessage = ({ data }) => {
        if (data.type === 'result' || data.type === 'error') {
          clearTimeout(timer);
          worker.terminate();
          data.type === 'result' ? resolve(data) : reject(new Error(data.error));
        }
      };
      worker.onerror = (e) => {
        clearTimeout(timer);
        worker.terminate();
        reject(new Error(e.message));
      };
      worker.postMessage(
        { type: 'transcribe', id: 1, language: 'english', audio: samples.buffer },
        [samples.buffer],
      );
    });
    if (!/country|Americans|ask/i.test(result.text))
      throw new Error('Unexpected speech transcription');
    log('PASS · 实际 Whisper 推理：公开 JFK 语音样本', {
      ...result,
      durationSeconds: duration,
      estimatedWordsPerMinute: Math.round((countUnits(result.text) * 60) / duration),
    });
    const policy = new CuePolicy(),
      settings = {
        pace: true,
        posture: true,
        timer: false,
        minRate: 110,
        maxRate: 160,
        cooldown: 20,
        unit: '词/分',
      };
    policy.update({
      now: 0,
      pace: { rate: 210, reliable: true, duration: 24 },
      settings,
      voiceActive: true,
    });
    const cues = policy.update({
      now: 3,
      pace: { rate: 210, reliable: true, duration: 24 },
      settings,
      voiceActive: false,
    });
    if (!cues.some((cue) => cue.id === 'fast')) throw new Error('Cue scheduling failed');
    log('PASS · 明确标记的合成事件验证提醒策略', cues);
    output.textContent += '全部自检通过。原始音视频未上传。\n';
  } catch (error) {
    log('FAIL', error.stack || error.message);
  } finally {
    document.getElementById('run').disabled = false;
  }
};
