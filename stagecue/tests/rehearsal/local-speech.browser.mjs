import assert from 'node:assert/strict';

async function exportedReport(page) {
  const pending = page.waitForEvent('download');
  await page.locator('#export').click();
  const stream = await (await pending).createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

// The page, microphone lifecycle, resampler and HTTP adapter are real. Only the
// recognizer responses and explicit PCM input are controlled for repeatability.
export async function runRehearsalLocalSpeech(context, base) {
  const page = await context.newPage();
  await page.clock.resume();
  const errors = [];
  const sessions = new Map();
  const starts = [];
  const cancellations = [];
  let mode = 'revisions';
  let heldAudio = null;
  const longText =
    'A complete English sentence continues without a long pause. '.repeat(18) + 'latest words';
  const caseRaw = "I USE NASA WITH ALICE IN LONDON AND DEEPMIND'S OPENAI TOOL";
  const casePrediction = "i use NASA with Alice in London and Deepmind's Openai tool";
  const caseDisplay = "I use NASA with Alice in London and DeepMind's OpenAI tool";
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => {
    window.__localSpeechOnlineStarts = 0;
    window.SpeechRecognition = class {
      start() {
        window.__localSpeechOnlineStarts++;
      }
      stop() {}
      abort() {}
    };
  });
  const event = (data, revision, state, text, stableText = '', timed = true) => {
    const session = sessions.get(data.sessionId);
    const audioEnd = session.audioOrigin + session.samples / 16000;
    const words = text
      .split(' ')
      .filter(Boolean)
      .map((text, index) => ({
        text,
        // Display-only long/casing fixtures have no measured word times. A short
        // response never claims word positions beyond its actual received audio.
        start:
          timed && session.audioOrigin + index * 0.1 < audioEnd
            ? session.audioOrigin + index * 0.1
            : null,
        end: null,
        timingSource: 'zipformer-token-start',
      }));
    if (state === 'final') stableText = text;
    return {
      sessionId: data.sessionId,
      resultId: `${data.sessionId}:1`,
      revision,
      state,
      start: session.audioOrigin,
      end: audioEnd,
      audioEnd,
      text,
      stableText,
      stableWordCount: stableText.trim() ? stableText.trim().split(/\s+/).length : 0,
      timingSource: 'zipformer-token-start',
      words,
      inferenceMs: 5,
    };
  };
  await page.route('**/api/rehearsal/speech/**', async (route) => {
    const action = new URL(route.request().url()).pathname.split('/').at(-1);
    const send = (data) => route.fulfill({ json: data });
    if (action === 'status')
      return send({
        state:
          mode === 'service-error' ? 'error' : mode === 'service-loading' ? 'loading' : 'ready',
        message: mode === 'service-error' ? '测试英文模型不可用' : '测试英文模型已就绪',
        engine: 'zipformer-test',
        token: 'local-speech-test-token',
      });
    const data = route.request().postDataJSON();
    assert.equal(route.request().headers()['x-stagecue-speech-token'], 'local-speech-test-token');
    if (action === 'start') {
      starts.push(data);
      sessions.set(data.sessionId, { audioOrigin: data.audioOrigin, samples: 0, requests: 0 });
      return send({ sessionId: data.sessionId, events: [] });
    }
    if (action === 'cancel') {
      cancellations.push(data.sessionId);
      return send({ sessionId: data.sessionId, events: [] });
    }
    const session = sessions.get(data.sessionId);
    if (action === 'audio') {
      assert.equal(data.startSample, session.samples, 'HTTP audio positions stay contiguous');
      const samples = Buffer.from(data.audio, 'base64').length / 4;
      assert.ok(samples > 0 && samples <= 16000);
      session.samples += samples;
      const index = session.requests++;
      if (mode === 'hold-audio') {
        const late = event(data, 1, 'final', 'obsolete audio from previous round');
        heldAudio = () => send({ sessionId: data.sessionId, events: [late] });
        return;
      }
      const events =
        mode === 'long'
          ? [
              {
                ...event(
                  data,
                  index + 1,
                  index ? 'final' : 'stable',
                  longText + (index ? ' and the newest ending' : ''),
                  longText,
                  false,
                ),
              },
            ]
          : mode === 'casing'
            ? [
                {
                  ...event(
                    data,
                    index + 1,
                    index ? 'final' : 'stable',
                    caseRaw,
                    'I USE NASA',
                    false,
                  ),
                  displayText: casePrediction,
                },
              ]
            : mode === 'display-error'
              ? [
                  {
                    ...event(data, 1, 'final', 'I CAN STILL SPEAK', '', false),
                    displayText: 'I CAN STILL SPEAK',
                    displayWarning: '大小写整理暂不可用，本轮保留识别原文。',
                  },
                ]
              : mode === 'fresh'
                ? [event(data, 1, 'final', 'a fresh round')]
                : index === 0
                  ? [event(data, 1, 'partial', 'hello wor')]
                  : index === 1
                    ? [event(data, 2, 'stable', 'hello world', 'hello')]
                    : index === 2
                      ? [
                          event(data, 1, 'partial', 'old version'),
                          event(data, 2, 'stable', 'duplicate version', 'duplicate'),
                        ]
                      : [event(data, 3, 'final', 'hello world today', 'hello world today')];
      return send({ sessionId: data.sessionId, events });
    }
    // A final is immutable, even if an obsolete backend reply claims a newer revision.
    return send({
      sessionId: data.sessionId,
      events:
        mode === 'revisions' ? [event(data, 4, 'final', 'duplicate final must not appear')] : [],
    });
  });
  const feed = () => page.evaluate(() => window.__feedLocalSpeech());
  const active = () =>
    page.waitForFunction(
      () => document.querySelector('#sessionState').textContent === '练习进行中',
      null,
      { timeout: 10000 },
    );
  const finished = () =>
    page.waitForFunction(
      () => document.querySelector('#sessionState').textContent === '这一轮已完成',
    );
  try {
    await page.goto(base, { waitUntil: 'networkidle' });
    assert.equal(
      await page.locator('#captionProvider, #language, #onlineSpeechConsent').count(),
      0,
    );
    assert.equal(await page.locator('#captionSetting, #speechServiceStatus').count(), 0);
    assert.match(await page.locator('#asrBadge').textContent(), /增量字幕/);
    await page.evaluate(async () => {
      const { AudioInput } = await import('/rehearsal/sensors.mjs');
      const start = AudioInput.prototype.start;
      const consume = AudioInput.prototype.consume;
      AudioInput.prototype.start = async function (...args) {
        await start.apply(this, args);
        window.__localSpeechAudio = this;
      };
      AudioInput.prototype.consume = () => {};
      window.__feedLocalSpeech = () => {
        const input = window.__localSpeechAudio;
        const samples = new Float32Array(Math.round(input.context.sampleRate / 5)).fill(0.05);
        consume.call(input, samples);
      };
    });
    await page.locator('#useCamera').uncheck();
    await page.locator('#goalVoice').uncheck();
    await page.locator('#goalTime').uncheck();
    await page.locator('#start').click();
    await active();

    await feed();
    await page.waitForFunction(
      () => document.querySelector('#liveCaptionText').textContent === 'hello wor',
    );
    assert.equal(await page.locator('.transcript-line').count(), 1);
    assert.equal(await page.locator('.transcript-line.provisional').count(), 1);
    await feed();
    await page.waitForFunction(
      () => document.querySelector('#liveCaptionText').textContent === 'hello world',
    );
    assert.equal(await page.locator('#liveCaption .caption-stable').textContent(), 'hello');
    assert.equal(await page.locator('.transcript-line').count(), 1);
    const duplicateResponse = page.waitForResponse((response) =>
      response.url().endsWith('/speech/audio'),
    );
    await feed();
    await duplicateResponse;
    assert.equal(await page.locator('#liveCaptionText').textContent(), 'hello world');
    assert.equal(await page.locator('.transcript-line').count(), 1);
    await feed();
    await page.waitForFunction(
      () => document.querySelector('#liveCaptionText').textContent === 'hello world today',
    );
    assert.equal(await page.locator('.transcript-line.provisional').count(), 0);
    assert.equal(await page.locator('.transcript-line').count(), 1);
    await page.locator('#stop').click();
    await finished();
    const report = await exportedReport(page);
    assert.equal(report.language, 'english');
    assert.equal(report.segments.length, 1);
    assert.equal(report.captions.length, 1);
    assert.equal(report.captions[0].revision, 3);
    assert.equal(report.captions[0].state, 'final');
    assert.equal(report.captions[0].stableWordCount, 3);
    assert.equal(report.captions[0].text, 'hello world today');
    assert.equal(report.captions[0].timingSource, 'zipformer-token-start');
    assert.ok(report.captions[0].words.every((word) => word.end === null));
    assert.equal(report.captions[0].start, starts[0].audioOrigin);
    assert.equal(report.captions[0].end, starts[0].audioOrigin + 0.8);

    mode = 'casing';
    await page
      .locator('#scriptFile')
      .setInputFiles({
        name: 'script.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from("I will discuss DeepMind's work and OpenAI."),
      });
    await page.waitForFunction(
      () => document.getElementById('scriptName').textContent === 'script.txt',
    );
    await page.locator('#start').click();
    await active();
    await feed();
    await page.waitForFunction(
      (expected) => document.querySelector('#liveCaptionText').textContent === expected,
      caseDisplay,
    );
    assert.equal(
      await page.locator('#liveCaptionText .caption-stable').textContent(),
      'I use NASA',
    );
    assert.equal(await page.locator('.transcript-line p').textContent(), caseDisplay);
    await feed();
    await page.waitForFunction(
      () => document.querySelectorAll('.transcript-line.provisional').length === 0,
    );
    await page.locator('#stop').click();
    await finished();
    const cased = await exportedReport(page);
    assert.equal(cased.captions[0].text, caseRaw);
    assert.equal(cased.captions[0].displayText, caseDisplay);
    assert.equal(cased.segments[0].text, caseRaw);
    assert.equal(cased.segments[0].displayText, caseDisplay);
    assert.equal(cased.captions[0].displayText.length, caseRaw.length);

    mode = 'long';
    await page.locator('#start').click();
    await active();
    await feed();
    await page.waitForFunction(() => {
      const caption = document.querySelector('#liveCaptionText');
      return (
        caption.textContent.endsWith('latest words') &&
        caption.scrollHeight > caption.clientHeight &&
        caption.scrollTop + caption.clientHeight >= caption.scrollHeight - 2
      );
    });
    assert.equal(await page.locator('.transcript-line.provisional p').textContent(), longText);
    for (const viewport of [
      { width: 390, height: 844 },
      { width: 1440, height: 1000 },
    ]) {
      await page.setViewportSize(viewport);
      await page.waitForFunction(() => {
        const caption = document.querySelector('#liveCaptionText');
        return caption.scrollTop + caption.clientHeight >= caption.scrollHeight - 2;
      });
      const size = await page.locator('#liveCaptionText').evaluate((element) => ({
        height: element.clientHeight,
        line: parseFloat(getComputedStyle(element).lineHeight),
        width: element.clientWidth,
        scrollWidth: element.scrollWidth,
      }));
      assert.ok(size.height <= 2 * size.line + 1);
      assert.ok(size.scrollWidth <= size.width + 1);
    }
    await feed();
    await page.waitForFunction(() =>
      document.querySelector('#liveCaptionText').textContent.endsWith('and the newest ending'),
    );
    assert.equal(await page.locator('.transcript-line').count(), 1);
    assert.equal(
      await page.locator('.transcript-line p').textContent(),
      longText + ' and the newest ending',
    );
    await page.locator('#stop').click();
    await finished();
    const longReport = await exportedReport(page);
    assert.equal(longReport.segments[0].text, longText + ' and the newest ending');

    mode = 'display-error';
    await page.locator('#start').click();
    await active();
    await feed();
    await page.waitForFunction(() =>
      document.querySelector('#notice').textContent.includes('大小写整理暂不可用'),
    );
    assert.equal(await page.locator('#liveCaptionText').textContent(), 'I CAN STILL SPEAK');
    assert.match(await page.locator('#asrBadge').textContent(), /字幕继续/);
    assert.doesNotMatch(await page.locator('#rateDetail').textContent(), /字幕不可用/);
    await page.locator('#stop').click();
    await finished();
    const displayFailure = await exportedReport(page);
    assert.equal(displayFailure.captions[0].text, 'I CAN STILL SPEAK');
    assert.match(displayFailure.captions[0].displayWarning, /大小写整理暂不可用/);

    // Disconnect while a request is in flight: capture ends and the old response
    // cannot populate a later practice round.
    mode = 'hold-audio';
    await page.locator('#start').click();
    await active();
    const heldRequest = page.waitForRequest((request) => request.url().endsWith('/speech/audio'));
    await feed();
    await heldRequest;
    await page.evaluate(() => {
      window.__localSpeechAudio.stream.getTracks()[0].dispatchEvent(new Event('ended'));
    });
    await finished();
    assert.ok(cancellations.includes(starts.at(-1).sessionId));
    mode = 'fresh';
    await page.locator('#start').click();
    await active();
    await feed();
    await page.waitForFunction(
      () => document.querySelector('#liveCaptionText').textContent === 'a fresh round',
    );
    assert.ok(heldAudio);
    await heldAudio();
    await page.waitForTimeout(100);
    assert.equal(await page.locator('#liveCaptionText').textContent(), 'a fresh round');
    assert.equal(await page.locator('.transcript-line').count(), 1);
    await page.locator('#stop').click();
    await finished();
    const fresh = await exportedReport(page);
    assert.equal(fresh.captions.length, 1);
    assert.equal(fresh.captions[0].sessionId, starts.at(-1).sessionId);
    assert.equal(fresh.captions[0].text, 'a fresh round');

    mode = 'service-loading';
    await page.locator('#start').click();
    await page.waitForFunction(() =>
      document.querySelector('#asrBadge').textContent.includes('正在准备'),
    );
    assert.equal(await page.locator('#captionProvider, #language').count(), 0);
    mode = 'fresh';
    await active();
    await page.waitForFunction(() =>
      document.querySelector('#asrBadge').textContent.includes('已就绪'),
    );
    assert.match(await page.locator('#asrBadge').textContent(), /已就绪/);
    await page.locator('#stop').click();
    await finished();

    mode = 'service-error';
    await page.locator('#start').click();
    await page.waitForFunction(() =>
      document.querySelector('#notice').textContent.includes('测试英文模型不可用'),
    );
    await page.waitForFunction(() =>
      document.querySelector('#rateDetail').textContent.includes('暂停语速判断'),
    );
    assert.equal(await page.locator('#rate').textContent(), '—');
    assert.equal(await page.locator('#captionProvider, #onlineSpeechConsent').count(), 0);
    assert.equal(await page.evaluate(() => window.__localSpeechOnlineStarts), 0);
    assert.equal(await page.locator('#paceCue').isVisible(), false);
    assert.equal(await page.locator('#sessionState').textContent(), '练习进行中');
    assert.match(await page.locator('#audioStatus').textContent(), /收音/);
    await page.locator('#stop').click();
    await finished();
    assert.deepEqual(errors, []);
    assert.ok(
      await page.evaluate(() =>
        window.__smokeStreams
          .flatMap((stream) => stream.getTracks())
          .every((track) => track.readyState === 'ended'),
      ),
    );
    return [
      'English-only default local streaming with replaceable partial/stable/final captions',
      'duplicate revisions ignored; exported captions preserve word timing provenance',
      'display casing preserves I, acronyms, proper names and raw export offsets',
      'display-only failure shows a warning while recognized captions continue',
      'continuous captions show the latest two lines after resize while the transcript and export keep full text',
      'disconnected request cancelled and late results excluded from the next round',
      'local service failure pauses pace judgments without enabling online recognition',
    ];
  } catch (error) {
    const state = JSON.stringify(
      await page.evaluate(() =>
        Object.fromEntries(
          ['sessionState', 'notice', 'audioStatus', 'asrBadge'].map((id) => [
            id,
            document.getElementById(id)?.textContent,
          ]),
        ),
      ),
    );
    throw new Error(error.message + '\nPage state: ' + state, { cause: error });
  } finally {
    await page.close();
  }
}
