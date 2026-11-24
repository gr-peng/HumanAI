import assert from 'node:assert/strict';
import path from 'node:path';

// Run with Chromium's fake capture device. The real camera/face input classes,
// trackers, policy and view run unchanged; model observations, timed stable words
// and PCM activity are controlled. No final is needed to exercise pace advice.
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
      points[33]={x:s.faceX-.04,y:.23};
      points[263]={x:s.faceX+.04,y:.23};
      points[1]={x:s.faceX+.08*s.faceYaw,y:.26};
      points[152]={x:s.faceX,y:.35};
      return {faceLandmarks:[points],faceBlendshapes:[{categories:[
        {categoryName:'mouthSmileLeft',score:s.smile},
        {categoryName:'mouthSmileRight',score:s.smile},
        ...['browInnerUp','browOuterUpLeft','browOuterUpRight','browDownLeft','browDownRight',
          'mouthFrownLeft','mouthFrownRight','mouthPucker','eyeBlinkLeft','eyeBlinkRight']
          .map(categoryName=>({categoryName,score:categoryName.startsWith('eyeBlink')&&s.blinkPeriodic&&s.faceCalls%6===0?.9:.02})),
        {categoryName:'jawOpen',score:.1}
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
      this.active=true;this.onReady();this.origin=this.now();this.samplesSeen=0;
      this.acousticEnd=this.origin;
      this.onStatus('active','测试音频已连接');
      const tick=()=>{
        const s=window.__cueTest,endSample=Math.round((this.now()-this.origin)*16000);
        if(endSample<=this.samplesSeen)return;
        const start=this.origin+this.samplesSeen/16000,end=this.origin+endSample/16000;
        this.onLevel({start,end,rms:s.speaking ? .05 : 0,
          voiceActive:s.speaking,speechDetected:s.speaking});
        this.onObservation({kind:'audio',status:'active',at:performance.now(),
          measurements:{voiceActive:s.speaking,sampleEnd:end}});
        this.onSamples(new Float32Array(endSample-this.samplesSeen),
          {sampleRate:16000,startSample:this.samplesSeen,audioOrigin:this.origin});
        if(end-this.acousticEnd>=8){
          this.onResult({start:this.acousticEnd,end,valid:true,acousticOnly:true,
            acoustics:{voicedFrames:s.speaking?50:0,rangeSemitones:s.speaking?5:null}});
          this.acousticEnd=end;
        }
        this.samplesSeen=endSample;
      };
      tick();this.timer=setInterval(tick,100);
    }
    cancel(){clearInterval(this.timer);this.active=false;this.onLevel({rms:0,voiceActive:false});
      this.onObservation({kind:'audio',status:'off',at:performance.now()});}
    async finish(){this.cancel();return {incomplete:false};}
  }
`;

const speech = `
  export class LocalSpeech {
    constructor(callbacks){Object.assign(this,callbacks);this.active=false;}
    async prepare(){
      this.active=true;this.failed=false;this.origin=null;this.words=[];this.revision=0;
      this.sessionId=crypto.randomUUID();window.__cueTest.finalResults=0;
      this.onStatus('active','测试稳定英文字幕已连接');
    }
    feed(samples,{startSample,audioOrigin}){
      if(!this.active)return;
      if(this.origin===null){this.origin=audioOrigin;this.nextWord=audioOrigin+.125;}
      const s=window.__cueTest,end=audioOrigin+(startSample+samples.length)/16000;
      this.end=end;
      this.onProgress({audioOrigin,capturedEnd:end,processedEnd:end});
      if(s.invalid){
        this.failed=true;this.active=false;
        this.onGap({start:this.origin,end,text:'',valid:false,reason:'测试识别片段有缺失'});
        this.onStatus('error','测试识别片段有缺失');
        return;
      }
      const before=this.words.length;
      while(this.nextWord<end){
        if(s.speaking)this.words.push({text:'sample',start:this.nextWord,end:null,
          timingSource:'zipformer-token-start'});
        this.nextWord+=.25;
      }
      if(this.words.length!==before)this.emit(false);
      this.onObservation({kind:'asr',status:'active',at:performance.now(),
        measurements:{sampleEnd:end,resultAt:performance.now(),resultStart:this.origin,
          resultEnd:end,queueDepth:0,bufferSeconds:0,busy:false}});
    }
    emit(final){
      const count=final?this.words.length:Math.max(0,this.words.length-1);
      const text=this.words.map(word=>word.text).join(' ');
      this.onEvent({sessionId:this.sessionId,resultId:this.sessionId+':1',revision:++this.revision,
        state:final?'final':count?'stable':'partial',start:this.origin,end:this.end,audioEnd:this.end,
        text,stableText:this.words.slice(0,count).map(word=>word.text).join(' '),
        stableWordCount:count,words:this.words.map(word=>({...word})),
        timingSource:'zipformer-token-start',valid:true,inferenceMs:0});
      if(final)window.__cueTest.finalResults++;
    }
    async finish(){
      if(this.failed)return {incomplete:true};
      if(this.words.length)this.emit(true);
      this.active=false;
      return {incomplete:false};
    }
    cancel(){this.active=false;}
  }
`;

const setInput = (page, values) => page.evaluate((v) => Object.assign(window.__cueTest, v), values);
const shown = (page, id) => page.locator(`#${id}`).waitFor({ state: 'visible', timeout: 12000 });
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
      faceYaw: 0,
      faceMissing: false,
      faceCalls: 0,
      blinkPeriodic: false,
      smile: 0.7,
      poseMissing: false,
      shoulderShift: 0,
      finalResults: 0,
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
  await page.route('**/rehearsal/local-speech.mjs', (r) =>
    r.fulfill({ contentType: 'text/javascript', body: speech }),
  );
  try {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(base, { waitUntil: 'networkidle' });
    await page.locator('#goalTime').uncheck();
    await page.locator('#goalVoice').uncheck();
    await page.locator('#goalHead').uncheck();
    assert.equal(await page.locator('#goalSmile').isChecked(), true);
    await page.locator('#goalSmile').uncheck();
    assert.equal(await page.locator('#showDetections').isChecked(), false);
    await page.locator('#start').click();
    await page.waitForFunction(
      () => document.querySelector('#sessionState').textContent === '练习进行中',
    );
    await page.waitForFunction(() => window.__cueTest.faceCalls > 2);
    await page.waitForTimeout(1100);
    assert.equal(await page.locator('#rate').textContent(), '—');
    assert.equal(
      await page.locator('#paceCue').isHidden(),
      true,
      'silent input cannot start pace advice',
    );
    await setInput(page, { speaking: true });
    await page.waitForFunction(() => Number(document.querySelector('#rate').textContent) > 160);
    await shown(page, 'paceCue');
    assert.equal(await page.evaluate(() => window.__cueTest.finalResults), 0);
    assert.equal(await page.locator('.transcript-line:not(.provisional)').count(), 0);
    assert.equal(await page.locator('.transcript-line.provisional').count(), 1);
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
    await setInput(page, {
      faceMissing: false,
      poseMissing: true,
      smile: 0.1,
      faceYaw: 0.4,
      blinkPeriodic: true,
    });
    await page.locator('#goalSmile').check();
    const expressionStart = await page.evaluate(() => performance.now());
    await shown(page, 'smileCue');
    const expressionDelay = await page.evaluate(
      (start) => performance.now() - start,
      expressionStart,
    );
    assert.ok(
      expressionDelay >= 4000 && expressionDelay < 6500,
      `expression delay ${expressionDelay}`,
    );
    assert.equal(await page.locator('#smileCue').textContent(), '试着让表情更生动一点 💡');
    assert.equal(await page.locator('#paceCue').isVisible(), true);
    assert.equal(await page.locator('#idealPose').isHidden(), true);
    const expressionHistory = await page.locator('#history li').count();
    for (let sample = 0; sample < 36; sample++) {
      await page.waitForTimeout(250);
      assert.equal(
        await page.locator('#smileCue').isVisible(),
        true,
        'ordinary blinks must not make established advice flicker',
      );
    }
    assert.equal(await page.locator('#history li').count(), expressionHistory);
    await setInput(page, { blinkPeriodic: false });
    await setInput(page, { speaking: false });
    for (let sample = 0; sample < 24; sample++) {
      await page.waitForTimeout(250);
      assert.equal(
        await page.locator('#smileCue').isVisible(),
        true,
        'a long silence cannot withdraw visually supported expression advice',
      );
    }
    await hidden(page, 'paceCue');
    await setInput(page, { smile: 0.7 });
    await hidden(page, 'smileCue');
    assert.match(await page.locator('#faceStatus').textContent(), /可信的表情变化/);
    await setInput(page, { smile: 0.1 });
    await shown(page, 'smileCue');
    assert.equal(
      await page.evaluate(() => window.__cueTest.speaking),
      false,
      'a new visual interval can cue before speech resumes',
    );
    await setInput(page, { speaking: true });
    await shown(page, 'paceCue');
    await setInput(page, { faceYaw: -0.25 });
    await page.waitForTimeout(900);
    assert.equal(
      await page.locator('#smileCue').isVisible(),
      true,
      'a usable reposition preserves supported advice',
    );
    await setInput(page, { faceYaw: 0.8 });
    await hidden(page, 'smileCue');
    assert.match(await page.locator('#faceStatus').textContent(), /脸部侧向较多/);
    await setInput(page, { faceYaw: 0.4 });
    const turnRecovery = await page.evaluate(() => performance.now());
    await shown(page, 'smileCue');
    assert.ok(
      await page.evaluate((start) => performance.now() - start < 3000, turnRecovery),
      'a brief turn does not require eight new seconds',
    );
    await setInput(page, { faceYaw: 0.8 });
    await hidden(page, 'smileCue');
    await page.waitForTimeout(2100);
    assert.equal(await page.locator('#smileCue').isHidden(), true);
    await setInput(page, { faceYaw: 0.4 });
    await page.waitForTimeout(1200);
    assert.equal(
      await page.locator('#smileCue').isHidden(),
      true,
      'a prolonged side view clears the old evidence',
    );
    await shown(page, 'smileCue');
    await setInput(page, { smile: 0.7 });
    await hidden(page, 'smileCue');
    await setInput(page, { smile: 0.1 });
    await page.waitForTimeout(1000);
    assert.equal(
      await page.locator('#smileCue').isHidden(),
      true,
      'a brief interval after expression change does not trigger',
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
    assert.equal(await page.locator('#rate').textContent(), '—');
    assert.match(await page.locator('#rateDetail').textContent(), /缺失|不可用|暂停/);
    await page.locator('#stop').click();
    await shown(page, 'review');
    // A camera-only round must observe expressions without starting audio/ASR.
    await page.locator('#useCamera').check();
    await page.locator('#useMic').uncheck();
    await page.locator('#goalSmile').check();
    await setInput(page, { speaking: false, invalid: false, faceMissing: false, smile: 0.1 });
    await page.locator('#start').click();
    await page.waitForFunction(
      () => document.querySelector('#sessionState').textContent === '练习进行中',
    );
    await shown(page, 'smileCue');
    assert.equal(await page.locator('#useMic').isChecked(), false);
    assert.equal(await page.locator('#paceCue').isHidden(), true);
    assert.equal(await page.locator('#rate').textContent(), '—');
    await setInput(page, { smile: 0.7 });
    await hidden(page, 'smileCue');
    await page.locator('#stop').click();
    await shown(page, 'review');
    assert.equal(await page.locator('#smileCue').isHidden(), true);
    assert.deepEqual(errors, []);
    assert.equal(
      await page.evaluate(() =>
        window.__cueStreams.flatMap((s) => s.getTracks()).every((t) => t.readyState === 'ended'),
      ),
      true,
    );
    return [
      'stable-word pace advice before any final, short/long silence, recovery and invalid input',
      'face anchoring without smile/debug goals and fixed fallback without face/camera',
      'early expression advice with periodic blinks, stable display, confirmed-change recovery and loss reset',
      'visual expression accumulation, maintenance and recovery during silence and microphone-off practice',
      'mild off-axis expression advice, brief turn recovery and prolonged side-view protection',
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
