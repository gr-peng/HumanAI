// Real local Whisper/Pose and FFmpeg flow; capture uses synthetic browser devices only.
// Run the same script with STAGECUE_SMOKE_ROOT pointing at a baseline checkout.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const source = path.resolve(process.env.STAGECUE_SMOKE_ROOT || 'stagecue');
const output = path.resolve(process.env.STAGECUE_SMOKE_OUTPUT || 'stagecue/tests/output/recording');
const ffmpeg = process.env.STAGECUE_FFMPEG || 'ffmpeg';
const ffprobe = process.env.STAGECUE_FFPROBE || 'ffprobe';
fs.mkdirSync(output, { recursive: true });
// This disables only the optional Python recognizer. Browser Whisper remains real.
process.env.STAGECUE_SKIP_ASR = '1';
const fixture = process.env.STAGECUE_SMOKE_FIXTURE || path.join(output, 'public-input.mp4');
if (!process.env.STAGECUE_SMOKE_FIXTURE) {
  execFileSync(ffmpeg, [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-i',
    path.join(source, 'fixtures/mit-ana-bell.mp4'),
    '-t',
    '12',
    '-c:v',
    'libx264',
    '-threads',
    '2',
    '-preset',
    'veryfast',
    '-c:a',
    'aac',
    '-movflags',
    '+faststart',
    fixture,
  ]);
}
const report = {
  source,
  fixture,
  started: new Date().toISOString(),
  stages: [],
  errors: [],
  failedRequests: [],
  workers: [],
  modelRequests: [],
  limitations: [
    'Synthetic capture does not validate real hardware.',
    'Optional Python enhanced ASR and paid cloud generation are not exercised.',
    'Successful inference is not an accuracy or quality evaluation.',
  ],
};
const mark = (stage, details = {}) => {
  report.stages.push({ stage, at: new Date().toISOString(), ...details });
  console.log(`[recording-smoke] ${stage}`);
};
const { createServer } = await import(pathToFileURL(path.join(source, 'server.mjs')));
const server = createServer();
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
let browser, page, config;
const jobIds = new Set();
try {
  config = await (await fetch(base + '/api/repair/config')).json();
  browser = await chromium.launch({
    headless: true,
    ...(process.env.STAGECUE_BROWSER ? { executablePath: process.env.STAGECUE_BROWSER } : {}),
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  });
  const context = await browser.newContext({
    permissions: ['camera', 'microphone'],
    viewport: { width: 1440, height: 1000 },
  });
  await context.addInitScript(() => {
    localStorage.setItem('stagecue.language', 'zh');
    window.__smokeStreams = [];
    if (!navigator.mediaDevices) return;
    const getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (...args) => {
      const stream = await getUserMedia(...args);
      window.__smokeStreams.push(stream);
      return stream;
    };
  });
  page = await context.newPage();
  page.on('pageerror', (error) => report.errors.push(error.message));
  page.on('worker', (worker) => report.workers.push(worker.url().replace(base, '')));
  page.on('response', (response) => {
    const url = response.url().replace(base, '');
    if (response.status() >= 400 && !url.endsWith('/favicon.ico'))
      report.failedRequests.push({ url, status: response.status() });
    if (/\.(onnx|task|wasm)(?:\?|$)/.test(url))
      report.modelRequests.push({ url, status: response.status() });
  });
  page.on('request', (request) => {
    if (/\/api\/repair\/jobs\/[\w-]+\/render$/.test(request.url())) {
      const body = request.postDataJSON();
      report.renderInput = {
        schema: body.schema,
        options: body.options,
        segments: body.segments,
        poses: body.poses.length,
        cuts: body.cuts,
      };
    }
  });
  await page.goto(base + '/repair.html', { waitUntil: 'networkidle' });
  await page.locator('#autoAnalyze').uncheck();
  await page.locator('#repairLanguage').selectOption('english');
  mark('page ready');

  const waitForTask = async (selector, property, label, timeout = 180000) => {
    await page.waitForFunction(
      ({ selector, property }) => {
        const notice = document.querySelector('#repairNotice');
        return (
          (notice && !notice.hidden && notice.textContent.trim()) ||
          !document.querySelector(selector)[property]
        );
      },
      { selector, property },
      { timeout },
    );
    const notice = await page.locator('#repairNotice').textContent();
    assert.equal(notice.trim(), '', `${label}: ${notice}`);
  };
  const rememberJob = async () => {
    const saved = await page.evaluate(() =>
      JSON.parse(sessionStorage.getItem('stagecue.repairJob')),
    );
    assert.ok(saved?.id);
    jobIds.add(saved.id);
    return saved.id;
  };
  const assertDeleted = async (id) => {
    assert.equal((await fetch(base + `/api/repair/jobs/${id}`)).status, 404);
    assert.equal((await fetch(base + `/api/repair/files/${id}/original.mp4`)).status, 404);
    jobIds.delete(id);
  };

  await page.locator('#sourceFile').setInputFiles(fixture);
  await waitForTask('#analyze', 'disabled', 'prepare');
  const importedId = await rememberJob();
  const prepared = await (await fetch(base + `/api/repair/jobs/${importedId}`)).json();
  assert.ok(prepared.analysis.duration >= 1);
  assert.ok(
    !prepared.analysis.speechRecognition?.words?.length,
    'Browser ASR must run in this smoke',
  );
  mark('local import and prepare complete', { duration: prepared.analysis.duration });
  await page.locator('#analyze').click();
  await waitForTask('#renderRepair', 'disabled', 'analysis', 240000);
  report.transcripts = await page
    .locator('#segments textarea')
    .evaluateAll((inputs) => inputs.map((input) => input.value));
  report.poseSummary = await page.locator('#poseSummary').textContent();
  assert.ok(
    report.transcripts.some((text) => text.trim()),
    'Actual Whisper transcript is empty',
  );
  assert.ok(report.workers.some((url) => url.includes('speech-worker.mjs')));
  assert.ok(
    report.modelRequests.some(
      ({ url, status }) => /encoder_model.*\.onnx/.test(url) && status === 200,
    ),
  );
  assert.ok(
    report.modelRequests.some(
      ({ url, status }) => url.includes('pose_landmarker_lite.task') && status === 200,
    ),
  );
  mark('real browser Whisper and Pose analysis complete', {
    transcriptSegments: report.transcripts.length,
    poseSummary: report.poseSummary,
  });

  // Explicit UI confirmation exercises a deterministic edit without changing defaults.
  await page.getByText('手动补充漏检片段', { exact: true }).click();
  await page.locator('#cutStart').fill('1');
  await page.locator('#cutEnd').fill('1.2');
  await page.locator('#addCut').click();
  assert.equal(await page.locator('#cutList li').count(), 1);
  await page.locator('#renderRepair').click();
  await waitForTask('#repairOutput', 'hidden', 'render');
  const complete = await (await fetch(base + `/api/repair/jobs/${importedId}`)).json();
  assert.equal(complete.state, 'complete');
  assert.ok(report.renderInput.poses > 0, 'No Pose landmarks were passed to the processor');
  const links = {};
  for (const [id, filename] of [
    ['downloadVideo', 'result.mp4'],
    ['downloadAudio', 'result.wav'],
    ['downloadReport', 'repair-report.json'],
  ]) {
    const url = await page.locator(`#${id}`).getAttribute('href');
    const response = await fetch(base + url);
    assert.equal(response.status, 200, id);
    const buffer = Buffer.from(await response.arrayBuffer());
    assert.ok(buffer.length > 0);
    fs.writeFileSync(path.join(output, filename), buffer);
    links[id] = { url, bytes: buffer.length };
  }
  const repairReport = JSON.parse(fs.readFileSync(path.join(output, 'repair-report.json'), 'utf8'));
  assert.equal(repairReport.generatedWords, false);
  assert.ok(repairReport.timeMap.length > 0);
  assert.ok(repairReport.cuts.some((cut) => cut.start === 1 && cut.end === 1.2));
  assert.ok(Math.abs(repairReport.removedSourceSeconds - 0.2) < 0.001);
  assert.ok(repairReport.durationDifferenceMs <= 80);
  report.output = {
    links,
    duration: repairReport.outputDuration,
    avDifferenceMs: repairReport.durationDifferenceMs,
  };
  const probe = JSON.parse(
    execFileSync(
      ffprobe,
      [
        '-v',
        'error',
        '-show_streams',
        '-show_format',
        '-of',
        'json',
        path.join(output, 'result.mp4'),
      ],
      { encoding: 'utf8' },
    ),
  );
  assert.ok(probe.streams.some((stream) => stream.codec_type === 'video'));
  assert.ok(probe.streams.some((stream) => stream.codec_type === 'audio'));
  fs.writeFileSync(path.join(output, 'ffprobe.json'), JSON.stringify(probe, null, 2));
  await page.waitForFunction(() => document.querySelector('#result').readyState >= 2);
  await page.locator('#result').evaluate(async (video) => {
    video.muted = true;
    await video.play();
  });
  await page.waitForFunction(() => document.querySelector('#result').currentTime > 0.2);
  await page.locator('#result').evaluate((video) => {
    video.pause();
    video.currentTime = 1.5;
  });
  await page.locator('#locateOriginal').click();
  const sourceTime = await page.locator('#original').evaluate((video) => video.currentTime);
  const mapped = repairReport.timeMap.find(
    (item) => 1.5 >= item.outputStart && 1.5 < item.outputEnd,
  );
  const expected =
    mapped.start +
    ((1.5 - mapped.outputStart) * (mapped.end - mapped.start)) /
      (mapped.outputEnd - mapped.outputStart);
  assert.ok(Math.abs(sourceTime - expected) < 0.05);
  await page.screenshot({ path: path.join(output, 'recording-output.png'), fullPage: true });
  mark('confirmed local render, playback, comparison and exports complete', report.output);
  await page.locator('#clearClip').click();
  await page.waitForFunction(() => document.querySelector('#clearClip').disabled);
  await assertDeleted(importedId);
  mark('imported job and output cleared');

  await page.locator('#record').click();
  await waitForTask('#endRecording', 'hidden', 'record start');
  await page.waitForFunction(
    () => document.querySelector('#recordingClock').textContent === '00:03',
  );
  await page.locator('#endRecording').click();
  await waitForTask('#analyze', 'disabled', 'recorded media prepare');
  const recordedId = await rememberJob();
  const tracks = await page.evaluate(() =>
    window.__smokeStreams.flatMap((stream) =>
      stream.getTracks().map((track) => ({ kind: track.kind, state: track.readyState })),
    ),
  );
  assert.ok(tracks.some((track) => track.kind === 'video'));
  assert.ok(tracks.some((track) => track.kind === 'audio'));
  assert.ok(tracks.every((track) => track.state === 'ended'));
  assert.equal(await page.locator('#original').evaluate((video) => video.srcObject), null);
  mark('fake camera/audio recording, stop, prepare and device release complete', { tracks });
  await page.locator('#clearClip').click();
  await page.waitForFunction(() => document.querySelector('#clearClip').disabled);
  await assertDeleted(recordedId);
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.failedRequests, []);
  report.passed = true;
  mark('recorded job cleared; all checks passed');
} catch (error) {
  report.passed = false;
  report.failure = error.stack;
  if (page && !page.isClosed()) {
    report.lastNotice = await page
      .locator('#repairNotice')
      .textContent()
      .catch(() => '');
    report.lastProgress = await page
      .locator('#progressText')
      .textContent()
      .catch(() => '');
    await page
      .screenshot({ path: path.join(output, 'failure.png'), fullPage: true })
      .catch(() => {});
  }
  console.error(error.stack);
  process.exitCode = 1;
} finally {
  if (page && !page.isClosed()) {
    const saved = await page
      .evaluate(() => sessionStorage.getItem('stagecue.repairJob'))
      .catch(() => null);
    if (saved) jobIds.add(JSON.parse(saved).id);
  }
  for (const id of jobIds) {
    const headers = { origin: base, 'x-stagecue-token': config.token };
    await fetch(base + `/api/repair/jobs/${id}/cancel`, { method: 'POST', headers }).catch(
      () => {},
    );
    await fetch(base + `/api/repair/jobs/${id}/delete`, { method: 'POST', headers }).catch(
      () => {},
    );
  }
  report.finished = new Date().toISOString();
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
