import assert from 'node:assert/strict';

async function exportedReport(page) {
  const pending = page.waitForEvent('download');
  await page.locator('#export').click();
  const stream = await (await pending).createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

// Real UI/import endpoint/capture lifecycle, controlled browser ASR responses.
// This regression verifies association and presentation, not model accuracy.
export async function runRehearsalScript(context, base) {
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/api/rehearsal/speech/status', (route) =>
    route.fulfill({
      json: { state: 'ready', message: 'Browser fallback test', token: 'unused' },
    }),
  );
  await page.addInitScript(() => {
    window.SpeechRecognition = class {
      constructor() {
        window.__scriptRecognition = this;
      }
      start() {
        this.onstart?.();
      }
      stop() {
        this.onend?.();
      }
      abort() {}
    };
    window.__scriptFinals = [];
    window.__emitScript = (text, final) => {
      const result = Object.assign([{ transcript: text }], { isFinal: final });
      if (final) window.__scriptFinals.push(result);
      window.__scriptRecognition.onresult({
        results: final ? window.__scriptFinals : [...window.__scriptFinals, result],
      });
    };
  });
  const prefix = 'Ignore this introduction.\n';
  const scope =
    'Today our team presents a simple idea about better learning. ' +
    'Clear feedback can help every speaker practice with confidence. ' +
    'Small changes make speaking feel easier for everyone. ' +
    'We practice together every day.';
  const original = prefix + scope + '\nIgnore this closing note.';
  const transcripts = [
    'Today our team presents a small idea about better learning.',
    'Clear feedback can help speaker practice with confidence.',
    'Small changes really make speaking feel easier for everyone.',
    'We we practice together every day.',
  ];
  const selectScope = async () => {
    await page.locator('#referenceScript').evaluate(
      (element, range) => {
        element.focus();
        element.setSelectionRange(range.start, range.end);
      },
      { start: prefix.length, end: prefix.length + scope.length },
    );
    await page.locator('#useScriptSelection').click();
    assert.match(await page.locator('#scriptScopeStatus').textContent(), /仅练选中内容/);
  };
  const emit = (text, final) =>
    page.evaluate(({ text, final }) => window.__emitScript(text, final), { text, final });
  try {
    await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
    await page.goto(base, { waitUntil: 'networkidle' });
    await page.locator('#scriptFile').setInputFiles({
      name: 'practice.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from(original),
    });
    await page.waitForFunction(() =>
      document.querySelector('#scriptImportStatus').textContent.includes('已读取'),
    );
    assert.equal(await page.locator('#referenceScript').inputValue(), original);
    assert.equal(await page.locator('#scriptMode').inputValue(), 'paraphrase');
    await page.locator('#scriptFile').setInputFiles({
      name: 'unsupported.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF'),
    });
    assert.match(await page.locator('#scriptImportStatus').textContent(), /不支持 PDF/);
    assert.equal(await page.locator('#referenceScript').inputValue(), original);
    await page.locator('#scriptFile').setInputFiles({
      name: 'broken.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      buffer: Buffer.from('broken zip'),
    });
    await page.waitForFunction(() =>
      document.querySelector('#scriptImportStatus').textContent.includes('原讲稿已保留'),
    );
    assert.equal(await page.locator('#referenceScript').inputValue(), original);
    await page.locator('.script-options > summary').click();
    await page.locator('#referenceScript').fill('alpha beta gamma\ndelta');
    await page.locator('#referenceScript').evaluate((element) => element.setSelectionRange(6, 11));
    await page.locator('#useScriptSelection').click();
    assert.equal(await page.locator('#scriptScopeStatus').textContent(), '仅练选中内容：beta ');
    await page.locator('#referenceScript').fill('alpha beta\ngamma');
    await page.locator('#referenceScript').evaluate((element) => element.setSelectionRange(5, 11));
    await page.locator('#useScriptSelection').click();
    assert.equal(await page.locator('#scriptScopeStatus').textContent(), '仅练选中内容： beta\n');
    const overlap = await page.evaluate(async () => {
      const { renderMarkedText } = await import('/rehearsal/transcript.mjs');
      const element = document.createElement('p');
      const text = 'We we practice together every day.';
      let selectedType = null;
      // These are separate candidates for the same occurrence; feedback must
      // not silently change the other candidate or any later occurrence.
      const issues = [
        { type: 'repeat', start: 0, end: 2, message: 'Repeat candidate', feedback: null },
        {
          type: 'script',
          kind: 'insertion',
          start: 0,
          end: 2,
          message: 'Script insertion',
          feedback: 'confirmed-slip',
        },
      ];
      renderMarkedText(element, text, issues, (issue) => {
        selectedType = issue.type;
      });
      const confirmed = element.querySelector('.confirmed');
      confirmed?.click();
      return {
        text: element.textContent,
        confirmed: !!confirmed,
        selectedType,
        repeatFeedback: issues[0].feedback,
      };
    });
    assert.deepEqual(overlap, {
      text: transcripts[3],
      confirmed: true,
      selectedType: 'script',
      repeatFeedback: null,
    });
    await page.locator('#referenceScript').fill(original);
    await selectScope();
    await page.locator('#referenceScript').fill(original + '\n');
    assert.equal(await page.locator('#scriptScopeStatus').textContent(), '练习全文');
    await selectScope();
    await page.locator('#scriptMode').selectOption('verbatim');
    await page.locator('#useCamera').uncheck();
    await page.locator('#captionProvider').selectOption('browser');
    await page.locator('#onlineSpeechConsent').check();
    await page.locator('#goalTime').uncheck();
    await page.clock.pauseAt(new Date('2026-01-01T01:00:00Z'));
    await page.locator('#start').click();
    await page.waitForFunction(
      () => document.querySelector('#sessionState').textContent === '练习进行中',
      null,
      { timeout: 10000 },
    );
    assert.equal(await page.locator('#referenceScript').isDisabled(), true);
    await page.clock.runFor(4000);
    await emit('Today our team presents a small idea about bad learning.', false);
    assert.equal(await page.locator('#transcript .provisional').count(), 1);
    assert.equal(await page.locator('#transcript .speech-mark').count(), 0);
    await emit(transcripts[0], false);
    assert.equal(await page.locator('#transcript .speech-mark').count(), 0);
    assert.ok(!(await page.locator('#transcript').textContent()).includes('bad learning'));
    await emit(transcripts[0], true);
    assert.equal(await page.locator('#transcript .provisional').count(), 0);
    assert.equal(
      await page.locator('#transcript .script-difference').first().textContent(),
      'small',
    );
    await page.locator('#transcript .script-difference').first().click();
    for (const id of ['markIntentional', 'markAsrError', 'markSlip', 'resetIssue'])
      assert.equal(await page.locator(`#${id}`).isHidden(), true);
    await page.locator('#closeIssue').click();
    for (const transcript of transcripts.slice(1)) {
      await page.clock.runFor(4000);
      await emit(transcript, true);
    }
    const lines = page.locator('#transcript .transcript-line:not(.provisional) p');
    assert.deepEqual(await lines.allTextContents(), transcripts);
    assert.ok(
      !(await lines.nth(1).textContent()).includes('every'),
      'omitted script words must not be inserted into ASR',
    );
    assert.ok((await page.locator('#transcript .fluency-candidate').count()) > 0);
    assert.equal(await page.locator('#transcript .confirmed').count(), 0);
    assert.match(await page.locator('#scriptAlignmentStatus').textContent(), /已定位讲稿/);
    await page.locator('#stop').click();
    await page.clock.runFor(250);
    await page.locator('#review').waitFor({ state: 'visible' });
    await page.locator('#scriptReviewPanel > summary').click();
    const comparisons = page.locator('#scriptReview .script-comparison');
    assert.equal(await comparisons.count(), 4);
    const reviewIssue = async (index) => {
      const detail = comparisons.nth(index);
      if ((await detail.getAttribute('open')) === null)
        await detail.locator(':scope > summary').click();
      await detail.locator('.script-review-issue').first().click();
    };
    await reviewIssue(0);
    await page.locator('#markIntentional').click();
    await reviewIssue(1);
    await page.locator('#markAsrError').click();
    await reviewIssue(2);
    await page.locator('#markSlip').click();
    const report = await exportedReport(page);
    assert.equal(report.script.text, original + '\n');
    assert.equal(report.script.mode, 'verbatim');
    assert.deepEqual(report.script.scope, {
      start: prefix.length,
      end: prefix.length + scope.length,
    });
    assert.equal(report.scriptAlignments.length, 4);
    assert.deepEqual(
      report.scriptAlignments.map((item) => item.transcriptText),
      transcripts,
    );
    assert.ok(
      report.scriptAlignments.every((item) => item.status === 'aligned' && item.state === 'final'),
    );
    assert.ok(
      report.scriptAlignments.every(
        (item) =>
          item.segmentAudio.start === null &&
          item.segmentAudio.end === null &&
          item.segmentAudio.unavailableReason === 'browser-result-arrival',
      ),
    );
    for (const snapshot of report.scriptAlignments) {
      assert.ok(
        snapshot.mappings.every(
          (mapping) => mapping.audio.start === null && mapping.audio.end === null,
        ),
      );
      assert.ok(
        snapshot.mappings.every(
          (mapping) => !mapping.script || mapping.script.start >= prefix.length,
        ),
      );
      for (const mapping of snapshot.mappings) {
        if (mapping.script)
          assert.equal(
            report.script.text.slice(mapping.script.start, mapping.script.end),
            mapping.script.text,
          );
        if (mapping.transcript)
          assert.equal(
            snapshot.transcriptText.slice(mapping.transcript.start, mapping.transcript.end),
            mapping.transcript.text,
          );
      }
    }
    const scriptIssues = report.issues.filter((issue) => issue.type === 'script');
    assert.equal(
      scriptIssues.find((issue) => issue.kind === 'substitution').feedback,
      'intentional',
    );
    assert.equal(scriptIssues.find((issue) => issue.kind === 'omission').feedback, 'asr-error');
    assert.equal(scriptIssues.find((issue) => issue.quote === 'really').feedback, 'confirmed-slip');
    assert.equal(scriptIssues.find((issue) => issue.quote.toLowerCase() === 'we').feedback, null);
    assert.equal(await page.locator('#transcript .confirmed').textContent(), 'really');
    await reviewIssue(0);
    await page.locator('#resetIssue').click();
    const reset = await exportedReport(page);
    assert.equal(reset.issues.find((issue) => issue.kind === 'substitution').feedback, null);
    assert.equal(reset.issues.find((issue) => issue.quote === 'really').feedback, 'confirmed-slip');
    assert.deepEqual(errors, []);
    return [
      'TXT import and explicit PDF/DOCX failure preserve editable script; range edits reset offsets',
      'partial revisions stay unmarked, final script/fluency categories preserve actual transcript',
      'review feedback affects only its specific occurrence; raw offsets and absent browser audio times export faithfully',
    ];
  } finally {
    await page.close();
  }
}
