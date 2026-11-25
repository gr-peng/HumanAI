import assert from 'node:assert/strict';
import path from 'node:path';

// Real page and fake-device capture; controlled local ASR responses isolate
// duration, reminder controls and lifecycle from model availability.
export async function runRehearsalFlow(context, base, output) {
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/api/rehearsal/speech/status', (route) =>
    route.fulfill({ json: { state: 'ready', message: '本机英文字幕已就绪' } }),
  );
  await page.route('**/rehearsal/local-speech.mjs', (route) =>
    route.fulfill({
      contentType: 'text/javascript',
      body: `
      export class LocalSpeech {
        constructor(callbacks){Object.assign(this,callbacks);window.__flowSpeech=this;}
        async prepare(){this.active=true;this.onStatus('active','本机英文字幕已就绪');}
        feed(){}
        finish(){this.active=false;return new Promise(resolve=>{window.__finishFlow=()=>resolve({incomplete:false});});}
        cancel(){this.active=false;}
      }
    `,
    }),
  );
  try {
    await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(base, { waitUntil: 'networkidle' });
    assert.equal(
      await page
        .locator(
          '#language, #captionProvider, #scriptMode, #useScriptSelection, #useFullScript, #scriptScopeStatus',
        )
        .count(),
      0,
    );
    assert.equal(
      await page.locator('#captionSetting, #speechServiceStatus, #referenceScript').count(),
      0,
    );
    const emphasisRequests = [];
    page.on('request', (req) => {
      if (req.url().includes('/api/rehearsal/emphasis')) emphasisRequests.push(req.url());
    });
    await page.locator('#loadDemoScript').click();
    assert.match(await page.locator('#emphasisSource').textContent(), /share a simple idea/);
    assert.equal(await page.locator('#scriptName').textContent(), '一分钟英文演示稿');
    assert.equal(
      await page.locator('#emphasisStatus').textContent(),
      '演示稿已就绪，可开始字幕对照。',
    );
    assert.deepEqual(emphasisRequests, []);
    await page.locator('#removeScript').click();
    assert.equal(await page.locator('#audioCoach details').evaluate((el) => el.open), false);
    assert.equal(await page.locator('#goalSmile').isChecked(), true);
    assert.equal(await page.locator('#duration option').count(), 4);
    await page.locator('#duration').selectOption('2');
    await page.clock.runFor(250);
    assert.equal(await page.locator('#remaining').textContent(), '02:00');
    assert.equal(await page.locator('#durationTag').textContent(), '2 分钟');
    await page.locator('#detectionDetails').evaluate((element) => {
      element.open = true;
    });
    assert.match(await page.locator('#detectionRows').textContent(), /未开启/);
    assert.equal(await page.locator('#detectionRows .detection-values').count(), 0);
    await page.screenshot({
      path: path.join(output, 'rehearsal-simplified-idle.png'),
      fullPage: true,
    });
    await page.locator('#useCamera').uncheck();
    await page.locator('#goalVoice').uncheck();
    await page.clock.pauseAt(new Date('2026-01-01T01:00:00Z'));
    await page.locator('#start').click();
    await page.waitForFunction(
      () => document.querySelector('#sessionState').textContent === '练习进行中',
    );
    assert.equal(await page.locator('#duration').isDisabled(), true);
    await page.clock.runFor(10000);
    assert.equal(await page.locator('#remaining').textContent(), '01:50');
    assert.ok(
      Number.parseFloat(
        await page.locator('#timeFill').evaluate((element) => element.style.width),
      ) > 8,
    );
    assert.equal(await page.locator('#rate').textContent(), '—');
    assert.equal(await page.locator('#history li').count(), 0);
    const transcript = 'Today our team presents a simple idea about helping people.';
    await page.evaluate((text) => {
      window.__flowSpeech.onEvent({
        sessionId: 'flow',
        resultId: 'flow:1',
        revision: 1,
        state: 'final',
        start: 0,
        end: 10,
        audioEnd: 10,
        text,
        stableText: text,
        stableWordCount: text.split(' ').length,
        words: text
          .split(' ')
          .map((text) => ({ text, start: null, end: null, timingSource: 'unavailable' })),
        timingSource: 'zipformer-token-start',
        valid: true,
      });
    }, transcript);
    await page.clock.runFor(250);
    assert.equal(await page.locator('#liveCaptionText').textContent(), transcript);
    assert.equal(await page.locator('.transcript-line:not(.provisional)').count(), 1);
    assert.equal(
      await page.locator('#rate').textContent(),
      '—',
      'unknown word times cannot support pace',
    );
    assert.equal(await page.locator('#paceCue').isHidden(), true);
    assert.match(await page.locator('[data-module="pace"]').textContent(), /数据不足|暂无法判断/);
    assert.doesNotMatch(
      await page.locator('#detectionRows').textContent(),
      /模型输入|阈值|排队请求|推理|ms|queueDepth|结果年龄/,
    );
    await page.screenshot({
      path: path.join(output, 'rehearsal-simplified-insufficient.png'),
      fullPage: true,
    });

    await page.clock.runFor(75000);
    await page.locator('#toggleCues').click();
    assert.match(await page.locator('#toggleCues').textContent(), /恢复提醒/);
    await page.clock.runFor(10000);
    assert.equal(await page.locator('#history li').count(), 0, 'paused time reminder stays hidden');
    await page.locator('#toggleCues').click();
    await page.clock.runFor(2500);
    assert.match(await page.locator('#cueTitle').textContent(), /30 秒/);
    assert.equal(await page.locator('#history li').count(), 1);
    await page.locator('#snooze').click();
    await page.clock.runFor(250);
    assert.equal(
      await page.locator('#cueCard').evaluate((element) => element.classList.contains('has-cue')),
      false,
    );
    assert.match(await page.locator('#remaining').textContent(), /^00:2/);
    await page.screenshot({
      path: path.join(output, 'rehearsal-simplified-active.png'),
      fullPage: true,
    });

    await page.locator('#stop').click();
    await page.clock.runFor(250);
    assert.equal(await page.locator('#sessionState').textContent(), '设备已关闭 · 整理中');
    assert.equal(await page.locator('#rate').textContent(), '—');
    await page.evaluate(() => window.__finishFlow());
    await page.locator('#review').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#sessionState').textContent(), '这一轮已完成');
    assert.equal(await page.locator('#duration').isDisabled(), false);
    assert.equal(await page.locator('#rate').textContent(), '—');
    const stats = await page.locator('#reviewStats strong').allTextContents();
    assert.equal(stats[0], await page.locator('#elapsed').textContent());
    assert.equal(stats[1], '—');
    assert.equal(stats[2], '1');
    const downloadPromise = page.waitForEvent('download');
    await page.locator('#export').click();
    const stream = await (await downloadPromise).createReadStream();
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    const report = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    assert.equal(report.schema, 'stagecue-session-v4');
    assert.equal(report.language, 'english');
    assert.ok(
      report.settings
        .filter((item) => Object.hasOwn(item, 'captionProvider'))
        .every((item) => item.captionProvider === 'streaming' && item.language === 'english'),
    );
    assert.equal(report.settings[0].captionProvider, 'streaming');
    assert.equal(report.settings[0].duration, 2);
    assert.equal(report.segments.length, 1);
    assert.equal(report.segments[0].text, transcript);
    assert.equal(report.cues.length, 1);
    assert.ok(report.durationSeconds > 97);
    assert.ok(report.metrics.length > 0);
    assert.ok(report.metrics.every((metric) => metric.rate === null));
    assert.ok(report.metrics.every((metric) => metric.time <= report.durationSeconds + 0.05));
    assert.ok(report.limitations.includes('No raw audio or video included'));
    assert.ok(!('audio' in report) && !('video' in report));
    assert.ok(
      await page.evaluate(() =>
        window.__smokeStreams.flatMap((s) => s.getTracks()).every((t) => t.readyState === 'ended'),
      ),
    );
    await page.clock.runFor(2000);
    assert.equal(await page.locator('#elapsed').textContent(), stats[0]);
    assert.match(await page.locator('#detectionRows').textContent(), /未开启/);
    await page.screenshot({
      path: path.join(output, 'rehearsal-simplified-finished.png'),
      fullPage: true,
    });
    assert.deepEqual(errors, []);
    return [
      'fixed English/local streaming UI and unchanged duration, countdown and progress',
      'pause/resume and snooze preserve planned-time reminder behavior',
      'insufficient word timing remains unavailable in active/finishing/finished phases',
      'compact idle/active/finished detection states, session export and released capture',
    ];
  } finally {
    await page.close();
  }
}
