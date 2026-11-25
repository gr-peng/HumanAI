import assert from 'node:assert/strict';

async function exportedReport(page) {
  const pending = page.waitForEvent('download');
  await page.locator('#export').click();
  const stream = await (await pending).createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function assertRedMarks(page, selector) {
  const styles = await page.locator(selector).evaluateAll((elements) =>
    elements.map((element) => ({
      color: getComputedStyle(element).color,
      background: getComputedStyle(element).backgroundColor,
    })),
  );
  assert.ok(styles.length > 0, `${selector} has candidates to inspect`);
  const luminance = (rgb) =>
    rgb
      .map((value) => value / 255)
      .map((value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4))
      .reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
  for (const style of styles) {
    const foreground = style.color.match(/\d+/g).map(Number);
    const background = style.background.match(/\d+/g).map(Number);
    const [red, green, blue] = foreground;
    assert.ok(
      red - green >= 20 && Math.abs(green - blue) <= 35,
      `${selector} uses visibly red candidate text: ${style.color}`,
    );
    assert.equal(background.length, 3, 'candidate contrast uses an opaque background');
    const a = luminance(foreground),
      b = luminance(background);
    assert.ok(
      (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= 4.5,
      `${selector} candidate text has at least 4.5:1 background contrast`,
    );
  }
}

// The page, capture lifecycle, PCM transport and revision adapter are real.
// ASR events below are explicit protocol controls, not model accuracy evidence.
export async function runRehearsalLiveMarks(context, base) {
  const page = await context.newPage();
  await page.clock.resume();
  const errors = [],
    sessions = new Map();
  let pending = null;
  const script = 'Today we share a simple idea with everyone.';
  const repeated = 'TODAY WE WE SHARE A SIMPLE IDEA UM WITH EVERYONE';
  const fluent = 'TODAY WE SHARE A SIMPLE IDEA WITH EVERYONE';
  const different = 'TODAY WE SHARE A DIFFICULT IDEA WITH EVERYONE';
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/api/rehearsal/speech/**', async (route) => {
    const action = new URL(route.request().url()).pathname.split('/').at(-1);
    const send = (data) => route.fulfill({ json: data });
    if (action === 'status')
      return send({
        state: 'ready',
        message: 'Controlled live-mark regression',
        engine: 'test',
        token: 'live-mark-token',
      });
    const data = route.request().postDataJSON();
    if (action === 'start') {
      sessions.set(data.sessionId, { audioOrigin: data.audioOrigin, samples: 0 });
      return send({ sessionId: data.sessionId, events: [] });
    }
    if (action !== 'audio') return send({ sessionId: data.sessionId, events: [] });
    const session = sessions.get(data.sessionId);
    assert.equal(data.startSample, session.samples);
    session.samples += Buffer.from(data.audio, 'base64').length / 4;
    const spec = pending;
    pending = null;
    const audioEnd = session.audioOrigin + session.samples / 16000;
    let events = [];
    if (spec) {
      const words = spec.text
        .split(/\s+/)
        .filter(Boolean)
        .map((text) => ({
          text,
          start: null,
          end: null,
          timingSource: 'unavailable',
        }));
      const stableText = spec.state === 'final' ? spec.text : spec.stableText || '';
      events = [
        {
          sessionId: data.sessionId,
          resultId: `${data.sessionId}:1`,
          revision: spec.revision,
          state: spec.state,
          text: spec.text,
          start: session.audioOrigin,
          end: audioEnd,
          audioEnd,
          stableText,
          stableWordCount: stableText ? stableText.split(/\s+/).length : 0,
          words,
          timingSource: 'zipformer-token-start',
          inferenceMs: 1,
          ...(spec.malformed ? { stableWordCount: words.length + 1 } : {}),
        },
      ];
    }
    return send({ sessionId: data.sessionId, events });
  });
  const emit = async (revision, state, text, stableText = '', malformed = false) => {
    assert.equal(pending, null, 'each explicit control must be consumed before the next');
    pending = { revision, state, text, stableText, malformed };
    await page.evaluate(() => window.__feedLiveMarks());
    assert.equal(pending, null, 'the control reached the actual HTTP audio adapter');
  };
  const start = async (text) => {
    if (text) {
      await page
        .locator('#scriptFile')
        .setInputFiles({ name: 'script.txt', mimeType: 'text/plain', buffer: Buffer.from(text) });
      await page.waitForFunction(
        (text) => document.getElementById('emphasisSource').textContent === text,
        text,
      );
    } else {
      if (await page.locator('#removeScript').isVisible())
        await page.locator('#removeScript').click();
      assert.equal(await page.locator('#scriptName').textContent(), '未导入讲稿');
    }
    await page.locator('#start').click();
    await page.waitForFunction(
      () => document.querySelector('#sessionState').textContent === '练习进行中',
    );
  };
  const finish = async () => {
    await page.locator('#stop').click();
    await page.waitForFunction(
      () => document.querySelector('#sessionState').textContent === '这一轮已完成',
    );
  };
  const marks = () => page.locator('#transcript .provisional .speech-mark');
  try {
    await page.goto(base, { waitUntil: 'networkidle' });
    await page.evaluate(async () => {
      const { AudioInput } = await import('/rehearsal/sensors.mjs');
      const { LocalSpeech } = await import('/rehearsal/local-speech.mjs');
      const start = AudioInput.prototype.start,
        consume = AudioInput.prototype.consume;
      const prepare = LocalSpeech.prototype.prepare;
      AudioInput.prototype.start = async function (...args) {
        await start.apply(this, args);
        window.__liveMarksAudio = this;
      };
      LocalSpeech.prototype.prepare = async function (...args) {
        window.__liveMarksSpeech = this;
        return prepare.apply(this, args);
      };
      AudioInput.prototype.consume = () => {};
      window.__feedLiveMarks = async () => {
        const input = window.__liveMarksAudio;
        consume.call(input, new Float32Array(Math.round(input.context.sampleRate / 5)).fill(0.05));
        await window.__liveMarksSpeech.processing;
      };
    });
    await page.locator('#useCamera').uncheck();
    await page.locator('#goalTime').uncheck();
    await start(script);

    await emit(1, 'partial', repeated);
    assert.equal(await marks().count(), 0, 'unsettled text is not enough for a red candidate');
    await emit(2, 'stable', repeated, 'TODAY WE');
    assert.equal(await marks().count(), 0, 'a repeat only in the unstable tail must remain plain');
    const stable = 'TODAY WE WE SHARE A SIMPLE IDEA UM WITH';
    await emit(3, 'stable', repeated, stable);
    assert.deepEqual(
      await page.locator('#transcript .provisional .fluency-candidate').allTextContents(),
      ['WE', 'UM'],
    );
    assert.equal(await page.locator('#transcript .transcript-line:not(.provisional)').count(), 0);
    assert.equal(await page.locator('#liveCaptionText').textContent(), repeated);
    assert.equal(await page.locator('#liveCaption .caption-stable').count(), 1);
    assert.equal(await page.locator('#liveCaption .caption-stable').textContent(), stable);
    assert.equal(await page.locator('#transcript .confirmed').count(), 0);
    await page.waitForFunction(
      () => document.querySelector('#flowAdvice').textContent === '2 处待核对',
    );
    const captionBox = await page.locator('#liveCaptionText').evaluate((element) => ({
      height: element.getBoundingClientRect().height,
      lineHeight: Number.parseFloat(getComputedStyle(element).lineHeight),
    }));
    assert.ok(
      captionBox.height <= captionBox.lineHeight * 2 + 2,
      'live marks keep the two-line video caption limit',
    );
    for (const selector of [
      '#transcript .provisional .fluency-candidate',
      '#liveCaption .fluency-candidate',
    ]) {
      assert.equal(await page.locator(`${selector}.live-candidate`).count(), 2);
      await assertRedMarks(page, selector);
    }
    await marks().first().click();
    for (const id of ['markIntentional', 'markAsrError', 'markSlip', 'resetIssue'])
      assert.equal(await page.locator(`#${id}`).isHidden(), true);
    await page.locator('#closeIssue').click();
    await page.locator('#goalVoice').uncheck();
    assert.equal(await marks().count(), 0);
    await page.locator('#goalVoice').check();
    assert.equal(await page.locator('#transcript .provisional .fluency-candidate').count(), 2);
    const disableVoice = page
      .locator('#history li')
      .filter({ hasText: '下一句，给自己一个短停顿' })
      .getByRole('button', { name: '本轮不再提醒这类', exact: true });
    await disableVoice.waitFor({ state: 'visible', timeout: 6000 });
    await disableVoice.click();
    assert.equal(await page.locator('#goalVoice').isChecked(), false);
    assert.equal(
      await marks().count(),
      0,
      'history disable applies immediately without needing another ASR result or input event',
    );
    await page.locator('#goalVoice').check();
    assert.equal(await page.locator('#transcript .provisional .fluency-candidate').count(), 2);
    await page.locator('#toggleCues').click();
    assert.equal(
      await page.locator('#transcript .provisional .fluency-candidate').count(),
      2,
      'reminder pause does not erase transcript observations',
    );
    await page.locator('#toggleCues').click();
    await page.locator('#snooze').click();
    assert.equal(await page.locator('#transcript .provisional .fluency-candidate').count(), 2);

    await emit(2, 'stable', fluent, fluent);
    assert.equal(
      await page.locator('#liveCaptionText').textContent(),
      repeated,
      'old revision cannot erase a newer candidate',
    );
    await marks().first().click();
    await emit(4, 'stable', fluent, fluent);
    assert.equal(
      await page.locator('#issueDialog').evaluate((element) => element.open),
      false,
      'an open live-candidate detail cannot outlive the withdrawn candidate',
    );
    assert.equal(
      await marks().count(),
      0,
      'text correction removes both repeat and filler immediately',
    );
    assert.equal(await page.locator('#liveCaptionText').textContent(), fluent);
    await emit(5, 'stable', repeated, stable);
    assert.equal(await page.locator('#transcript .provisional .fluency-candidate').count(), 2);
    await emit(6, 'stable', repeated, 'TODAY WE');
    assert.equal(
      await marks().count(),
      0,
      'stable-prefix rollback retracts marks even if the full text is unchanged',
    );
    await emit(7, 'stable', different, 'TODAY WE SHARE A DIFFICULT');
    assert.deepEqual(
      await page.locator('#transcript .provisional .script-difference').allTextContents(),
      ['DIFFICULT'],
    );
    assert.equal(
      await page.locator('#transcript .provisional .script-difference.live-candidate').count(),
      1,
    );
    await assertRedMarks(page, '#transcript .provisional .script-difference');
    await assertRedMarks(page, '#liveCaption .script-difference');
    await page.locator('#transcript .provisional .script-difference').click();
    await emit(8, 'stable', fluent, fluent);
    assert.equal(await page.locator('#issueDialog').evaluate((element) => element.open), false);
    assert.equal(
      await marks().count(),
      0,
      'script correction also revokes provisional source associations and marks',
    );
    await emit(9, 'final', fluent);
    assert.equal(await page.locator('#transcript .provisional').count(), 0);
    await finish();
    let report = await exportedReport(page);
    assert.deepEqual(
      report.issues,
      [],
      'withdrawn provisional candidates do not leak into final feedback records',
    );
    assert.equal(report.scriptAlignments.length, 1);
    assert.equal(report.scriptAlignments[0].revision, 9);
    assert.deepEqual(report.scriptAlignments[0].issues, []);

    await start('');
    const finalRepeat = 'WE WE PRACTICE WITH EVERYONE';
    await emit(1, 'stable', finalRepeat, finalRepeat);
    assert.equal(await page.locator('#transcript .provisional .fluency-candidate').count(), 1);
    await page.waitForTimeout(800);
    await emit(2, 'final', finalRepeat);
    await emit(3, 'final', 'OBSOLETE FINAL MUST NOT REPLACE WORDS');
    assert.equal(await page.locator('#transcript .transcript-line').count(), 1);
    assert.equal(await page.locator('#transcript .fluency-candidate').count(), 1);
    await assertRedMarks(page, '#transcript .fluency-candidate');
    await assertRedMarks(page, '#liveCaption .fluency-candidate');
    await finish();
    report = await exportedReport(page);
    assert.equal(report.issues.filter((issue) => issue.type === 'repeat').length, 1);
    const committedRepeat = report.issues.find((issue) => issue.type === 'repeat');
    assert.ok(Number.isFinite(committedRepeat.observedAt));
    assert.ok(
      report.durationSeconds - committedRepeat.observedAt >= 0.6,
      'final commitment preserves when the live candidate was first observed',
    );
    assert.ok(report.issues.every((issue) => !issue.provisional && issue.feedback === null));
    assert.equal(report.segments[0].text, finalRepeat);

    await start(script);
    await emit(1, 'stable', different, different);
    assert.deepEqual(
      await page.locator('#transcript .provisional .script-note').allTextContents(),
      ['DIFFICULT'],
    );
    await assertRedMarks(page, '#transcript .provisional .script-note');
    await assertRedMarks(page, '#liveCaption .script-note');
    await emit(2, 'stable', fluent, fluent);
    assert.equal(
      await page.locator('#transcript .speech-mark, #liveCaption .speech-mark').count(),
      0,
    );
    assert.equal(await page.locator('#liveCaptionText').textContent(), fluent);
    await emit(3, 'stable', different, different);
    await emit(4, 'stable', different, 'TODAY WE');
    assert.equal(
      await page.locator('#transcript .speech-mark, #liveCaption .speech-mark').count(),
      0,
      'full-script stable-prefix rollback clears candidate styling on both surfaces',
    );
    assert.equal(await page.locator('#liveCaptionText').textContent(), different);
    await emit(5, 'stable', different, different);
    await emit(6, 'final', different);
    assert.equal(await page.locator('#transcript .provisional').count(), 0);
    for (const surface of ['#transcript', '#liveCaption']) {
      await assertRedMarks(page, `${surface} .script-note`);
      assert.equal(await page.locator(`${surface} .live-candidate`).count(), 0);
    }
    await finish();
    for (const button of ['markIntentional', 'markAsrError', 'markSlip', 'resetIssue']) {
      await page.locator('#transcript .script-note').click();
      await page.locator(`#${button}`).click();
      for (const surface of ['#transcript', '#liveCaption']) {
        const mark = page.locator(`${surface} .script-note`);
        if (button === 'markIntentional' || button === 'markAsrError') {
          assert.equal(
            await mark.evaluate((element) => element.classList.contains('dismissed')),
            true,
          );
          assert.equal(
            await mark.evaluate(
              (element) =>
                getComputedStyle(element).color === getComputedStyle(element.parentElement).color &&
                getComputedStyle(element).backgroundColor === 'rgba(0, 0, 0, 0)',
            ),
            true,
            `${surface} keeps optional dismissal visually neutral`,
          );
        } else {
          await assertRedMarks(page, `${surface} .script-note`);
          assert.equal(
            await mark.evaluate((element) => element.classList.contains('confirmed')),
            button === 'markSlip',
          );
          if (button === 'markSlip')
            assert.equal(
              await mark.evaluate((element) => getComputedStyle(element).borderBottomStyle),
              'solid',
            );
        }
      }
    }
    report = await exportedReport(page);
    assert.equal(report.issues.filter((issue) => issue.type === 'script').length, 1);
    assert.equal(report.issues.find((issue) => issue.type === 'script').feedback, null);

    await start(script);
    await emit(1, 'stable', different, different);
    await emit(2, 'partial', '');
    assert.equal(await marks().count(), 0);
    assert.equal(await page.locator('#transcript .provisional').count(), 0);
    assert.equal(await page.locator('#liveCaption').isHidden(), true);
    await emit(3, 'stable', repeated, stable);
    assert.equal(await page.locator('#transcript .provisional .fluency-candidate').count(), 2);
    await emit(4, 'stable', repeated, stable, true);
    assert.equal(await marks().count(), 0, 'ASR failure withdraws unfinished candidates');
    assert.equal(await page.locator('#liveCaption').isHidden(), true);
    assert.match(await page.locator('#asrBadge').textContent(), /无效|暂停/);
    await finish();
    report = await exportedReport(page);
    assert.deepEqual(report.issues, []);

    await start('');
    await emit(1, 'stable', finalRepeat, finalRepeat);
    assert.equal(await marks().count(), 1);
    await finish();
    assert.equal(await page.locator('#transcript .provisional').count(), 0);
    assert.equal(await page.locator('#liveCaption').isHidden(), true);
    report = await exportedReport(page);
    assert.deepEqual(report.issues, [], 'stop without a final discards unfinished candidates');
    await start('');
    await emit(1, 'stable', fluent, fluent);
    assert.equal(await marks().count(), 0, 'a new round has no prior candidate state');
    await finish();
    assert.deepEqual(errors, []);
    return [
      'stable-prefix repeats, fillers and full-script differences turn red before final while unstable text stays plain',
      'full-script and fluency candidates are red with readable contrast in live/final transcript and video; feedback retains its own styling',
      'text revisions, stable rollback, empty results and ASR failure revoke live marks without rewriting actual captions',
      'voice toggle re-renders current marks; pause/snooze and post-practice-only feedback keep their scope',
      'final commit archives candidates once; stop/restart and cancelled provisional records remain isolated',
    ];
  } finally {
    await page.close();
  }
}
