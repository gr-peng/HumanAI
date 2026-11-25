import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sentences, validateSuggestions } from '../../rehearsal/server/emphasis.mjs';
const service = { configured: true, model: 'deepseek-flash', promptVersion: 'script-emphasis-v4' };
const suggestion = (quote) => ({
  kind: 'stress',
  quote,
  context: quote,
  reason: '本段的关键行动。',
  delivery: '可以稍慢或停顿，也可选择其他重点。',
});
const resultFor = (text, version, quotes = ['clean water'], withSentenceAdvice = false) =>
  validateSuggestions(
    {
      sentences: sentences(text).map((s) => ({
        sentenceId: s.id,
        suggestions: [
          ...quotes.filter((quote) => s.text.includes(quote)).map(suggestion),
          ...(withSentenceAdvice && s.text.includes(quotes[0])
            ? ['intonation', 'rhythm'].map((kind) => ({ ...suggestion(''), kind }))
            : []),
        ],
      })),
    },
    text,
    version,
  );
const importText = async (page, text, name = 'practice.txt') => {
  await page
    .locator('#scriptFile')
    .setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(text) });
  await page.waitForFunction(
    (name) => document.getElementById('scriptName').textContent === name,
    name,
  );
};
async function setup(page) {
  await page.route('**/api/rehearsal/speech/status', (r) =>
    r.fulfill({ json: { state: 'ready' } }),
  );
  await page.route('**/rehearsal/app.mjs', (r) =>
    r.fulfill({
      contentType: 'text/javascript',
      body:
        fs.readFileSync('stagecue/rehearsal/app.mjs', 'utf8') +
        '\nwindow.__emphasisFlow={session,emphasis,scriptInput,report:()=>sessionReport(session)};',
    }),
  );
  await page.route('**/rehearsal/local-speech.mjs', (r) =>
    r.fulfill({
      contentType: 'text/javascript',
      body: 'export class LocalSpeech {constructor(c){Object.assign(this,c);}async prepare(){this.active=true;this.onStatus("active","英文字幕已就绪");}feed(){}async finish(){this.active=false;return {incomplete:false};}cancel(){this.active=false;}}',
    }),
  );
}

// Production import/capture/page, controlled LLM responses. No paid request.
export async function runRehearsalEmphasisFlow(context, base) {
  const page = await context.newPage(),
    pending = [],
    errors = [];
  let posts = 0,
    configured = true,
    promptVersion = service.promptVersion;
  page.on('pageerror', (e) => errors.push(e.message));
  await setup(page);
  await page.route('**/api/rehearsal/emphasis/status', (r) =>
    r.fulfill({ json: { ...service, configured, promptVersion } }),
  );
  await page.route('**/api/rehearsal/emphasis', (r) => {
    posts++;
    pending.push(r);
  });
  const next = async () => {
    for (let i = 0; i < 200 && !pending.length; i++) await page.waitForTimeout(10);
    assert.ok(pending.length, 'expected suggestion request');
    return pending.shift();
  };
  const complete = async (route) => {
    const { text, scriptVersion, ...extra } = route.request().postDataJSON();
    assert.deepEqual(extra, {});
    await route
      .fulfill({
        json: { ...resultFor(text, scriptVersion, ['clean water'], true), promptVersion },
      })
      .catch(() => {});
  };
  const state = () => page.evaluate(() => window.__emphasisFlow.emphasis.status);
  const waitState = (expected) =>
    page.waitForFunction(
      (expected) => window.__emphasisFlow.emphasis.status === expected,
      expected,
    );
  const start = async () => {
    await page.locator('#start').click();
    await page.waitForFunction(() => window.__emphasisFlow.session.phase === 'active');
  };
  const stop = async () => {
    await page.locator('#stop').click();
    await page.waitForFunction(() => window.__emphasisFlow.session.phase === 'finished');
  };
  try {
    await page.goto(base);
    await page.waitForFunction(() => window.__emphasisFlow);
    await page.locator('#useMic').uncheck();
    await page.locator('#goalVoice').uncheck();
    const text = 'Our plan brings clean water to every home.';
    await importText(page, text);
    const first = await next();
    assert.equal(await page.evaluate(() => window.__emphasisFlow.session.phase), 'idle');
    assert.equal(await page.locator('#emphasisSource').textContent(), text);
    assert.equal(await state(), 'loading');
    await complete(first);
    await waitState('complete');
    assert.equal(await page.locator('.emphasis-mark').count(), 1);
    await page.locator('#useCamera').uncheck();
    await page.locator('#useMic').check();
    for (let i = 0; i < 2; i++) {
      await start();
      assert.equal(await page.locator('#scriptFile').isDisabled(), true);
      assert.equal(await page.locator('#removeScript').isDisabled(), true);
      await page.locator('.emphasis-mark').click();
      assert.equal(await page.locator('#emphasisCard').isVisible(), true);
      assert.equal(await page.locator('.emphasis-card-group').count(), 3);
      await page.keyboard.press('Escape');
      await page.locator('.emphasis-sentence-button').focus();
      await page.keyboard.press('Enter');
      assert.equal(await page.locator('.emphasis-card-group').count(), 2);
      await page.keyboard.press('Escape');
      await stop();
      assert.equal(await page.locator('#scriptFile').isDisabled(), false);
    }
    assert.equal(posts, 1, 'start/stop does not repeat or cancel preparation');
    assert.equal(
      await page.evaluate(() =>
        window.__emphasisFlow.report().settings.every((s) => s.cooldown === 3),
      ),
      true,
    );
    await importText(page, text, 'same.txt');
    await waitState('complete');
    assert.equal(posts, 1);
    const oldReport = await page.evaluate(() => window.__emphasisFlow.report());
    promptVersion = 'next-prompt';
    await importText(page, text, 'same-after-service-update.txt');
    await complete(await next());
    await waitState('complete');
    assert.equal(posts, 2, 'new service prompt invalidates a completed same-script cache');
    assert.equal(
      await page.evaluate(() => window.__emphasisFlow.emphasis.result.promptVersion),
      promptVersion,
    );
    assert.deepEqual(await page.evaluate(() => window.__emphasisFlow.report()), oldReport);
    await importText(page, 'Second clean water proposal.', 'second.txt');
    const old = await next();
    await importText(page, 'Third clean water proposal.', 'third.txt');
    const current = await next();
    await complete(current);
    await waitState('complete');
    await complete(old);
    await page.waitForTimeout(50);
    assert.equal(
      await page.evaluate(() => window.__emphasisFlow.emphasis.text),
      'Third clean water proposal.',
    );
    assert.deepEqual(
      await page.evaluate(() => window.__emphasisFlow.report()),
      oldReport,
      'new preparation cannot rewrite the previous round',
    );
    await importText(page, 'Truncated clean water proposal.', 'truncated.txt');
    const cut = await next();
    await cut.fulfill({
      status: 502,
      json: { code: 'incomplete', error: '输出截断，未发布本次结果。' },
    });
    await waitState('incomplete');
    assert.match(await page.locator('#emphasisStatus').textContent(), /截断/);
    assert.equal(await page.locator('.emphasis-mark').count(), 0);
    assert.equal(
      await page.locator('#emphasisSource').textContent(),
      'Truncated clean water proposal.',
    );
    configured = false;
    await importText(page, 'Unavailable clean water proposal.', 'offline.txt');
    await waitState('unconfigured');
    assert.match(await page.locator('#emphasisSource').textContent(), /Unavailable/);
    await start();
    await stop();
    configured = true;
    await importText(page, 'Pending clean water proposal.', 'pending.txt');
    const late = await next();
    await start();
    await stop();
    assert.equal(await state(), 'loading', 'stop must not cancel current-script request');
    await complete(late);
    await waitState('complete');
    const report = await page.evaluate(() => window.__emphasisFlow.report());
    assert.equal(report.emphasis.complete, true);
    assert.equal(report.emphasis.scope, 'script-only');
    assert.equal(report.emphasis.sentences.length, 1);
    assert.deepEqual(
      new Set(report.emphasis.suggestions.map((s) => s.kind)),
      new Set(['stress', 'intonation', 'rhythm']),
    );
    for (const field of ['checks', 'summaries', 'alignmentEpoch'])
      assert.equal(field in report.emphasis, false);
    assert.equal(report.script.name, 'pending.txt');
    await page.locator('#removeScript').click();
    await waitState('no-script');
    assert.equal(await page.locator('.emphasis-mark').count(), 0);
    assert.deepEqual(await page.evaluate(() => window.__emphasisFlow.report()), report);
    await start();
    await stop();
    assert.equal(await page.evaluate(() => window.__emphasisFlow.report().script.text), '');
    assert.deepEqual(errors, []);
    return [
      'File import auto-analyzes before rehearsal without microphone/voice; cache survives rounds',
      'Replacement cancels and isolates late responses; unavailable/truncated suggestions retain original',
      'Word and sentence advice stay interactive during rehearsal; stop permits pending suggestions; removal and previous-round reports remain independent',
    ];
  } finally {
    for (const r of pending) await r.abort().catch(() => {});
    await page.close();
  }
}

export async function runRehearsalEmphasis(context, base, output) {
  const page = await context.newPage(),
    errors = [];
  let pending;
  page.on('pageerror', (e) => errors.push(e.message));
  await setup(page);
  await page.route('**/api/rehearsal/emphasis/status', (r) => r.fulfill({ json: service }));
  await page.route('**/api/rehearsal/emphasis', (r) => {
    pending = r;
  });
  const text = Array.from(
    { length: 40 },
    (_, i) =>
      'Topic ' +
      (i + 1) +
      '. Clean water helps every family with reliable service and a practical budget. Our next step is a small pilot with public results.',
  ).join('\n\n');
  try {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(base);
    assert.equal(await page.locator('#goalSmile').isChecked(), true);
    await page.locator('#goalSmile').uncheck();
    assert.equal(await page.locator('#goalSmile').isChecked(), false);
    await importText(page, text);
    await page.waitForFunction(() => window.__emphasisFlow.emphasis.status === 'loading');
    await page.locator('#emphasisSource').focus();
    await page.locator('#emphasisSource').evaluate((el) => {
      el.scrollTop = 140;
    });
    for (let i = 0; i < 200 && !pending; i++) await page.waitForTimeout(10);
    assert.ok(pending);
    const result = resultFor(
      text,
      pending.request().postDataJSON().scriptVersion,
      ['Clean water helps every family with reliable service', 'a small pilot'],
      true,
    );
    // The prompt asks for short advice, but valid responses can be longer.
    result.suggestions.at(-1).reason = '说明试点的目的与后续行动。'.repeat(15);
    result.suggestions.at(-1).delivery = '先说清关键行动，再自然停顿。'.repeat(12);
    await pending.fulfill({ json: result });
    await page.waitForFunction(() => window.__emphasisFlow.emphasis.status === 'complete');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'emphasisSource');
    assert.equal(await page.locator('#emphasisSource').evaluate((el) => el.scrollTop), 140);
    assert.equal(await page.locator('#emphasisSource').textContent(), text);
    assert.equal(await page.locator('.emphasis-mark').count(), 80);
    assert.equal(await page.locator('.emphasis-sentence-button').count(), 40);
    assert.equal(await page.locator('#emphasisCard').isHidden(), true);
    assert.equal(
      await page
        .locator(
          '#referenceScript,#emphasisSuggestions,#emphasisEvidence,#captionSetting,#speechServiceStatus',
        )
        .count(),
      0,
    );
    assert.equal(await page.locator('#voiceDetails, #cooldown, #cooldownLabel').count(), 0);
    assert.ok(
      !(await page.locator('.script-panel').textContent()).includes(
        '导入后仅将讲稿文字发送给DeepSeek',
      ),
    );
    const widths = [1440, 1280, 1024, 960, 768, 390, 320];
    for (const width of widths) {
      await page.setViewportSize({ width, height: width < 600 ? 844 : 1000 });
      await page.locator('#emphasisSource').evaluate((el) => {
        el.scrollTop = 0;
      });
      const mark = page.locator('.emphasis-mark').first();
      await mark.click();
      if (width <= 390)
        assert.ok(
          await mark.evaluate(
            (el) =>
              el.getBoundingClientRect().height > parseFloat(getComputedStyle(el).lineHeight) * 1.5,
          ),
          'multiline highlight',
        );
      assert.equal(await page.locator('#emphasisCard').isVisible(), true);
      assert.equal(await page.locator('.emphasis-card-group').count(), 3);
      const layout = await page.evaluate(() => {
        const box = (id) => document.getElementById(id).getBoundingClientRect();
        const source = box('emphasisSource'),
          card = box('emphasisCard');
        const video = document.querySelector('.stage').getBoundingClientRect();
        const workspace = document.querySelector('.practice-workspace').getBoundingClientRect();
        const controls = document.querySelector('.transport').getBoundingClientRect();
        const detection = document.querySelector('.detection-panel').getBoundingClientRect();
        return {
          overflow: document.documentElement.scrollWidth > innerWidth + 1,
          contained: card.left >= source.left - 1 && card.right <= source.right + 1,
          overlap:
            card.left < video.right &&
            card.right > video.left &&
            card.top < video.bottom &&
            card.bottom > video.top,
          share: video.width / workspace.width,
          scrollable: document.getElementById('emphasisSource').scrollHeight > source.height,
          controlGap: detection.top - controls.bottom,
          whiteSource:
            getComputedStyle(document.getElementById('emphasisSource')).backgroundColor ===
            'rgb(255, 255, 255)',
        };
      });
      assert.equal(layout.overflow, false, JSON.stringify({ width, layout }));
      assert.equal(layout.contained, true);
      assert.equal(layout.overlap, false);
      assert.equal(layout.scrollable, true);
      assert.equal(layout.whiteSource, true);
      assert.equal(
        await page.locator('#toneEvidence').isVisible(),
        false,
        'voice explanation stays collapsed during the rehearsal',
      );
      if (width >= 1280) {
        assert.ok(layout.share >= 0.5, JSON.stringify(layout));
        assert.ok(layout.controlGap >= 0 && layout.controlGap <= 16, JSON.stringify(layout));
      }
      await page.locator('#closeEmphasis').click();
      assert.equal(await page.locator('.emphasis-mark').count(), 80);
      if ([1440, 1024, 390, 320].includes(width))
        await page.screenshot({
          path: path.join(output, 'script-only-' + width + '.png'),
          fullPage: true,
        });
    }
    const voiceDetails = page.locator('#audioCoach details');
    await voiceDetails.locator('summary').click();
    assert.equal(await page.locator('#toneEvidence').isVisible(), true);
    await voiceDetails.locator('summary').click();
    await page.setViewportSize({ width: 1280, height: 600 });
    await page.locator('.emphasis-mark').first().click();
    await page.screenshot({ path: path.join(output, 'script-only-card.png'), fullPage: true });
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#emphasisCard').isHidden(), true);
    await page.locator('.emphasis-sentence-button').first().focus();
    await page.keyboard.press('Enter');
    assert.equal(await page.locator('.emphasis-card-group').count(), 2);
    assert.equal(await page.locator('.emphasis-card-group[data-kind="stress"]').count(), 0);
    assert.match(await page.locator('#emphasisQuote').textContent(), /Clean water/);
    await page.keyboard.press('Escape');
    assert.equal(
      await page
        .locator('.emphasis-sentence-button')
        .first()
        .evaluate((el) => el === document.activeElement),
      true,
    );
    await page.locator('.emphasis-mark').nth(1).click();
    assert.equal(await page.locator('#emphasisQuote').textContent(), 'a small pilot');
    await page.locator('#emphasisSource').hover();
    await page.mouse.wheel(0, 600);
    await page.waitForTimeout(150);
    assert.equal(await page.locator('#emphasisCard').isHidden(), true);
    await page.locator('#emphasisSource').evaluate((el) => {
      el.scrollTop = 0;
    });
    await page.locator('#emphasisSource').focus();
    await page.keyboard.press('PageDown');
    await page.waitForTimeout(200);
    assert.ok(await page.locator('#emphasisSource').evaluate((el) => el.scrollTop > 0));
    const top = await page.locator('#emphasisSource').evaluate((el) => el.scrollTop);
    await page.waitForTimeout(550);
    assert.equal(await page.locator('#emphasisSource').evaluate((el) => el.scrollTop), top);
    await page.setViewportSize({ width: 320, height: 600 });
    await page.locator('.emphasis-mark').last().focus();
    await page.keyboard.press('Enter');
    assert.equal(await page.locator('#emphasisCard').isVisible(), true);
    assert.equal(
      await page.locator('#emphasisCard').evaluate((el) => el.classList.contains('inline')),
      true,
    );
    await page.locator('#emphasisSource').evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await page.waitForTimeout(100);
    assert.equal(
      await page.locator('#emphasisCard').isVisible(),
      true,
      'tall card stays readable after its trigger scrolls out',
    );
    assert.ok(
      await page
        .locator('.emphasis-delivery')
        .last()
        .evaluate(
          (el) =>
            el.getBoundingClientRect().bottom <=
            document.getElementById('emphasisSource').getBoundingClientRect().bottom,
        ),
    );
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#emphasisSource').textContent(), text);
    assert.deepEqual(errors, []);
    return [
      '40-paragraph script / 80 highlights retain exact text; results preserve focus and scroll',
      'Adjacent cards, switching/close/Esc, wheel/PageDown/Enter, final highlight and tall-card single-scroll reading work',
      'Actual page at 1440/1280/1024/960/768/390/320 and short viewport keeps video dominant, cards bounded and retained diagnostics/history',
    ];
  } finally {
    await page.close();
  }
}

export async function runRehearsalImportRace(context, base) {
  const page = await context.newPage(),
    pending = [],
    errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await setup(page);
  await page.route('**/api/rehearsal/emphasis/status', (r) =>
    r.fulfill({ json: { ...service, configured: false } }),
  );
  await page.route('**/api/rehearsal/script/import?format=txt', (r) => {
    pending.push(r);
  });
  const select = async (name) => {
    await page
      .locator('#scriptFile')
      .setInputFiles({ name: name + '.txt', mimeType: 'text/plain', buffer: Buffer.from(name) });
    for (let i = 0; i < 100 && !pending.length; i++) await page.waitForTimeout(10);
    assert.ok(pending.length);
    return pending.shift();
  };
  const answer = async (route, text) =>
    route.fulfill({ json: { text, format: 'txt', warnings: [] } }).catch(() => {});
  try {
    await page.goto(base);
    await page.locator('#useCamera').uncheck();
    const old = await select('old'),
      current = await select('current');
    await answer(current, 'Current original text.');
    await page.waitForFunction(
      () => window.__emphasisFlow.scriptInput.text === 'Current original text.',
    );
    await answer(old, 'Old delayed text.');
    await page.waitForTimeout(50);
    assert.equal(await page.locator('#scriptName').textContent(), 'current.txt');
    const cancelled = await select('cancel-on-start');
    await page.locator('#start').click();
    await page.waitForFunction(() => window.__emphasisFlow.session.phase === 'active');
    await answer(cancelled, 'Must not enter the active round.');
    assert.equal(
      await page.evaluate(() => window.__emphasisFlow.report().script.text),
      'Current original text.',
    );
    await page.locator('#stop').click();
    await page.waitForFunction(() => window.__emphasisFlow.session.phase === 'finished');
    const removed = await select('cancel-on-remove');
    await page.locator('#removeScript').click();
    await answer(removed, 'Must not restore a removed script.');
    await page.waitForTimeout(50);
    assert.equal(await page.locator('#scriptName').textContent(), '未导入讲稿');
    assert.equal(await page.evaluate(() => window.__emphasisFlow.scriptInput.text), '');
    assert.deepEqual(errors, []);
    return ['Delayed import cannot overwrite a newer file, a started round, or removal'];
  } finally {
    for (const route of pending) await route.abort().catch(() => {});
    await page.close();
  }
}
