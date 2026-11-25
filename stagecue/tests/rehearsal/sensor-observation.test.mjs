import test from 'node:test';
import assert from 'node:assert/strict';
import { AudioInput, PoseInput } from '../../rehearsal/sensors.mjs';
import { FaceInput } from '../../rehearsal/face-input.mjs';

function animationFrames(t) {
  for (const name of ['requestAnimationFrame', 'cancelAnimationFrame']) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value: () => 1 });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else delete globalThis[name];
    });
  }
}

function video() {
  return { readyState: 2, currentTime: 1, videoWidth: 640, videoHeight: 480, srcObject: {} };
}

function inputCanvas(video) {
  return {
    width: 300,
    height: 150,
    getContext: () => ({
      drawImage: (source, ...rect) => {
        assert.equal(source, video);
        assert.deepEqual(rect, [0, 0, video.videoWidth, video.videoHeight]);
      },
    }),
  };
}

test('pose observations expose measured landmarks without requiring a posture cue, and clear on loss/stop', (t) => {
  animationFrames(t);
  const observations = [],
    frames = [],
    points = Array.from({ length: 33 }, () => ({ x: 0.4, y: 0.3, visibility: 0.9 })),
    connections = [
      { start: 0, end: 1 },
      { start: 30, end: 32 },
    ];
  const input = new PoseInput(video(), {
    onFrame: (...args) => frames.push(args),
    onStatus: () => {},
    onReady: () => {},
    now: () => 3,
    onObservation: (o) => observations.push(o),
  });
  input.active = true;
  input.inputFrame = inputCanvas(input.video);
  input.last = -Infinity;
  input.lastVideo = -1;
  input.model = {
    detectForVideo: (source) => {
      assert.equal(source, input.inputFrame);
      assert.equal(source.width, 640);
      assert.equal(source.height, 480);
      return { landmarks: [points] };
    },
    close() {},
  };
  input.poseConnections = connections;
  input.loop();
  assert.equal(observations.at(-1).status, 'active');
  assert.equal(observations.at(-1).points, points);
  assert.equal(observations.at(-1).points.length, 33);
  assert.equal(observations.at(-1).poseConnections, connections);
  assert.equal(observations.at(-1).measurements.aspectRatio, 4 / 3);
  assert.ok(Number.isFinite(observations.at(-1).at));
  assert.ok(observations.at(-1).inferenceMs >= 0);
  assert.deepEqual(frames[0], [points, 3, 4 / 3, undefined]);
  input.video.currentTime++;
  input.last = -Infinity;
  input.model.detectForVideo = () => ({ landmarks: [] });
  input.loop();
  assert.equal(observations.at(-1).status, 'missing');
  assert.equal(observations.at(-1).points, null);
  input.stop();
  assert.equal(observations.at(-1).status, 'off');
  assert.equal(observations.at(-1).points, null);
  assert.deepEqual(observations.at(-1).poseConnections, []);
  assert.equal(input.inputFrame, undefined);
});

test('face observations retain raw points and coefficients without judging expressions; missing/error states clear them', (t) => {
  animationFrames(t);
  const states = [],
    observations = [],
    points = Array.from({ length: 478 }, () => ({ x: 0.5, y: 0.2 })),
    connections = [
      { start: 10, end: 21 },
      { start: 474, end: 477 },
    ];
  const input = new FaceInput(video(), (s) => states.push(s), {
    onObservation: (o) => observations.push(o),
  });
  input.last = -Infinity;
  input.lastVideo = -1;
  input.inputFrame = inputCanvas(input.video);
  input.faceConnections = connections;
  input.model = {
    detectForVideo: () => ({
      faceLandmarks: [points],
      faceBlendshapes: [
        {
          categories: [
            { categoryName: 'mouthSmileLeft', score: 0.6 },
            { categoryName: 'mouthSmileRight', score: 0.8 },
          ],
        },
      ],
    }),
    close() {},
  };
  input.loop();
  assert.equal(states.at(-1).points, points);
  assert.equal(states.at(-1).points.length, 478);
  assert.equal(states.at(-1).faceConnections, connections);
  assert.equal(states.at(-1).smile, 0.7);
  assert.equal(states.at(-1).remind, undefined);
  assert.equal(states.at(-1).blendshapes.mouthSmileLeft, 0.6);
  assert.equal(states.at(-1).blendshapes.browInnerUp, null);
  assert.equal(states.at(-1).geometry.valid, false);
  assert.equal(observations.at(-1).kind, 'face');
  assert.equal(observations.at(-1).measurements.smile, 0.7);
  assert.ok(observations.at(-1).inferenceMs >= 0);
  input.video.currentTime++;
  input.last = -Infinity;
  input.model.detectForVideo = () => ({ faceLandmarks: [], faceBlendshapes: [] });
  input.loop();
  assert.equal(states.at(-1).status, 'missing');
  assert.equal(observations.at(-1).points, null);
  assert.deepEqual(states.at(-1).faceConnections, []);
  input.video.currentTime++;
  input.last = -Infinity;
  input.model.detectForVideo = () => {
    throw new Error('test inference failure');
  };
  input.loop();
  assert.equal(observations.at(-1).status, 'error');
  assert.equal(observations.at(-1).points, null);
  assert.equal(input.model, null);
  assert.equal(input.inputFrame, undefined);
});

test('low smiling is raw evidence only and missing coefficient names are not converted to zero', (t) => {
  animationFrames(t);
  let clock = 0,
    missing = false;
  t.mock.method(performance, 'now', () => clock);
  const states = [],
    input = new FaceInput(video(), (state) => states.push(state));
  input.inputFrame = inputCanvas(input.video);
  input.last = -Infinity;
  input.lastVideo = -1;
  input.model = {
    detectForVideo: () => ({
      faceLandmarks: missing ? [] : [[{ x: 0.4, y: 0.3 }]],
      faceBlendshapes: [
        {
          categories: [
            { categoryName: 'mouthSmileLeft', score: 0.1 },
            { categoryName: 'mouthSmileRight', score: 0.1 },
          ],
        },
      ],
    }),
    close() {},
  };
  const frame = (at) => {
    clock = at;
    input.video.currentTime = at / 1000;
    input.loop();
    return states.at(-1);
  };
  for (let at = 0; at <= 2100; at += 300) {
    const result = frame(at);
    assert.equal(result.smile, 0.1);
    assert.equal(result.remind, undefined);
    assert.equal(result.blendshapes.browInnerUp, null);
    assert.equal(result.geometry.valid, false);
  }
  missing = true;
  assert.equal(
    frame(3000).status,
    'missing',
    'blendshapes without face landmarks are insufficient',
  );
  missing = false;
  assert.equal(
    frame(10000).remind,
    undefined,
    'elapsed time alone cannot turn an input into a judgment',
  );
  input.stop();
  assert.equal(states.at(-1).blendshapes, undefined);
  assert.equal(states.at(-1).geometry, undefined);
});

function audioInput(observations) {
  return new AudioInput({
    onLevel: () => {},
    onResult: () => {},
    onStatus: () => {},
    onReady: () => {},
    now: () => 1,
    onObservation: (o) => observations.push(o),
  });
}

test('audio observation reports measured level and sample position without retaining raw samples', () => {
  const observations = [],
    input = audioInput(observations);
  input.context = { sampleRate: 8000, state: 'closed' };
  input.audioOrigin = 0;
  input.samplesSeen = 0;
  input.lastVoice = -Infinity;
  input.consume(new Float32Array(800).fill(0.02));
  const observed = observations.at(-1);
  assert.equal(observed.kind, 'audio');
  assert.ok(Math.abs(observed.measurements.rms - 0.02) < 1e-6);
  assert.equal(observed.measurements.voiceActive, true);
  assert.equal(observed.measurements.sampleEnd, 0.1);
  assert.equal(observed.measurements.bufferSeconds, 0.1);
  assert.equal(observed.audio, undefined);
  input.cancel();
  assert.equal(observations.filter((o) => o.kind === 'audio').at(-1).status, 'off');
});

test('ASR observations retain measured inference duration when idle, and omit recognized text', async () => {
  const observations = [],
    input = audioInput(observations);
  input.queue = [{ start: 0, end: 2, audio: new Float32Array(10).buffer, language: 'english' }];
  input.request = async () => ({ text: 'Private rehearsal words', inferenceMs: 31 });
  await input.pump();
  const observed = observations.at(-1);
  assert.equal(observed.kind, 'asr');
  assert.equal(observed.inferenceMs, 31);
  assert.equal(observed.measurements.busy, false);
  assert.equal(observed.measurements.queueDepth, 0);
  assert.equal(observed.measurements.resultEnd, 2);
  assert.ok(Number.isFinite(observed.measurements.resultAt));
  assert.equal(JSON.stringify(observations).includes('Private rehearsal words'), false);
});

test('cancelled ASR cannot publish late measurements into the next session', async () => {
  const observations = [],
    input = audioInput(observations);
  let resolve;
  input.queue = [{ start: 0, end: 2, audio: new Float32Array(10).buffer, language: 'english' }];
  input.request = () =>
    new Promise((r) => {
      resolve = r;
    });
  const pumping = input.pump();
  input.cancel();
  const count = observations.length;
  resolve({ text: 'stale', inferenceMs: 400 });
  await pumping;
  assert.equal(observations.length, count);
  assert.equal(observations.at(-1).status, 'off');
  assert.equal(observations.at(-1).inferenceMs, null);
});
