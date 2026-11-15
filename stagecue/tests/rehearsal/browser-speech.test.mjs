import test from 'node:test';
import assert from 'node:assert/strict';
import { BrowserSpeech } from '../../rehearsal/browser-speech.mjs';
test('browser interim results update immediately, final results commit once, and cancel prevents late callbacks', async () => {
  let now = 0;
  const partial = [],
    final = [];
  class Recognition {
    start() {
      this.started = true;
    }
    stop() {
      this.onend?.();
    }
    abort() {
      this.aborted = true;
    }
  }
  const input = new BrowserSpeech({
    onPartial: (x) => partial.push(x),
    onResult: (x) => final.push(x),
    onStatus: () => {},
    now: () => now,
    Recognition,
  });
  input.start('english');
  const r = input.recognition;
  assert.equal(r.interimResults, true);
  assert.equal(r.lang, 'en-US');
  const result = (text, done = false) => Object.assign([{ transcript: text }], { isFinal: done });
  now = 0.4;
  r.onresult({ results: [result('I I')] });
  assert.equal(partial.at(-1).text, 'I I');
  assert.equal(final.length, 0);
  now = 0.7;
  r.onresult({ results: [result('I I want')] });
  assert.equal(partial.at(-1).text, 'I I want');
  now = 2;
  r.onresult({ results: [result('I want to speak.', true)] });
  assert.equal(final.length, 1);
  now = 2.4;
  r.onresult({ results: [result('I want to speak.', true), result('Thank you')] });
  assert.equal(final.length, 1);
  assert.equal(partial.at(-1).start, 2);
  const old = r.onresult;
  await input.finish();
  old({ results: [result('late', true)] });
  assert.equal(final.length, 1);
  assert.equal(input.active, false);
  assert.equal(r.aborted, true);
});
test('network errors stop online capture and do not silently start another service', () => {
  const states = [];
  class Recognition {
    start() {}
    abort() {
      this.aborted = true;
    }
  }
  const input = new BrowserSpeech({
    onPartial: () => {},
    onResult: () => {},
    onStatus: (...x) => states.push(x),
    now: () => 0,
    Recognition,
  });
  input.start('chinese');
  const r = input.recognition;
  r.onerror({ error: 'network' });
  assert.equal(r.aborted, true);
  assert.equal(input.active, false);
  assert.equal(states.at(-1)[0], 'error');
});
