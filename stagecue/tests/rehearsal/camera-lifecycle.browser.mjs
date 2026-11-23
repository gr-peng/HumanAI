import assert from 'node:assert/strict';

// Real camera/Face/Pose input lifecycles with Chromium's fake camera and controlled models.
const models = `
  class Pose {
    detectForVideo() {
      if (window.__cameraTest.inferenceError) throw new Error('pose inference failure');
      return {landmarks: []};
    }
    close() {window.__cameraTest.closed++;}
  }
  class Face {
    detectForVideo() {
      window.__cameraTest.faceFrames++;
      if (window.__cameraTest.faceError) throw new Error('face inference failure');
      return {faceLandmarks: [], faceBlendshapes: []};
    }
    close() {}
  }
  export function createPoseModel() {
    return new Promise((resolve, reject) => window.__cameraTest.pending.push({
      resolve: () => resolve(new Pose()), reject: () => reject(new Error('pose load failure')),
    }));
  }
  export async function createFaceModel() {return new Face();}
`;

export async function runRehearsalCameraLifecycle(context, base) {
  const page = await context.newPage(),
    errors = [];
  await page.clock.resume();
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/shared/runtime/models.mjs', (route) =>
    route.fulfill({ contentType: 'text/javascript', body: models }),
  );
  try {
    await page.goto(base);
    await page.evaluate(async () => {
      const { PoseInput } = await import('/rehearsal/sensors.mjs');
      const { FaceInput } = await import('/rehearsal/face-input.mjs');
      const state = (window.__cameraTest = {
        pending: [],
        closed: 0,
        faceFrames: 0,
        observations: [],
        statuses: [],
        frames: [],
        ready: 0,
      });
      const video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      document.body.append(video);
      state.input = new PoseInput(video, {
        onObservation: (o) => state.observations.push(o),
        onStatus: (...s) => state.statuses.push(s),
        onFrame: (points) => state.frames.push(points),
        onReady: () => state.ready++,
        now: () => 0,
      });
      state.face = new FaceInput(video, () => {});
      state.getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      await state.input.start();
      state.stream = state.input.stream;
      await state.face.start();
    });
    await page.waitForFunction(() => window.__cameraTest.faceFrames > 0);
    assert.deepEqual(
      await page.evaluate(() => {
        const s = window.__cameraTest;
        return [s.input.active, s.ready, s.pending.length, s.stream.getTracks()[0].readyState];
      }),
      [true, 1, 1, 'live'],
      'preview and Face start while Pose is still loading',
    );

    await page.evaluate(() => window.__cameraTest.pending.shift().reject());
    await page.waitForFunction(() => window.__cameraTest.observations.at(-1).status === 'error');
    const before = await page.evaluate(() => window.__cameraTest.faceFrames);
    await page.waitForFunction((count) => window.__cameraTest.faceFrames > count, before);
    assert.deepEqual(
      await page.evaluate(() => {
        const s = window.__cameraTest;
        return [
          s.input.active,
          s.input.video.srcObject === s.stream,
          s.statuses.at(-1)[0],
          s.frames.at(-1),
          s.stream.getTracks()[0].readyState,
        ];
      }),
      [true, true, 'active', null, 'live'],
      'Pose load failure clears posture without closing camera',
    );

    // A model that finishes after stop cannot attach to a stopped or newer session.
    await page.evaluate(async () => {
      const s = window.__cameraTest;
      s.face.stop();
      s.input.stop();
      await s.input.start();
      s.stale = s.pending.shift();
      s.oldStream = s.input.stream;
      s.input.stop();
      await s.input.start();
      s.stale.resolve();
    });
    await page.waitForFunction(() => window.__cameraTest.closed === 1);
    assert.deepEqual(
      await page.evaluate(() => {
        const s = window.__cameraTest;
        return [
          s.oldStream.getTracks()[0].readyState,
          s.input.active,
          s.input.model === undefined || s.input.model === null,
        ];
      }),
      ['ended', true, true],
      'late model is closed and cannot replace the new session',
    );

    await page.evaluate(async () => {
      const s = window.__cameraTest;
      s.pending.shift().resolve();
      await s.face.start();
    });
    await page.waitForFunction(() => window.__cameraTest.observations.at(-1).status === 'missing');
    await page.evaluate(() => {
      window.__cameraTest.inferenceError = true;
    });
    await page.waitForFunction(() => window.__cameraTest.observations.at(-1).status === 'error');
    const afterInference = await page.evaluate(() => window.__cameraTest.faceFrames);
    await page.waitForFunction((count) => window.__cameraTest.faceFrames > count, afterInference);
    assert.deepEqual(
      await page.evaluate(() => {
        const s = window.__cameraTest;
        return [
          s.input.active,
          s.input.model,
          s.frames.at(-1),
          s.input.stream.getTracks()[0].readyState,
        ];
      }),
      [true, null, null, 'live'],
      'Pose inference failure preserves Face and video',
    );

    // Face also releases only itself; it must not stop a working Pose or camera.
    await page.evaluate(async () => {
      const s = window.__cameraTest;
      s.face.stop();
      s.input.stop();
      s.inferenceError = false;
      await s.input.start();
      s.pending.shift().resolve();
      await s.face.start();
      s.faceError = true;
    });
    await page.waitForFunction(() => window.__cameraTest.face.model === null);
    assert.deepEqual(
      await page.evaluate(() => {
        const s = window.__cameraTest;
        return [s.input.active, !!s.input.model, s.input.stream.getTracks()[0].readyState];
      }),
      [true, true, 'live'],
      'Face inference failure preserves Pose and video',
    );

    await page.evaluate(() => {
      const s = window.__cameraTest;
      s.endedStream = s.input.stream;
      s.endedStream.getTracks()[0].dispatchEvent(new Event('ended'));
    });
    assert.deepEqual(
      await page.evaluate(() => {
        const s = window.__cameraTest;
        return [
          s.input.active,
          s.input.video.srcObject,
          s.input.model,
          s.endedStream.getTracks()[0].readyState,
          s.statuses.at(-1)[0],
        ];
      }),
      [false, null, null, 'ended', 'error'],
      'camera disconnection releases Pose and all tracks',
    );

    // Real permission/play rejection and a permission grant arriving after cancellation.
    const failures = await page.evaluate(async () => {
      const s = window.__cameraTest,
        results = [];
      navigator.mediaDevices.getUserMedia = async () => {
        throw new DOMException('denied', 'NotAllowedError');
      };
      try {
        await s.input.start();
      } catch (error) {
        results.push(error.name);
      }
      results.push(s.input.active, s.input.video.srcObject);
      navigator.mediaDevices.getUserMedia = async (...args) => {
        s.playStream = await s.getUserMedia(...args);
        return s.playStream;
      };
      const play = s.input.video.play.bind(s.input.video);
      s.input.video.play = async () => {
        throw new Error('play failed');
      };
      try {
        await s.input.start();
      } catch (error) {
        results.push(error.message);
      }
      results.push(s.playStream.getTracks()[0].readyState, s.input.video.srcObject);
      s.input.video.play = play;
      navigator.mediaDevices.getUserMedia = () =>
        new Promise((resolve) => {
          s.grant = resolve;
        });
      const started = s.input.start().catch((error) => error.name);
      s.input.stop();
      const lateStream = await s.getUserMedia({ video: true });
      s.grant(lateStream);
      results.push(
        await started,
        lateStream.getTracks()[0].readyState,
        s.input.active,
        s.pending.length,
      );
      navigator.mediaDevices.getUserMedia = s.getUserMedia;
      return results;
    });
    assert.deepEqual(failures, [
      'NotAllowedError',
      false,
      null,
      'play failed',
      'ended',
      null,
      'AbortError',
      'ended',
      false,
      0,
    ]);
    assert.deepEqual(errors, []);
    return [
      'camera remains usable during Pose loading and model failures; stale loads close safely',
      'Face/Pose failures are isolated; permission, playback, cancellation and device loss release tracks',
    ];
  } finally {
    await page
      .evaluate(() => {
        window.__cameraTest?.face.stop();
        window.__cameraTest?.input.stop();
      })
      .catch(() => {});
    await page.close();
  }
}
