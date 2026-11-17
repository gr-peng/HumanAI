import assert from 'node:assert/strict';
import path from 'node:path';

// Run with Chromium's fake capture device. The real camera/face input classes,
// trackers, policy and view run unchanged; only model and audio results are fixed.
const models = `
  class Pose {
    static POSE_CONNECTIONS=[{start:11,end:12},{start:11,end:23},{start:12,end:24},{start:23,end:24}];
    detectForVideo() {
      const s=window.__cueTest;
      if (s.poseMissing) return {landmarks:[]};
      const points=Array.from({length:33},()=>({x:.5,y:.5,visibility:.99}));
      for(const [i,x,y] of [[2,.46,.25],[5,.54,.25],[11,.35,.45],[12,.65,.45],[23,.4,.8],[24,.6,.8]])
        points[i]={x:x+(i===11||i===12?s.shoulderShift:0),y,visibility:.99};
      return {landmarks:[points]};
    }
    close() {}
  }
  class Face {
    static FACE_LANDMARKS_TESSELATION=[{start:0,end:1},{start:1,end:2},{start:2,end:3},{start:3,end:0}];
    static FACE_LANDMARKS_CONTOURS=[];
    static FACE_LANDMARKS_LEFT_IRIS=[];
    static FACE_LANDMARKS_RIGHT_IRIS=[];
    detectForVideo() {
      const s=window.__cueTest;
      s.faceCalls++;
      if(s.faceMissing) return {faceLandmarks:[],faceBlendshapes:[]};
      const points=Array.from({length:478},(_,i)=>({
        x:s.faceX+.07*Math.cos(i*2*Math.PI/478),y:.25+.1*Math.sin(i*2*Math.PI/478)
      }));
      return {faceLandmarks:[points],faceBlendshapes:[{categories:[
        {categoryName:'mouthSmileLeft',score:s.smile},
        {categoryName:'mouthSmileRight',score:s.smile}
      ]}]};
    }
    close() {}
  }
  export async function createPoseModel(){return new Pose();}
  export async function createFaceModel(){return new Face();}
`;

const sensors = `
  export {PoseInput,deviceError} from '/rehearsal/sensors.mjs?actual';
  export class AudioInput {
    constructor(callbacks){Object.assign(this,callbacks);this.active=false;}
    async start(){
      this.active=true;this.end=0;this.onReady();this.onStatus('active','测试音频已连接');
      const tick=()=>{
        const s=window.__cueTest,t=this.now();
        this.onLevel({rms:s.speaking ? .05 : 0,voiceActive:s.speaking});
        this.onObservation({kind:'audio',status:'active',at:performance.now(),measurements:{voiceActive:s.speaking}});
        // First result provides the tracker's required eight-second baseline.
        if(t-this.end<(this.end?2:8))return;
        const segment={start:this.end,end:t,valid:!s.invalid,
          text:Array(Math.max(1,Math.round((t-this.end)*4))).fill('sample').join(' ')};
        this.end=t;
        this.onObservation({kind:'asr',status:s.invalid?'error':'active',at:performance.now(),
          measurements:{resultAt:performance.now(),resultStart:segment.start,resultEnd:t}});
        this.onResult(segment);
      };
      tick();this.timer=setInterval(tick,100);
    }
    cancel(){clearInterval(this.timer);this.active=false;this.onLevel({rms:0,voiceActive:false});
      this.onObservation({kind:'audio',status:'off',at:performance.now()});}
    async finish(){this.cancel();return {incomplete:false};}
  }
`;

const setInput = (page, values) => page.evaluate((v) => Object.assign(window.__cueTest, v), values);
const shown = (page, id) => page.locator(`#${id}`).waitFor({ state: 'visible', timeout: 5000 });
const hidden = (page, id) => page.locator(`#${id}`).waitFor({ state: 'hidden', timeout: 5000 });

async function assertPlacement(page) {
  const geometry = await page.evaluate(() => {
    const $ = (id) => document.getElementById(id),
      stage = $('cameraVideo').closest('.stage').getBoundingClientRect(),
      video = $('cameraVideo'),
      scale = Math.min(stage.width / video.videoWidth, stage.height / video.videoHeight),
      width = video.videoWidth * scale,
      height = video.videoHeight * scale,
      box = (element) => {
        const r = element.getBoundingClientRect();
        return { x: r.x - stage.x, y: r.y - stage.y, width: r.width, height: r.height };
      };
    return {
      stage: { width: stage.width, height: stage.height },
      cues: box($('faceCues')),
      pace: box($('paceCue')),
      smile: box($('smileCue')),
      body: $('idealPose').hasAttribute('hidden') ? null : box($('idealPose')),
      caption: $('liveCaption').hidden ? null : box($('liveCaption')),
      face: {
        x: (stage.width - width) / 2 + (1 - window.__cueTest.faceX - 0.07) * width,
        y: (stage.height - height) / 2 + 0.15 * height,
        width: 0.14 * width,
        height: 0.2 * height,
      },
    };
  });
  const overlap = (a, b) =>
    b &&
    Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x) > 1 &&
    Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y) > 1;
  const { cues, stage } = geometry;
  assert.ok(
    cues.x >= 0 &&
      cues.y >= 0 &&
      cues.x + cues.width <= stage.width + 1 &&
      cues.y + cues.height <= stage.height + 1,
    'face cues stay within the stage',
  );
  for (const obstacle of ['face', 'body', 'caption'])
    assert.ok(
      !overlap(cues, geometry[obstacle]),
      `face cues must not obscure ${obstacle}: ${JSON.stringify(geometry)}`,
    );
  assert.ok(!overlap(geometry.pace, geometry.smile), 'pace and smile must have separate rows');
}

export async function runRehearsalCues(context, base, output) {
  const page = await context.newPage(),
    errors = [];
  await page.clock.resume();
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  await page.addInitScript(() => {
    window.__cueTest = {
      speaking: false,
      invalid: false,
      faceX: 0.5,
      faceMissing: false,
      faceCalls: 0,
      smile: 0.7,
      poseMissing: false,
      shoulderShift: 0,
    };
    window.__cueStreams = [];
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (...args) => {
      const stream = await original(...args);
      window.__cueStreams.push(stream);
      return stream;
    };
  });
  await page.route('**/shared/runtime/models.mjs', (r) =>
    r.fulfill({ contentType: 'text/javascript', body: models }),
  );
  await page.route('**/rehearsal/sensors.mjs', (r) =>
    r.fulfill({ contentType: 'text/javascript', body: sensors }),
  );
  try {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(base, { waitUntil: 'networkidle' });
    await page.locator('#captionProvider').selectOption('local');
    await page.locator('#goalTime').uncheck();
    await page.locator('#goalVoice').uncheck();
    await page.locator('#goalHead').uncheck();
    assert.equal(await page.locator('#goalSmile').isChecked(), false);
    assert.equal(await page.locator('#showDetections').isChecked(), false);
    await page.locator('#start').click();
    await page.waitForFunction(
      () => document.querySelector('#sessionState').textContent === '练习进行中',
    );
    await page.waitForFunction(() => window.__cueTest.faceCalls > 2);
    await page.waitForFunction(() => Number(document.querySelector('#rate').textContent) > 160);
    assert.equal(
      await page.locator('#paceCue').isHidden(),
      true,
      'silent input cannot start pace advice',
    );
    await setInput(page, { speaking: true });
    await shown(page, 'paceCue');
    assert.equal(await page.locator('#paceCue').textContent(), 'Slow down ↓');
    assert.notEqual(await page.locator('#faceCues').getAttribute('data-placement'), 'fixed');
    assert.equal(await page.locator('#smileCue').isHidden(), true);
    await page.locator('.stage').screenshot({ path: path.join(output, 'step2-fast-face.png') });

    // Change only the user's goal range, retaining the real ASR-derived tracker.
    await page.locator('#maxRate').fill('400');
    await page.locator('#maxRate').press('Tab');
    await page.locator('#minRate').fill('300');
    await page.locator('#minRate').press('Tab');
    await page.waitForFunction(
      () =>
        !document.querySelector('#paceCue').hidden &&
        document.querySelector('#paceCue').textContent === 'Speed up ↑',
    );
    await setInput(page, { speaking: false });
    await page.waitForTimeout(1100);
    assert.equal(
      await page.locator('#paceCue').isVisible(),
      true,
      'a breath keeps the existing slow advice',
    );
    await hidden(page, 'paceCue');
    await setInput(page, { speaking: true, faceMissing: true });
    await shown(page, 'paceCue');
    assert.equal(await page.locator('#faceCues').getAttribute('data-placement'), 'fixed');
    await setInput(page, { faceMissing: false, poseMissing: true, smile: 0.1 });
    await page.locator('#goalSmile').check();
    await shown(page, 'smileCue');
    assert.equal(await page.locator('#paceCue').isVisible(), true);
    assert.equal(await page.locator('#idealPose').isHidden(), true);
    await setInput(page, { smile: 0.7 });
    await hidden(page, 'smileCue');
    await setInput(page, { smile: 0.1 });
    await page.waitForTimeout(1000);
    assert.equal(
      await page.locator('#smileCue').isHidden(),
      true,
      'short low-smile changes do not trigger',
    );
    await setInput(page, { faceMissing: true });
    await page.waitForFunction(
      () => document.querySelector('[data-module="face"]').dataset.detection === 'missing',
    );
    await setInput(page, { faceMissing: false });
    await page.waitForTimeout(1000);
    assert.equal(
      await page.locator('#smileCue').isHidden(),
      true,
      'face loss resets the expression timer',
    );
    await shown(page, 'smileCue');

    await setInput(page, { poseMissing: false });
    await page.waitForFunction(
      () => document.querySelector('#poseValue').textContent !== '等待入镜',
    );
    await setInput(page, { shoulderShift: 0.2 });
    await shown(page, 'idealPose');
    await page.locator('#showDetections').check();
    for (const [name, size, x] of [
      ['left', { width: 1440, height: 1000 }, 0.9],
      ['right', { width: 1440, height: 1000 }, 0.1],
      ['narrow', { width: 390, height: 844 }, 0.1],
      ['portrait', { width: 600, height: 1100 }, 0.9],
    ]) {
      await page.setViewportSize(size);
      await setInput(page, { faceX: x });
      await page.waitForTimeout(900);
      await page
        .locator('.stage')
        .screenshot({ path: path.join(output, `step2-cues-${name}.png`) });
      await assertPlacement(page);
    }
    const count = await page.locator('#history li').count();
    await page.locator('#toggleCues').click();
    for (const id of ['paceCue', 'smileCue', 'idealPose']) await hidden(page, id);
    assert.equal(
      await page.locator('#skeleton').evaluate((c) =>
        c
          .getContext('2d')
          .getImageData(0, 0, c.width, c.height)
          .data.some((v, i) => i % 4 === 3 && v > 0),
      ),
      true,
      'debug landmarks remain visible when advice is paused',
    );
    await page.locator('#toggleCues').click();
    for (const id of ['paceCue', 'smileCue', 'idealPose']) await shown(page, id);
    assert.equal(
      await page.locator('#history li').count(),
      count,
      'resume does not repeat continuing advice',
    );
    await page.locator('#goalSmile').uncheck();
    await hidden(page, 'smileCue');
    assert.equal(await page.locator('#paceCue').isVisible(), true);
    await page.locator('#goalPose').uncheck();
    await hidden(page, 'idealPose');
    await page.locator('#snooze').click();
    await hidden(page, 'paceCue');
    assert.equal(await page.locator('#headCue').isHidden(), true);
    await page.locator('#stop').click();
    await shown(page, 'review');

    // A new audio-only round still has visible, fixed-position guidance.
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.locator('#useCamera').uncheck();
    await page.locator('#start').click();
    await page.waitForFunction(() => document.querySelector('#rate').textContent === '—');
    await page.waitForFunction(() => Number(document.querySelector('#rate').textContent) > 0);
    await shown(page, 'paceCue');
    assert.equal(await page.locator('#faceCues').getAttribute('data-placement'), 'fixed');
    assert.equal(await page.locator('#emptyTitle').textContent(), '仅音频练习');
    await page.locator('.stage').screenshot({ path: path.join(output, 'step2-audio-only.png') });
    await setInput(page, { invalid: true });
    await hidden(page, 'paceCue');
    assert.match(await page.locator('#rateDetail').textContent(), /片段有缺失/);
    await page.locator('#stop').click();
    await shown(page, 'review');
    assert.deepEqual(errors, []);
    assert.equal(
      await page.evaluate(() =>
        window.__cueStreams.flatMap((s) => s.getTracks()).every((t) => t.readyState === 'ended'),
      ),
      true,
    );
    return [
      'stage pace advice during speech, short/long silence, recovery and invalid input',
      'face anchoring without smile/debug goals and fixed fallback without face/camera',
      'two-second smile advice without pose, recovery and loss reset',
      'concurrent advice, shared controls, stable history and independent debug landmarks',
      'face-edge placement across four viewports avoids face, body cue and subtitles',
    ];
  } catch (error) {
    await page.screenshot({ path: path.join(output, 'step2-cues-failure.png'), fullPage: true });
    throw new Error(
      `${error.message}\nDiagnostics: ${await page.locator('#detectionRows').textContent()}\nErrors: ${errors.join('; ')}`,
      { cause: error },
    );
  } finally {
    await page.close();
  }
}
