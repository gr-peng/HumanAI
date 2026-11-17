import assert from 'node:assert/strict';

// Exercise the real page, tracker, scheduler and report. Only the external
// SpeechRecognition and vocal-activity boundaries are scripted; capture uses
// Chromium's fake device (its beeps are independent of Playwright's test clock).
export async function runRehearsalFlow(context, base) {
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => {
    window.SpeechRecognition = class {
      constructor() {
        window.__rehearsalRecognition = this;
      }
      start() {
        this.onstart?.();
      }
      stop() {
        // Let the test observe the finishing phase before delivering onend.
        this.stopped = true;
      }
      abort() {}
    };
  });
  try {
    await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
    await page.goto(base, { waitUntil: 'networkidle' });
    await page.evaluate(async () => {
      const { AudioInput } = await import('/rehearsal/sensors.mjs');
      const start = AudioInput.prototype.start;
      AudioInput.prototype.start = async function (...args) {
        await start.apply(this, args);
        const onLevel = this.onLevel;
        this.onLevel = (data) => onLevel({ ...data, voiceActive: this.active });
        this.onLevel({ rms: 0.03 });
      };
    });
    await page.locator('#useCamera').uncheck();
    await page.locator('#captionProvider').selectOption('browser');
    await page.locator('#onlineSpeechConsent').check();
    await page.locator('#goalVoice').uncheck();
    await page.locator('#goalTime').uncheck();
    await page.clock.pauseAt(new Date('2026-01-01T01:00:00Z'));
    await page.locator('#start').click();
    await page.waitForFunction(
      () => document.querySelector('#sessionState').textContent === '练习进行中',
      null,
      { polling: 50, timeout: 10000 },
    );

    await page.clock.runFor(10000);
    assert.equal(await page.locator('#rate').textContent(), '—');
    assert.equal(await page.locator('#rateDetail').textContent(), '等待第一段语音');
    assert.equal(await page.locator('#history li').count(), 0);

    // Forty words over ten seconds: 240 words/minute, above the default 160.
    const transcript =
      'Today our team presents a simple idea about helping people. ' +
      'Clear feedback can support practice and make speaking feel easier. ' +
      'Each person chooses one useful goal for their next presentation. ' +
      'Small changes then build confidence through careful rehearsal and reflection.';
    await page.evaluate((text) => {
      window.__rehearsalRecognition.onresult({
        results: [Object.assign([{ transcript: text }], { isFinal: true })],
      });
    }, transcript);
    await page.clock.runFor(250);
    assert.deepEqual(errors, [], 'valid captions must not interrupt the render loop');
    assert.equal(await page.locator('#liveCaptionText').textContent(), transcript);
    assert.equal(await page.locator('.transcript-line:not(.provisional)').count(), 1);
    assert.equal(await page.locator('#rate').textContent(), '240');
    assert.match(await page.locator('#rateDetail').textContent(), /10 秒窗口.*秒前/);
    assert.match(await page.locator('#paceAdvice').textContent(), /当前偏快/);
    assert.equal(
      await page.locator('#history li').count(),
      0,
      'reminders must wait for persistence',
    );

    // A stable visual suggestion is shown during speech, without waiting for a pause.
    for (let i = 0; i < 12 && !(await page.locator('#history li').count()); i++)
      await page.clock.runFor(250);
    assert.deepEqual(errors, []);
    assert.equal(await page.locator('#history li').count(), 1);
    assert.equal(await page.locator('#cueTitle').textContent(), 'Slow down ↓ · 稍慢一点');
    assert.equal(await page.locator('#paceCue').textContent(), 'Slow down ↓');
    assert.equal(await page.locator('#faceCues').getAttribute('data-placement'), 'fixed');
    assert.match(await page.locator('#cueEvidence').textContent(), /240.*160/);
    assert.equal(await page.locator('#cueCount').textContent(), '1 条提醒');
    await page.getByRole('button', { name: '有帮助', exact: true }).click();

    // A stale result is paused during rehearsal, but remains the final result
    // during both finishing and finished. This exercises both uses of `live`.
    await page.clock.runFor(16000);
    assert.match(await page.locator('#rateDetail').textContent(), /结果已延迟.*暂停提醒/);
    assert.equal(await page.locator('#history li').count(), 1);
    await page.locator('#stop').click();
    await page.clock.runFor(250);
    assert.equal(await page.locator('#sessionState').textContent(), '设备已关闭 · 整理中');
    assert.match(await page.locator('#rateDetail').textContent(), /本轮最后结果/);
    assert.deepEqual(errors, []);
    await page.evaluate(() => {
      if (!window.__rehearsalRecognition.stopped) throw new Error('recognition was not stopped');
      window.__rehearsalRecognition.onend();
    });
    await page.locator('#review').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#sessionState').textContent(), '这一轮已完成');
    assert.match(await page.locator('#rateDetail').textContent(), /本轮最后结果/);
    const stats = await page.locator('#reviewStats strong').allTextContents();
    assert.equal(stats[0], await page.locator('#elapsed').textContent());
    assert.equal(stats[1], '240');
    assert.equal(stats[2], '1');

    const downloadPromise = page.waitForEvent('download');
    await page.locator('#export').click();
    const download = await downloadPromise;
    const stream = await download.createReadStream();
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    const report = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    assert.equal(report.schema, 'stagecue-session-v2');
    assert.equal(report.segments.length, 1);
    assert.equal(report.segments[0].text, transcript);
    assert.equal(report.segments[0].valid, true);
    assert.equal(report.segments[0].start, 0);
    assert.equal(report.segments[0].end, 10);
    assert.equal(report.cues.length, 1);
    assert.equal(report.cues[0].id, 'fast');
    assert.equal(report.cues[0].feedback, 'helpful');
    assert.ok(report.cues[0].time >= 12 && report.cues[0].time <= 13.5);
    assert.ok(report.durationSeconds > 26);
    assert.ok(report.metrics.some((metric) => metric.rate === 240 && metric.rateCoverage === 1));
    // Exported metric timestamps are rounded to tenths of a second.
    assert.ok(report.metrics.every((metric) => metric.time <= report.durationSeconds + 0.05));
    assert.ok(report.limitations.includes('No raw audio or video included'));
    assert.ok(!('audio' in report) && !('video' in report));
    const tracks = await page.evaluate(() =>
      window.__smokeStreams.flatMap((s) => s.getTracks()).map((t) => t.readyState),
    );
    assert.ok(tracks.length > 0);
    assert.ok(tracks.every((state) => state === 'ended'));
    await page.clock.runFor(2000);
    assert.equal(await page.locator('#history li').count(), 1);
    assert.equal(await page.locator('#elapsed').textContent(), stats[0]);
    assert.deepEqual(errors, []);
    return [
      'valid caption → pace rendering → scheduled reminder',
      'stale result in active, finishing and finished phases',
      'review, exported captions/cues/metrics/feedback and released capture tracks',
    ];
  } finally {
    await page.close();
  }
}
