import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// Controlled audio/recognition clocks; actual app, tracker, cues, view and report.
const sensors = `
  export {PoseInput,deviceError} from '/rehearsal/sensors.mjs?actual';
  export class AudioInput {
    constructor(callbacks){Object.assign(this,callbacks);window.__paceAudio=this;}
    async start(){
      this.active=true; this.onReady(); this.origin=this.now(); this.end=this.origin;
      this.onStatus('active','测试音频');
      this.timer=setInterval(()=>{
        const start=this.end,end=this.now(), s=window.__paceTest;
        this.end=end;
        this.onLevel({rms:s.speaking?.05:0,voiceActive:s.speaking||s.heldVoice,speechDetected:s.speaking,start,end});
        this.onObservation({kind:'audio',status:'active',at:performance.now(),measurements:{sampleEnd:end,voiceActive:s.speaking}});
        this.onSamples(new Float32Array(0),{audioOrigin:this.origin,start,end});
      },100);
    }
    cancel(){clearInterval(this.timer);this.active=false;this.onLevel({rms:0,voiceActive:false});}
    async finish(){this.cancel();return {incomplete:false};}
  }
`;
const speech = `
  export class LocalSpeech {
    constructor(callbacks){Object.assign(this,callbacks);}
    async prepare(){this.cancelled=false;this.words=[];this.revision=0;this.lastWord=-Infinity;this.lastPublished=-Infinity;this.onStatus('ready','测试流式字幕');}
    feed(samples,{audioOrigin,start,end}){
      this.origin=audioOrigin;this.end=end;
      const s=window.__paceTest;
      if(s.speaking && end-this.lastWord>=1/s.wordsPerSecond-0.001){
        this.words.push({text:'word',start:end-0.01,end:null,timingSource:'zipformer-token-start'});
        this.lastWord=end;
      }
      if(!s.backlog && !s.noEvents && end-this.lastPublished >= (s.publishEvery||.1)-1e-7) {
        this.publish('stable');this.lastPublished=end;
      }
      this.onProgress({audioOrigin,capturedEnd:end,processedEnd:s.backlog?Math.max(audioOrigin,end-2):end});
    }
    publish(state){
      const available=this.words.filter(word=>word.start<=this.end-(window.__paceTest.stableDelay||0)).length;
      const count=state==='final'?this.words.length:Math.min(available,Math.max(0,this.words.length-1));
      const event={sessionId:'test',resultId:'test:1',revision:++this.revision,state,
        start:this.origin,end:this.end,audioEnd:this.end,valid:true,
        text:this.words.map(w=>w.text).join(' '),words:this.words.map(word=>({...word})),
        stableWordCount:count,
        stableText:this.words.slice(0,count).map(w=>w.text).join(' ')};
      this.onEvent(event);
      if(window.__paceTest.duplicate)this.onEvent(event);
    }
    async finish(){if(!this.cancelled)this.publish('final');return {incomplete:this.cancelled};}
    cancel(){this.cancelled=true;}
  }
`;

export async function runRehearsalPace(context, base, output) {
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => {
    window.__paceTest = {
      speaking: true,
      heldVoice: false,
      wordsPerSecond: 2,
      backlog: false,
      noEvents: false,
      duplicate: true,
    };
  });
  await page.route('**/rehearsal/sensors.mjs', (r) =>
    r.fulfill({ contentType: 'text/javascript', body: sensors }),
  );
  await page.route('**/rehearsal/local-speech.mjs', (r) =>
    r.fulfill({ contentType: 'text/javascript', body: speech }),
  );
  const configure = (values) => page.evaluate((v) => Object.assign(window.__paceTest, v), values);
  const rate = async () => Number(await page.locator('#rate').textContent());
  try {
    await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
    await page.goto(base);
    await page.clock.pauseAt(new Date('2026-01-01T01:00:00Z'));
    await page.locator('#useCamera').uncheck();
    await page.locator('#goalVoice').uncheck();
    await page.locator('#goalTime').uncheck();
    await page.locator('#start').click();
    await page.clock.runFor(12000);
    assert.ok((await rate()) >= 110 && (await rate()) <= 130);
    assert.equal(await page.locator('#paceCue').isHidden(), true);
    assert.match(await page.locator('#rateDetail').textContent(), /已确认.*数据落后/);
    await configure({ wordsPerSecond: 4 });
    let accelerationDelay = 0;
    while (accelerationDelay < 6000 && (await page.locator('#paceCue').isHidden())) {
      await page.clock.runFor(250);
      accelerationDelay += 250;
    }
    assert.ok(
      accelerationDelay < 6000,
      'local fast speech is shown within the six-second fast passage',
    );
    assert.ok(
      (await rate()) <= 165,
      'local fast evidence can precede the slower eight-second mean',
    );
    assert.match(
      await page.locator('#paceEvidence').textContent(),
      /秒片段.*数据距当前.*近期与末段/,
    );
    await page.screenshot({ path: path.join(output, 'step4-local-fast.png'), fullPage: true });
    await page.clock.runFor(6000 - accelerationDelay);
    await configure({ wordsPerSecond: 2 });
    await page.clock.runFor(3000);
    assert.equal(
      await page.locator('#paceCue').isHidden(),
      true,
      'normal tail withdraws the old fast mean',
    );
    await page.clock.runFor(3000);
    assert.equal(
      await page.locator('#paceCue').isHidden(),
      true,
      'the old fast passage cannot start a late cue',
    );
    await configure({ wordsPerSecond: 4 });
    await page.clock.runFor(11000);
    assert.ok(
      (await rate()) >= 180 && (await rate()) <= 250,
      'stable words update before any final without double counting',
    );
    assert.equal(await page.locator('#transcript .transcript-line:not(.provisional)').count(), 0);
    assert.equal(await page.locator('#paceCue').textContent(), 'Slow down ↓');
    assert.equal(await page.locator('#paceCue').isVisible(), true);
    assert.match(await page.locator('#rateTrend').textContent(), /趋势.*词\/分/);
    await configure({ wordsPerSecond: 1 });
    await page.clock.runFor(11000);
    assert.ok(
      (await rate()) <= 75,
      'a within-utterance speed change replaces the old 8-second window',
    );
    assert.equal(await page.locator('#paceCue').textContent(), 'Speed up ↑');
    assert.equal(await page.locator('#paceCue').isVisible(), true);
    await configure({ wordsPerSecond: 2.5 });
    await page.clock.runFor(3000);
    const normalRecovery = {
      rate: await rate(),
      visible: await page.locator('#paceCue').isVisible(),
      advice: await page.locator('#paceAdvice').textContent(),
      evidence: await page.locator('#paceEvidence').textContent(),
    };
    assert.ok(
      normalRecovery.rate < 105,
      'the eight-second mean still contains the old slow speech',
    );
    assert.equal(
      normalRecovery.visible,
      false,
      'new normal evidence withdraws the old slow advice',
    );
    assert.match(normalRecovery.advice, /近期节奏不支持偏慢/);
    assert.match(normalRecovery.evidence, /已确认区间.*近期.*末段.*不支持偏慢/);
    await page.screenshot({
      path: path.join(output, 'step4-slow-normal-recovery.png'),
      fullPage: true,
    });
    await configure({ wordsPerSecond: 1 });
    await configure({ speaking: false, noEvents: true });
    await page.clock.runFor(8500);
    assert.equal(await page.locator('#paceCue').isHidden(), true);
    assert.match(await page.locator('#rateDetail').textContent(), /停顿|语音|稳定/);
    await configure({ speaking: true, noEvents: false });
    await page.clock.runFor(2000);
    assert.equal(
      await page.locator('#paceCue').isHidden(),
      true,
      'resuming from silence does not immediately request faster speech',
    );
    await page.clock.runFor(7000);
    await configure({ backlog: true });
    await page.clock.runFor(2000);
    assert.equal(await page.locator('#rate').textContent(), '—');
    assert.equal(await page.locator('#paceCue').isHidden(), true);
    assert.match(await page.locator('#rateDetail').textContent(), /积压|落后|延迟/);
    await configure({ backlog: false });
    await page.clock.runFor(3000);
    assert.ok(Number.isFinite(await rate()));
    await page.locator('#stop').click();
    await page.clock.runFor(300);
    assert.equal(await page.locator('#review').isVisible(), true);
    assert.equal(await page.locator('#reviewTrend').isVisible(), true);
    assert.equal(
      await page.locator('#transcript .transcript-line').count(),
      1,
      'final still archives the complete text once',
    );
    const pending = page.waitForEvent('download');
    await page.locator('#export').click();
    const stream = await (await pending).createReadStream();
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    const report = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    assert.equal(report.schema, 'stagecue-session-v4');
    assert.equal(report.pace.summary.units, report.captions[0].words.length);
    assert.ok(report.metrics.some((m) => m.rateReason === 'backlog' && m.rate === null));
    assert.ok(report.metrics.some((m) => Number.isFinite(m.trendRate)));
    assert.ok(report.metrics.some((m) => m.fast.canCue && m.fast.rate > 165 && m.rate <= 165));
    const measured = report.metrics.find((m) => m.rate !== null && m.rateAge > 0);
    assert.ok(measured, 'a supported interval exports its age instead of pretending to end now');
    assert.ok(Math.abs(measured.rateWindowEnd + measured.rateAge - measured.time) <= 0.11);
    assert.ok(Number.isFinite(measured.trendWindowEnd) && Number.isFinite(measured.trendAge));
    assert.ok(Number.isFinite(measured.processingLag));
    assert.equal(typeof measured.canStart, 'boolean');
    assert.ok(report.cues.some((cue) => cue.id === 'fast' && cue.evidenceEnd > cue.evidenceStart));
    const firstFast = report.cues.find((cue) => cue.id === 'fast');
    const confirmation = firstFast.confirmation;
    assert.ok(confirmation && confirmation.duration >= 0.75 && confirmation.rate > 165);
    const confirmedUnits = report.captions[0].words.filter(
      (word) => word.start >= confirmation.start - 1e-7 && word.start < confirmation.end - 1e-7,
    ).length;
    assert.equal(
      confirmation.units,
      confirmedUnits,
      'first fast confirmation counts its own half-open audio interval',
    );
    assert.ok(Math.abs(confirmation.duration - (confirmation.end - confirmation.start)) < 1e-7);
    assert.ok(Math.abs(confirmation.rate - (confirmedUnits * 60) / confirmation.duration) < 1e-7);
    fs.writeFileSync(
      path.join(output, 'step4-pace-transition-observations.json'),
      JSON.stringify({ accelerationDelay, normalRecovery, firstFast }, null, 2),
    );
    const firstTrend = report.metrics.find((m) => Number.isFinite(m.trendRate));
    const plottedFirstX = Number(
      (await page.locator('#reviewTrendLine').getAttribute('d')).trim().match(/^M([\d.]+),/)[1],
    );
    const expectedFirstX = 8 + (firstTrend.trendWindowEnd / report.durationSeconds) * 584;
    assert.ok(
      Math.abs(plottedFirstX - expectedFirstX) <= 0.06,
      'trend points use evidence audio time',
    );
    assert.match(await page.locator('#reviewTrendLabel').textContent(), /音频时间.*统计区间末端/);
    await page.screenshot({ path: path.join(output, 'step4-pace-review.png'), fullPage: true });
    await page.locator('#start').click();
    await page.clock.runFor(1000);
    assert.equal(await page.locator('#rate').textContent(), '—', 'a new round has no old counts');
    let waited = 0;
    while (
      waited < 8000 &&
      !(await page.locator('#paceAdvice').textContent()).includes('正在确认')
    ) {
      await page.clock.runFor(250);
      waited += 250;
    }
    assert.ok(waited < 8000, 'slow speech creates a pending candidate');
    await configure({ speaking: false, heldVoice: true, noEvents: true });
    await page.clock.runFor(2250);
    assert.equal(
      await page.locator('#paceCue').isHidden(),
      true,
      'held speech state cannot first display a cue in raw silence',
    );
    await configure({ speaking: true, heldVoice: false, noEvents: false });
    await page.clock.runFor(4500);
    assert.equal(
      await page.locator('#paceCue').isVisible(),
      true,
      'slow advice can display once real speech resumes',
    );
    await page.evaluate(() => {
      window.__paceAudio.cancel();
      window.__paceAudio.onStatus('error', '测试麦克风断开');
    });
    await page.clock.runFor(500);
    assert.equal(await page.locator('#review').isVisible(), true);
    assert.equal(
      await page.locator('#reviewStats strong').nth(1).textContent(),
      '—',
      'cancelled stable words cannot supply a complete average',
    );
    assert.match(await page.locator('#reviewNote').textContent(), /缺失/);
    assert.deepEqual(errors, []);
    return [
      'local fast evidence before the eight-second mean, normal-tail withdrawal and disclosed data age',
      'stable-word pace before final, fast/slow switching, silence and resuming',
      'normal local evidence withdraws slow advice while the eight-second mean is still low; first fast confirmation exports matching word/time bounds',
      'raw silence prevents first display despite a held speech flag; resumed speech still allows advice',
      'independent audio progress, backlog gating, complete final archive and v4 interval report',
    ];
  } finally {
    await page.close();
  }
}

export async function runRehearsalBatchedPace(context, base, output) {
  const page = await context.newPage();
  const errors = [];
  const trace = [];
  let firstVisible = null;
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => {
    window.__paceTest = {
      speaking: true,
      heldVoice: false,
      wordsPerSecond: 4,
      publishEvery: 1,
      stableDelay: 1,
      backlog: false,
      noEvents: false,
      duplicate: true,
    };
  });
  await page.route('**/rehearsal/sensors.mjs', (r) =>
    r.fulfill({ contentType: 'text/javascript', body: sensors }),
  );
  await page.route('**/rehearsal/local-speech.mjs', (r) =>
    r.fulfill({ contentType: 'text/javascript', body: speech }),
  );
  const configure = (values) => page.evaluate((v) => Object.assign(window.__paceTest, v), values);
  const sample = async (phase, elapsed) => {
    const row = {
      phase,
      elapsed,
      visible: await page.locator('#paceCue').isVisible(),
      advice: await page.locator('#paceAdvice').textContent(),
      evidence: await page.locator('#paceEvidence').textContent(),
    };
    trace.push(row);
    return row;
  };
  try {
    await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
    await page.goto(base);
    await page.clock.pauseAt(new Date('2026-01-01T01:00:00Z'));
    await page.locator('#useCamera').uncheck();
    await page.locator('#goalVoice').uncheck();
    await page.locator('#goalTime').uncheck();
    await page.locator('#start').click();
    for (let elapsed = 0.25; elapsed <= 30; elapsed += 0.25) {
      await page.clock.runFor(250);
      const row = await sample('fast-batches', elapsed);
      if (row.visible) firstVisible ??= elapsed;
      if (firstVisible !== null)
        assert.equal(row.visible, true, `batched fast cue must remain visible at ${elapsed}s`);
    }
    assert.ok(
      firstVisible !== null && firstVisible <= 7,
      'one-second stable batches can establish a fast cue',
    );
    const waitingVisible = trace.filter((row) => {
      const age = row.evidence.match(/数据距当前 ([\d.]+) 秒/);
      return row.visible && age && Number(age[1]) > 1.5;
    });
    assert.ok(
      waitingVisible.length >= 10,
      'display stays stable between batches while disclosed evidence age grows',
    );
    await page.screenshot({ path: path.join(output, 'step4-batched-fast.png'), fullPage: true });

    await configure({ wordsPerSecond: 2 });
    for (let elapsed = 0.25; elapsed <= 6; elapsed += 0.25) {
      await page.clock.runFor(250);
      const row = await sample('normal-batches', elapsed);
      if (elapsed >= 4)
        assert.equal(row.visible, false, 'new normal evidence cancels the fast episode');
    }
    assert.match(await page.locator('#paceAdvice').textContent(), /未达偏快条件|目标内/);

    await configure({ wordsPerSecond: 4 });
    await page.clock.runFor(8000);
    assert.equal(
      await page.locator('#paceCue').isVisible(),
      true,
      'a later fast passage still creates its own cue',
    );
    await configure({ noEvents: true });
    await page.clock.runFor(3500);
    const expired = await sample('no-new-words', 3.5);
    assert.equal(expired.visible, false, 'audio acknowledgements cannot keep an expired cue alive');
    assert.match(expired.advice, /过期|暂停/);
    await configure({ speaking: false, heldVoice: true });
    await page.clock.runFor(3500);
    assert.equal(
      await page.locator('#paceCue').isHidden(),
      true,
      'silence cannot restart the expired cue',
    );
    await page.locator('#stop').click();
    await page.clock.runFor(300);
    assert.equal(await page.locator('#paceCue').isHidden(), true);
    assert.equal(await page.locator('#review').isVisible(), true);
    const pending = page.waitForEvent('download');
    await page.locator('#export').click();
    const stream = await (await pending).createReadStream();
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    const report = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    assert.equal(report.cues.filter((cue) => cue.id === 'fast' && cue.time <= 30).length, 1);
    const metric = report.metrics.find((m) => m.fast.reliable);
    assert.ok(metric.fast.updateAge <= 1.5);
    assert.ok(['fresh', 'waiting-new-words'].includes(metric.fast.evidenceState));

    await configure({ speaking: true, heldVoice: false, noEvents: false });
    await page.locator('#start').click();
    await page.clock.runFor(1000);
    assert.equal(
      await page.locator('#paceCue').isHidden(),
      true,
      'a new session cannot reuse the previous episode',
    );
    await page.locator('#stop').click();
    await page.clock.runFor(300);
    assert.deepEqual(errors, []);
    return [
      'thirty seconds of one-second stable batches display continuously after confirmation without flicker',
      'new normal evidence cancels fast advice; missing new words expires it despite ongoing audio progress',
      'silence, stop/restart and history remain isolated across batched episodes',
    ];
  } finally {
    fs.writeFileSync(
      path.join(output, 'step4-batched-pace-trace.json'),
      JSON.stringify({ firstVisible, trace, errors }, null, 2),
    );
    await page.close();
  }
}
