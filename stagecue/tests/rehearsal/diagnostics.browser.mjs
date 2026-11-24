import assert from 'node:assert/strict';
import path from 'node:path';

// Real page, sensors, diagnostics and drawing; only model outputs are scripted.
// Camera uses Chromium's synthetic stream. No personal media is opened or saved.
const models = `
  function checkFrame(source) {
    const video = document.querySelector('#cameraVideo');
    if (!(source instanceof HTMLCanvasElement) || source.width !== video.videoWidth || source.height !== video.videoHeight)
      throw new Error('vision input must be a native-size pixel snapshot, not the camera video texture');
  }
  const points = Array.from({length: 33}, () => ({x: 0.5, y: 0.5, visibility: 0.99}));
  for (const [i,x,y] of [[2,.34,.25],[5,.42,.25],[11,.2,.45],[12,.55,.45],
    [13,.16,.6],[14,.6,.6],[15,.12,.72],[16,.65,.72],[23,.28,.7],[24,.48,.7],
    [25,.28,.85],[26,.48,.85],[27,.28,.95],[28,.48,.95]]) points[i]={x,y,visibility:.99};
  class Pose {
    static POSE_CONNECTIONS=[{start:0,end:1},{start:1,end:2},{start:2,end:3},{start:3,end:7},
      {start:0,end:4},{start:4,end:5},{start:5,end:6},{start:6,end:8},{start:9,end:10},
      {start:11,end:12},{start:11,end:13},{start:13,end:15},{start:15,end:17},
      {start:15,end:19},{start:15,end:21},{start:17,end:19},{start:12,end:14},
      {start:14,end:16},{start:16,end:18},{start:16,end:20},{start:16,end:22},{start:18,end:20},
      {start:11,end:23},{start:12,end:24},{start:23,end:24},{start:23,end:25},{start:24,end:26},
      {start:25,end:27},{start:26,end:28},{start:27,end:29},{start:28,end:30},
      {start:29,end:31},{start:30,end:32},{start:27,end:31},{start:28,end:32}];
    detectForVideo(source) {
      checkFrame(source);
      if (window.__diagnosticStub.poseError) throw new Error('scripted pose inference failure');
      return {landmarks: window.__diagnosticStub.poseMissing ? [] : [points]};
    }
    close() {}
  }
  class Face {
    static FACE_LANDMARKS_TESSELATION=[{start:0,end:4},{start:4,end:3},{start:0,end:3},
      {start:1,end:7},{start:7,end:2},{start:1,end:2}];
    static FACE_LANDMARKS_CONTOURS=[{start:0,end:1},{start:1,end:2},{start:2,end:3},
      {start:3,end:0},{start:4,end:5},{start:6,end:7},{start:8,end:9}];
    static FACE_LANDMARKS_LEFT_IRIS=[{start:4,end:5}];
    static FACE_LANDMARKS_RIGHT_IRIS=[{start:6,end:7}];
    detectForVideo(source) {
      checkFrame(source);
      window.__diagnosticStub.faceFrames++;
      if (window.__diagnosticStub.faceError) throw new Error('scripted face failure');
      if (window.__diagnosticStub.faceMissing) return {faceLandmarks:[],faceBlendshapes:[]};
      return {faceLandmarks:[[[.29,.15],[.47,.15],[.47,.36],[.29,.36],[.32,.24],[.35,.24],
        [.4,.24],[.43,.24],[.34,.31],[.42,.31]].map(([x,y])=>({x,y}))],
        faceBlendshapes:[{categories:[{categoryName:'mouthSmileLeft',score:.7},{categoryName:'mouthSmileRight',score:.7}]}]};
    }
    close() {}
  }
  export async function createPoseModel(){
    if (window.__diagnosticStub.poseStartupError) throw new Error('scripted pose startup failure');
    return new Pose();
  }
  export async function createFaceModel(){return new Face();}
`;

async function pixels(page) {
  return page.locator('#skeleton').evaluate((canvas) => {
    const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    let green = 0,
      blue = 0,
      any = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 32) continue;
      any++;
      if (data[i + 1] > data[i] && data[i] > data[i + 2]) green++;
      if (data[i + 2] > data[i + 1] && data[i + 1] > data[i]) blue++;
    }
    return { green, blue, any };
  });
}

async function waitForPaint(page, visible) {
  await page.waitForFunction((wantVisible) => {
    const c = document.querySelector('#skeleton');
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    return d.some((value, index) => index % 4 === 3 && value > 32) === wantVisible;
  }, visible);
}

async function reportDownload(page) {
  const pending = page.waitForEvent('download');
  await page.locator('#exportDiagnostics').click();
  const stream = await (await pending).createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function assertPoseFailureIsolation(page) {
  await page.locator('[data-module="pose"][data-detection="error"]').waitFor();
  await page.locator('[data-module="head"][data-detection="error"]').waitFor();
  await page.locator('[data-module="face"][data-detection="tracked"]').waitFor();
  const frames = await page.evaluate(() => window.__diagnosticStub.faceFrames);
  await page.waitForFunction((before) => window.__diagnosticStub.faceFrames > before, frames);
  assert.equal(await page.locator('#sessionState').textContent(), '练习进行中');
  assert.equal(
    await page
      .locator('#cameraVideo')
      .evaluate(
        (video) =>
          !!video.srcObject &&
          !video.paused &&
          video.srcObject.getTracks().every((track) => track.readyState === 'live'),
      ),
    true,
    'Pose failure must not stop the shared camera or preview',
  );
  const count = await pixels(page);
  assert.ok(count.green === 0 && count.blue > 20, 'Face keeps updating without stale body points');
  await page.locator('#detectionFailure').waitFor({ state: 'visible' });
  assert.match(await page.locator('#detectionFailure').textContent(), /身体检测失败/);
}

export async function runRehearsalDiagnostics(context, base, output) {
  const page = await context.newPage(),
    errors = [];
  // The preceding flow test pauses the context-wide clock. Capture-driven
  // diagnostics use live synthetic frames, so restore ordinary timer progress.
  await page.clock.resume();
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => {
    window.__diagnosticStub = {
      poseMissing: false,
      faceMissing: false,
      faceError: false,
      poseError: false,
      poseStartupError: false,
      faceFrames: 0,
    };
  });
  await page.route('**/shared/runtime/models.mjs', (route) =>
    route.fulfill({ contentType: 'text/javascript', body: models }),
  );
  try {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(base, { waitUntil: 'networkidle' });
    await page.locator('#useMic').uncheck();
    await page.locator('#goalPose').uncheck();
    await page.locator('#goalHead').uncheck();
    await page.locator('#goalTime').uncheck();
    assert.equal(await page.locator('#goalSmile').isChecked(), true);
    await page.locator('#goalSmile').uncheck();
    await page.locator('#showDetections').check();
    await page.locator('#detectionDetails').evaluate((details) => {
      details.open = true;
    });
    await page.locator('#start').click();
    await page.waitForFunction(
      () => document.querySelector('#sessionState').textContent === '练习进行中',
    );
    await page.locator('[data-module="face"][data-detection="tracked"]').waitFor();
    await waitForPaint(page, true);
    let count = await pixels(page);
    assert.ok(
      count.green > 100 && count.blue > 20,
      'both body and face must render without reminder goals',
    );
    assert.equal(await page.locator('[data-module="face"]').getAttribute('data-rule'), 'off');
    assert.equal(await page.locator('#idealPose').isHidden(), true);
    assert.equal(await page.locator('#smileCue').isHidden(), true);
    assert.equal(
      await page.locator('[data-module="face"] .detection-state').textContent(),
      '提醒未开启',
    );
    assert.equal(await page.locator('#detectionRows .detection-values').count(), 0);
    assert.doesNotMatch(
      await page.locator('#detectionRows').textContent(),
      /模型输入|阈值|排队请求|推理|ms|queueDepth|结果年龄/,
    );
    assert.ok(
      await page
        .locator('.detection-row')
        .evaluateAll((rows) => rows.every((row) => row.children.length === 3)),
    );

    await page.locator('#toggleCues').click();
    await page.locator('#snooze').click();
    await page.waitForTimeout(400);
    count = await pixels(page);
    assert.ok(
      count.green > 100 && count.blue > 20,
      'pausing/snoozing advice must not suppress diagnostics',
    );

    const display = await context.newCDPSession(page);
    for (const [name, viewport, scale] of [
      ['desktop', { width: 1440, height: 1000 }, 1],
      ['mobile', { width: 390, height: 844 }, 2],
      ['wide', { width: 1800, height: 900 }, 1.25],
      ['portrait', { width: 600, height: 1100 }, 1.5],
    ]) {
      await page.setViewportSize(viewport);
      await display.send('Emulation.setDeviceMetricsOverride', {
        ...viewport,
        deviceScaleFactor: scale,
        mobile: false,
      });
      await page.waitForTimeout(400);
      const geometry = await page.evaluate(() => {
        const canvas = document.querySelector('#skeleton'),
          video = document.querySelector('#cameraVideo');
        const c = canvas.getBoundingClientRect(),
          v = video.getBoundingClientRect();
        // Landmarks are in native video pixels; CSS handles fit, centering and mirror.
        // Do not repeat that display transform when sampling the bitmap itself.
        const x = 0.2 * canvas.width,
          y = 0.45 * canvas.height;
        const px = canvas
          .getContext('2d')
          .getImageData(Math.round(x) - 2, Math.round(y) - 2, 5, 5).data;
        return {
          canvasRect: [c.x, c.y, c.width, c.height],
          videoRect: [v.x, v.y, v.width, v.height],
          canvasTransform: getComputedStyle(canvas).transform,
          videoTransform: getComputedStyle(video).transform,
          canvasFit: getComputedStyle(canvas).objectFit,
          videoFit: getComputedStyle(video).objectFit,
          canvasPosition: getComputedStyle(canvas).objectPosition,
          videoPosition: getComputedStyle(video).objectPosition,
          canvasSize: [canvas.width, canvas.height],
          videoSize: [video.videoWidth, video.videoHeight],
          scale: devicePixelRatio,
          shoulderPixel: px.some((value, index) => index % 4 === 3 && value > 32),
        };
      });
      assert.deepEqual(geometry.canvasRect, geometry.videoRect);
      assert.deepEqual(geometry.canvasSize, geometry.videoSize);
      assert.equal(geometry.scale, scale);
      assert.equal(geometry.canvasFit, 'contain');
      assert.equal(geometry.canvasFit, geometry.videoFit);
      assert.equal(geometry.canvasPosition, geometry.videoPosition);
      assert.equal(geometry.canvasTransform, 'matrix(-1, 0, 0, 1, 0, 0)');
      assert.equal(geometry.canvasTransform, geometry.videoTransform);
      assert.equal(
        geometry.shoulderPixel,
        true,
        'normalized shoulder must map to native video pixels at every viewport and DPR',
      );
      await page.screenshot({
        path: path.join(output, `rehearsal-diagnostics-${name}.png`),
        fullPage: true,
      });
    }
    await display.send('Emulation.clearDeviceMetricsOverride');
    await display.detach();
    await page.setViewportSize({ width: 390, height: 844 });
    // A paused video still has live capture tracks, but cannot supply fresh frames.
    await page.locator('#cameraVideo').evaluate((video) => video.pause());
    await page.locator('[data-module="pose"][data-detection="stale"]').waitFor();
    await page.locator('[data-module="face"][data-detection="stale"]').waitFor();
    await waitForPaint(page, false);
    assert.equal(await page.locator('#sessionState').textContent(), '练习进行中');
    await page.locator('#cameraVideo').evaluate((video) => video.play());
    await page.locator('[data-module="face"][data-detection="tracked"]').waitFor();
    await waitForPaint(page, true);

    await page.locator('#showDetections').uncheck();
    await waitForPaint(page, false);
    await page.locator('#showDetections').check();
    await page.locator('[data-module="face"][data-detection="tracked"]').waitFor();
    await waitForPaint(page, true);

    await page.evaluate(() => {
      window.__diagnosticStub.poseMissing = true;
      window.__diagnosticStub.faceMissing = true;
    });
    await page.locator('[data-module="pose"][data-detection="missing"]').waitFor();
    await page.locator('[data-module="face"][data-detection="missing"]').waitFor();
    assert.match(
      await page.locator('[data-module="pose"] .detection-state').textContent(),
      /数据不足|暂无法判断/,
    );
    assert.match(
      await page.locator('[data-module="face"] .detection-state').textContent(),
      /数据不足|暂无法判断/,
    );
    await page.screenshot({
      path: path.join(output, 'rehearsal-simplified-missing.png'),
      fullPage: true,
    });
    await waitForPaint(page, false);
    await page.evaluate(() => {
      window.__diagnosticStub.poseMissing = false;
      window.__diagnosticStub.faceMissing = false;
      window.__diagnosticStub.faceError = true;
    });
    await page.locator('[data-module="face"][data-detection="error"]').waitFor();
    assert.equal(
      await page.locator('[data-module="face"] .detection-state').textContent(),
      '检测失败',
    );
    assert.doesNotMatch(
      await page.locator('[data-module="face"]').textContent(),
      /scripted face failure/,
    );
    await page.screenshot({
      path: path.join(output, 'rehearsal-simplified-error.png'),
      fullPage: true,
    });
    await waitForPaint(page, true);
    count = await pixels(page);
    assert.ok(
      count.green > 100 && count.blue === 0,
      'face failure must clear its points while body remains visible',
    );

    await page.locator('#stop').click();
    await page.locator('#review').waitFor({ state: 'visible' });
    await waitForPaint(page, false);
    const report = await reportDownload(page);
    assert.equal(report.schema, 'stagecue-diagnostics-v1');
    const serialized = JSON.stringify(report);
    assert.ok(
      !/"(?:points|faceLandmarks|audio|video|text|transcript)"\s*:/.test(serialized),
      'diagnostic export must exclude media, landmarks and transcript',
    );
    assert.ok(serialized.includes('missing') && serialized.includes('error'));

    await page.evaluate(() => {
      window.__diagnosticStub.faceError = false;
      window.__diagnosticStub.faceMissing = true;
      window.__diagnosticStub.poseMissing = true;
    });
    await page.locator('#start').click();
    await page.locator('[data-module="face"][data-detection="missing"]').waitFor();
    await waitForPaint(page, false);
    await page.locator('#stop').click();
    await page.locator('#review').waitFor({ state: 'visible' });
    const restarted = JSON.stringify(await reportDownload(page));
    assert.ok(
      !restarted.includes('"detection":"error"'),
      'new round must not retain prior failure history',
    );

    // Pose inference failure clears only body/head evidence. Camera and Face
    // remain usable even with microphone disabled, so the round must continue.
    await page.evaluate(() => {
      window.__diagnosticStub.faceMissing = false;
      window.__diagnosticStub.poseMissing = false;
    });
    await page.locator('#start').click();
    await page.locator('[data-module="face"][data-detection="tracked"]').waitFor();
    await page.evaluate(() => {
      window.__diagnosticStub.poseError = true;
    });
    await assertPoseFailureIsolation(page);
    const failed = await reportDownload(page);
    assert.ok(
      failed.failures.some(
        (failure) =>
          failure.kind === 'pose' && /scripted pose inference failure/.test(failure.message),
      ),
    );
    assert.ok(!failed.failures.some((failure) => failure.kind === 'face'));
    await page.locator('#stop').click();
    await page.locator('#review').waitFor({ state: 'visible' });
    await waitForPaint(page, false);

    // Pose load failure also leaves capture and Face running; the new round's
    // diagnostics must contain this failure without retaining the prior one.
    await page.evaluate(() => {
      window.__diagnosticStub.poseError = false;
      window.__diagnosticStub.poseStartupError = true;
    });
    await page.locator('#start').click();
    await assertPoseFailureIsolation(page);
    assert.equal(await page.locator('#exportDiagnostics').isEnabled(), true);
    const startup = await reportDownload(page);
    assert.ok(
      startup.failures.some(
        (failure) =>
          failure.kind === 'pose' && /scripted pose startup failure/.test(failure.message),
      ),
    );
    assert.ok(
      !startup.failures.some((failure) => /inference failure/.test(failure.message)),
      'startup attempt must begin a fresh failure history',
    );
    assert.ok(!startup.failures.some((failure) => failure.kind === 'face'));
    await page.locator('#stop').click();
    await page.locator('#review').waitFor({ state: 'visible' });
    await waitForPaint(page, false);
    assert.equal(
      await page.evaluate(() =>
        window.__smokeStreams.flatMap((s) => s.getTracks()).every((t) => t.readyState === 'ended'),
      ),
      true,
      'stopping after either Pose failure still releases all capture tracks',
    );

    // Actual loss of the last capture device still auto-stops the round.
    await page.evaluate(() => {
      window.__diagnosticStub.poseStartupError = false;
    });
    await page.locator('#start').click();
    await page.locator('[data-module="face"][data-detection="tracked"]').waitFor();
    await waitForPaint(page, true);
    count = await pixels(page);
    assert.ok(count.green > 100 && count.blue > 20, 'restart restores both model pipelines');
    await page.locator('#cameraVideo').evaluate((video) => {
      video.srcObject.getTracks()[0].dispatchEvent(new Event('ended'));
    });
    await page.waitForFunction(
      () => document.querySelector('#sessionState').textContent === '这一轮已完成',
    );
    await page.locator('#detectionFailure').waitFor({ state: 'visible' });
    await waitForPaint(page, false);
    const disconnected = await reportDownload(page);
    assert.ok(disconnected.failures.some((failure) => /摄像头已断开/.test(failure.message)));
    assert.deepEqual(errors, []);
    assert.equal(
      await page.evaluate(() =>
        window.__smokeStreams.flatMap((s) => s.getTracks()).every((t) => t.readyState === 'ended'),
      ),
      true,
    );
    return [
      'diagnostic skeleton/face independent of goal, pause and snooze',
      'native video coordinate mapping, mirror and DPR 1/1.25/1.5/2 across four viewports',
      'missing landmarks, face failure, stop/restart and released synthetic capture',
      'diagnostic export with timestamps, states and no media/landmark/transcript payload',
      'stale paused-video observations clear canvas and recover on playback',
      'Pose load/inference failures preserve live camera and Face while body/head report failure',
      'stop/restart releases failed pipelines; actual camera disconnection auto-stops and preserves diagnostics',
    ];
  } catch (error) {
    await page.screenshot({
      path: path.join(output, 'rehearsal-diagnostics-failure.png'),
      fullPage: true,
    });
    throw new Error(
      `${error.message}\nDiagnostic states: ${await page.locator('#detectionRows').innerText()}\nPage errors: ${errors.join('; ')}`,
      { cause: error },
    );
  } finally {
    await page.close();
  }
}
