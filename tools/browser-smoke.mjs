// Uses fake capture devices only. No personal camera/microphone or paid APIs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { runRehearsalFlow } from '../stagecue/tests/rehearsal/flow.browser.mjs';
import { runRehearsalDiagnostics } from '../stagecue/tests/rehearsal/diagnostics.browser.mjs';
import { runRehearsalCues } from '../stagecue/tests/rehearsal/cues.browser.mjs';
import {
  runRehearsalAcoustics,
  runRehearsalVoiceLayout,
} from '../stagecue/tests/rehearsal/acoustics.browser.mjs';
import { runRehearsalCameraLifecycle } from '../stagecue/tests/rehearsal/camera-lifecycle.browser.mjs';
import { runRehearsalLocalSpeech } from '../stagecue/tests/rehearsal/local-speech.browser.mjs';
import { runRehearsalAudioClock } from '../stagecue/tests/rehearsal/audio-clock.browser.mjs';
import { runRehearsalCaptionLayout } from '../stagecue/tests/rehearsal/caption-layout.browser.mjs';
import { runRehearsalScript } from '../stagecue/tests/rehearsal/script.browser.mjs';
import {
  runRehearsalEmphasis,
  runRehearsalEmphasisFlow,
  runRehearsalImportRace,
} from '../stagecue/tests/rehearsal/emphasis.browser.mjs';
import { runRehearsalLiveMarks } from '../stagecue/tests/rehearsal/live-marks.browser.mjs';
import {
  runRehearsalPace,
  runRehearsalBatchedPace,
} from '../stagecue/tests/rehearsal/pace.browser.mjs';

const rehearsalOnly = process.argv.includes('--rehearsal-only');
const source = path.resolve(process.env.STAGECUE_SMOKE_ROOT || 'stagecue');
const output = path.resolve(process.env.STAGECUE_SMOKE_OUTPUT || 'stagecue/tests/output/browser');
fs.mkdirSync(output, { recursive: true });
const { createServer } = await import(pathToFileURL(path.join(source, 'server.mjs')));
const server = createServer();
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium
  .launch({
    headless: true,
    ...(process.env.STAGECUE_BROWSER ? { executablePath: process.env.STAGECUE_BROWSER } : {}),
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  })
  .catch(async (error) => {
    await new Promise((resolve) => server.close(resolve));
    throw error;
  });
const context = await browser.newContext({ permissions: ['camera', 'microphone'] });
const report = { source, pages: [], errors: [], failedRequests: [], checks: [] };
context.on('page', (page) => {
  page.on('pageerror', (error) => report.errors.push(error.message));
  page.on('response', (response) => {
    if (response.status() >= 400 && !response.url().endsWith('/favicon.ico'))
      report.failedRequests.push({
        url: response.url().replace(base, ''),
        status: response.status(),
      });
  });
});
await context.addInitScript(() => {
  localStorage.setItem('stagecue.language', 'zh');
  window.__smokeStreams = [];
  if (!navigator.mediaDevices) return;
  const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async (...args) => {
    const stream = await original(...args);
    window.__smokeStreams.push(stream);
    return stream;
  };
});

try {
  for (const [name, route] of rehearsalOnly
    ? []
    : [
        ['rehearsal', '/'],
        ['recording', '/repair.html'],
      ]) {
    for (const [size, viewport] of [
      ['desktop', { width: 1440, height: 1000 }],
      ['mobile', { width: 390, height: 844 }],
    ]) {
      const page = await context.newPage();
      await page.setViewportSize(viewport);
      await page.goto(base + route, { waitUntil: 'networkidle' });
      const fingerprint = await page.evaluate(() =>
        [...document.body.querySelectorAll('*')]
          .filter((el) => !['SCRIPT', 'STYLE'].includes(el.tagName))
          .map((el) => {
            const style = getComputedStyle(el),
              r = el.getBoundingClientRect();
            const keys = [
              'display',
              'position',
              'color',
              'backgroundColor',
              'fontFamily',
              'fontSize',
              'fontWeight',
              'lineHeight',
              'padding',
              'margin',
              'border',
              'borderRadius',
              'gap',
              'gridTemplateColumns',
              'flexDirection',
              'alignItems',
              'justifyContent',
              'overflow',
              'transform',
            ];
            return {
              tag: el.tagName,
              id: el.id,
              className: typeof el.className === 'string' ? el.className : '',
              rect: [r.x, r.y, r.width, r.height].map((n) => Math.round(n * 100) / 100),
              style: Object.fromEntries(keys.map((key) => [key, style[key]])),
            };
          }),
      );
      fs.writeFileSync(
        path.join(output, `${name}-${size}.json`),
        JSON.stringify(fingerprint, null, 2),
      );
      await page.screenshot({ path: path.join(output, `${name}-${size}.png`), fullPage: true });
      report.pages.push({ name, size, title: await page.title(), elements: fingerprint.length });
      if (name === 'rehearsal' && size === 'desktop') {
        await page.locator('#help').click();
        assert.equal(await page.locator('dialog[open]').count(), 1);
        await page.keyboard.press('Escape');
        assert.equal(
          await page
            .locator(
              '#language, #captionProvider, #referenceScript, #loadDemoScript, #captionSetting, #speechServiceStatus',
            )
            .count(),
          0,
        );
        assert.equal(await page.locator('#scriptFile').count(), 1);
        assert.equal(await page.locator('#goalSmile').isChecked(), true);
        report.checks.push(
          'help, file-only script preparation, default expression and fixed English rehearsal',
        );
      }
      await page.close();
    }
  }
  if (!rehearsalOnly && process.env.STAGECUE_SMOKE_PAGES_ONLY !== '1') {
    const page = await context.newPage();
    await page.goto(base + '/diagnostics.html');
    await page.locator('#run').click();
    await page.waitForFunction(() => !document.querySelector('#run').disabled, null, {
      timeout: 180000,
    });
    report.diagnostics = await page.locator('#results').textContent();
    assert.match(report.diagnostics, /全部自检通过/);
    report.checks.push('real local Whisper, Pose and Face diagnostic models');
    await page.goto(base);
    await page.locator('#start').click();
    await page.waitForFunction(
      () =>
        document.querySelector('#stop').textContent.includes('结束练习') &&
        !document.querySelector('#stop').disabled,
      null,
      { timeout: 90000 },
    );
    await page.locator('#toggleCues').click();
    assert.match(await page.locator('#toggleCues').textContent(), /恢复提醒/);
    await page.locator('#toggleCues').click();
    await page.locator('#stop').click();
    await page.waitForFunction(() => !document.querySelector('#start').hidden, null, {
      timeout: 60000,
    });
    assert.equal(
      await page.evaluate(() =>
        window.__smokeStreams.flatMap((s) => s.getTracks()).every((t) => t.readyState === 'ended'),
      ),
      true,
    );
    report.checks.push('fake-device session start, reminder toggle, stop and track release');
    await page.close();
  }
  if (rehearsalOnly || process.env.STAGECUE_SMOKE_PAGES_ONLY !== '1')
    report.checks.push(...(await runRehearsalFlow(context, base, output)));
  if (rehearsalOnly || process.env.STAGECUE_SMOKE_PAGES_ONLY !== '1')
    report.checks.push(...(await runRehearsalDiagnostics(context, base, output)));
  if (rehearsalOnly || process.env.STAGECUE_SMOKE_PAGES_ONLY !== '1')
    report.checks.push(...(await runRehearsalCues(context, base, output)));
  if (rehearsalOnly || process.env.STAGECUE_SMOKE_PAGES_ONLY !== '1') {
    report.checks.push(...(await runRehearsalAcoustics(context, base, output)));
    report.checks.push(...(await runRehearsalVoiceLayout(context, base, output)));
  }
  if (rehearsalOnly || process.env.STAGECUE_SMOKE_PAGES_ONLY !== '1')
    report.checks.push(...(await runRehearsalCameraLifecycle(context, base)));
  if (rehearsalOnly || process.env.STAGECUE_SMOKE_PAGES_ONLY !== '1')
    report.checks.push(...(await runRehearsalLocalSpeech(context, base)));
  if (rehearsalOnly || process.env.STAGECUE_SMOKE_PAGES_ONLY !== '1')
    report.checks.push(...(await runRehearsalCaptionLayout(context, base, output)));
  if (rehearsalOnly || process.env.STAGECUE_SMOKE_PAGES_ONLY !== '1')
    report.checks.push(...(await runRehearsalAudioClock(context, base)));
  if (rehearsalOnly || process.env.STAGECUE_SMOKE_PAGES_ONLY !== '1')
    report.checks.push(...(await runRehearsalPace(context, base, output)));
  if (rehearsalOnly || process.env.STAGECUE_SMOKE_PAGES_ONLY !== '1')
    report.checks.push(...(await runRehearsalBatchedPace(context, base, output)));
  if (rehearsalOnly || process.env.STAGECUE_SMOKE_PAGES_ONLY !== '1') {
    const before = report.failedRequests.length;
    report.checks.push(...(await runRehearsalScript(context, base)));
    report.checks.push(...(await runRehearsalEmphasis(context, base, output)));
    report.checks.push(...(await runRehearsalEmphasisFlow(context, base)));
    report.checks.push(...(await runRehearsalImportRace(context, base)));
    const expected = report.failedRequests
      .slice(before)
      .filter(
        (request) =>
          request.url === '/api/rehearsal/script/import?format=docx' && request.status === 400,
      );
    assert.equal(
      expected.length,
      1,
      'script import regression exercises one malformed DOCX response',
    );
    report.failedRequests.splice(report.failedRequests.indexOf(expected[0]), 1);
    const incomplete = report.failedRequests
      .slice(before)
      .filter((request) => request.url === '/api/rehearsal/emphasis' && request.status === 502);
    assert.equal(
      incomplete.length,
      1,
      'emphasis regression exercises an explicitly truncated response',
    );
    report.failedRequests.splice(report.failedRequests.indexOf(incomplete[0]), 1);
  }
  if (rehearsalOnly || process.env.STAGECUE_SMOKE_PAGES_ONLY !== '1')
    report.checks.push(...(await runRehearsalLiveMarks(context, base)));
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.failedRequests, []);
  console.log(
    JSON.stringify({ pages: report.pages, checks: report.checks, errors: report.errors }, null, 2),
  );
} catch (error) {
  report.failure = error.stack;
  console.error(error.stack);
  process.exitCode = 1;
} finally {
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
