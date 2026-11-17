import assert from 'node:assert/strict';

// Online fallback keeps captions and lifecycle/report behavior, but its result
// arrival times cannot support word-timed pace. Capture uses Chromium's fake device.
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
    assert.match(await page.locator('#rateDetail').textContent(), /词|时间|备用|语速/);
    assert.equal(await page.locator('#history li').count(), 0);

    // A long final transcript must not turn result-arrival timing into a pace estimate.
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
    assert.equal(await page.locator('#rate').textContent(), '—');
    assert.equal(await page.locator('#paceCue').isHidden(), true);
    assert.equal(
      await page.locator('#history li').count(),
      0,
      'online fallback must not create pace reminders from arrival times',
    );

    // Unsupported timing remains unavailable in active, finishing and finished phases.
    await page.clock.runFor(16000);
    assert.equal(await page.locator('#rate').textContent(), '—');
    assert.equal(await page.locator('#history li').count(), 0);
    await page.locator('#stop').click();
    await page.clock.runFor(250);
    assert.equal(await page.locator('#sessionState').textContent(), '设备已关闭 · 整理中');
    assert.equal(await page.locator('#rate').textContent(), '—');
    assert.deepEqual(errors, []);
    await page.evaluate(() => {
      if (!window.__rehearsalRecognition.stopped) throw new Error('recognition was not stopped');
      window.__rehearsalRecognition.onend();
    });
    await page.locator('#review').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#sessionState').textContent(), '这一轮已完成');
    assert.equal(await page.locator('#rate').textContent(), '—');
    const stats = await page.locator('#reviewStats strong').allTextContents();
    assert.equal(stats[0], await page.locator('#elapsed').textContent());
    assert.equal(stats[1], '—');
    assert.equal(stats[2], '0');

    const downloadPromise = page.waitForEvent('download');
    await page.locator('#export').click();
    const download = await downloadPromise;
    const stream = await download.createReadStream();
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    const report = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    assert.equal(report.schema, 'stagecue-session-v4');
    assert.equal(report.segments.length, 1);
    assert.equal(report.segments[0].text, transcript);
    assert.equal(report.segments[0].valid, true);
    assert.equal(report.segments[0].start, 0);
    assert.equal(report.segments[0].end, 10);
    assert.equal(report.segments[0].timingSource, 'browser-result-arrival');
    assert.equal(report.cues.length, 0);
    assert.ok(report.durationSeconds > 26);
    assert.ok(report.metrics.length > 0);
    assert.ok(report.metrics.every((metric) => metric.rate === null));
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
    assert.equal(await page.locator('#history li').count(), 0);
    assert.equal(await page.locator('#elapsed').textContent(), stats[0]);
    assert.deepEqual(errors, []);
    return [
      'online fallback captions remain available without unsupported pace estimates or reminders',
      'unsupported word timing stays explicit in active, finishing and finished phases',
      'review, v4 exported captions/metrics and released capture tracks',
    ];
  } finally {
    await page.close();
  }
}
