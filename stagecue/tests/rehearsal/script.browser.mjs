import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

async function exportedReport(page) {
  const pending = page.waitForEvent('download');
  await page.locator('#export').click();
  const stream = await (await pending).createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

// Real UI/import endpoint/capture lifecycle, controlled local ASR responses.
// This regression verifies association and presentation, not model accuracy.
export async function runRehearsalScript(context, base) {
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/api/rehearsal/speech/status', (route) =>
    route.fulfill({
      json: { state: 'ready', message: '本机英文字幕已就绪', token: 'unused' },
    }),
  );
  await page.route('**/rehearsal/local-speech.mjs', (route) =>
    route.fulfill({
      contentType: 'text/javascript',
      body: `
      export class LocalSpeech {
        constructor(callbacks){Object.assign(this,callbacks);}
        async prepare(){
          this.active=true;this.index=0;this.revision=0;
          this.onStatus('active','本机英文字幕已就绪');
          window.__emitScript=(text,final)=>{
            const words=text.split(/\\s+/).map(text=>({text,start:null,end:null,timingSource:'unavailable'}));
            this.onEvent({sessionId:'script',resultId:'script:'+this.index,revision:++this.revision,
              state:final?'final':'partial',text,stableText:final?text:'',stableWordCount:final?words.length:0,
              start:this.index*4,end:(this.index+1)*4,audioEnd:(this.index+1)*4,words,
              timingSource:'zipformer-token-start',valid:true});
            if(final){this.index++;this.revision=0;}
          };
        }
        feed(){}
        async finish(){this.active=false;return {incomplete:false};}
        cancel(){this.active=false;}
      }
    `,
    }),
  );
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
    await page.waitForFunction(
      () => document.querySelector('#scriptName').textContent === 'practice.txt',
    );
    assert.equal(await page.locator('#emphasisSource').textContent(), original);
    assert.equal(await page.locator('#scriptName').textContent(), 'practice.txt');
    assert.equal(
      await page
        .locator(
          '#scriptMode, #useScriptSelection, #useFullScript, #scriptScopeStatus, .script-options',
        )
        .count(),
      0,
    );
    const docx = spawnSync(
      process.env.STAGECUE_PYTHON || 'python',
      [
        '-c',
        "import io,sys,zipfile,base64; from xml.sax.saxutils import escape; buf=io.BytesIO(); z=zipfile.ZipFile(buf,'w'); z.writestr('word/document.xml','<w:document xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\"><w:body><w:p><w:r><w:t>'+escape(sys.stdin.read())+'</w:t></w:r></w:p></w:body></w:document>'); z.close(); print(base64.b64encode(buf.getvalue()).decode())",
      ],
      { input: original, encoding: 'utf8' },
    );
    assert.equal(docx.status, 0, docx.stderr);
    await page.locator('#scriptFile').setInputFiles({
      name: 'practice.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      buffer: Buffer.from(docx.stdout.trim(), 'base64'),
    });
    await page.waitForFunction(
      () => document.querySelector('#scriptName').textContent === 'practice.docx',
    );
    assert.equal(
      await page.locator('#scriptImportStatus').textContent(),
      '已提取正文和表格文字，请检查预览。',
    );
    assert.equal(await page.locator('#emphasisSource').textContent(), original);
    await page.locator('#scriptFile').setInputFiles({
      name: 'unsupported.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF'),
    });
    assert.match(await page.locator('#scriptImportStatus').textContent(), /不支持 PDF/);
    assert.equal(await page.locator('#emphasisSource').textContent(), original);
    await page.locator('#scriptFile').setInputFiles({
      name: 'broken.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      buffer: Buffer.from('broken zip'),
    });
    await page.waitForFunction(() =>
      document.querySelector('#scriptImportStatus').textContent.includes('原讲稿已保留'),
    );
    assert.equal(await page.locator('#emphasisSource').textContent(), original);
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
    await page
      .locator('#scriptFile')
      .setInputFiles({
        name: 'final.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from(original + '\n'),
      });
    await page.waitForFunction(
      () => document.getElementById('scriptName').textContent === 'final.txt',
    );
    // Selecting readonly source text must not filter this round's reference.
    await page.locator('#emphasisSource').evaluate((element) => {
      const range = document.createRange();
      range.setStart(element.firstChild, 5);
      range.setEnd(element.firstChild, 11);
      window.getSelection().removeAllRanges();
      window.getSelection().addRange(range);
    });
    await page.locator('#useCamera').uncheck();
    await page.locator('#goalTime').uncheck();
    await page.clock.pauseAt(new Date('2026-01-01T01:00:00Z'));
    await page.locator('#start').click();
    await page.waitForFunction(
      () => document.querySelector('#sessionState').textContent === '练习进行中',
      null,
      { timeout: 10000 },
    );
    assert.equal(await page.locator('#scriptFile').isDisabled(), true);
    assert.equal(await page.locator('#emphasisSource').isEnabled(), true);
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
    if ((await page.locator('#scriptReviewPanel').getAttribute('open')) === null)
      await page.locator('#scriptReviewPanel > summary').click();
    assert.match(await page.locator('#scriptReviewPanel').textContent(), /实际转写核对/);
    assert.equal(await page.locator('#scriptReviewPanel #emphasisSource').count(), 0);
    assert.doesNotMatch(
      await page.locator('#scriptReview').textContent(),
      /逐字练稿|允许改述|选中范围/,
    );
    assert.equal(await page.locator('#emphasisSource').textContent(), original + '\n');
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
    assert.equal(Object.hasOwn(report.script, 'mode'), false);
    assert.deepEqual(report.script.scope, {
      start: 0,
      end: report.script.text.length,
    });
    assert.equal(report.script.tokens[0].start, 0);
    assert.equal(report.script.tokens[0].text, 'Ignore');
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
        (item, index) =>
          item.segmentAudio.start === index * 4 && item.segmentAudio.end === (index + 1) * 4,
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
      'TXT/DOCX import success shows the filename and extraction warnings; PDF/DOCX failures preserve readonly script',
      'partial revisions stay unmarked, final script/fluency categories preserve actual transcript',
      'full-script alignment ignores preview text selection; scoped feedback, raw offsets, provided segment times and absent word times export faithfully',
    ];
  } finally {
    await page.close();
  }
}
