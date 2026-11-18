import test from 'node:test';
import assert from 'node:assert/strict';
import {
  captionCaseHints,
  captionDisplayText,
  scriptAudioLabel,
  alignmentLabel,
} from '../../rehearsal/transcript.mjs';

test('display casing retains I, contextual acronyms and proper names without changing raw text', () => {
  const segment = {
    text: "I'M WITH NASA AND ALICE IN LONDON AND I USE OPENAI",
    displayText: "i'm with NASA and Alice in London and i use Openai",
  };
  const shown = captionDisplayText(segment, captionCaseHints());
  assert.equal(shown, "I'm with NASA and Alice in London and I use OpenAI");
  assert.equal(shown.length, segment.text.length);
  assert.equal(shown.toUpperCase(), segment.text);
  assert.equal(segment.text, "I'M WITH NASA AND ALICE IN LONDON AND I USE OPENAI");
});

test('script presentation distinguishes starts, missing time and unresolved alignment', () => {
  assert.match(
    scriptAudioLabel({ start: 1.2, end: null, granularity: 'word-start' }),
    /词起点 1.20 秒 · 词尾未知/,
  );
  assert.equal(scriptAudioLabel({ start: null, end: null }), '缺少可用音频时间');
  assert.match(scriptAudioLabel({ start: null, end: 2.3 }), /终点 2.30 秒 · 起点未知/);
  assert.match(scriptAudioLabel({ start: 1, end: 3, granularity: 'segment' }), /^片段/);
  assert.match(alignmentLabel({ state: 'stable', status: 'aligned' }), /仍可修订/);
  assert.match(alignmentLabel({ state: 'final', status: 'ambiguous' }), /有歧义，暂不判断/);
  assert.match(alignmentLabel({ state: 'final', status: 'unlocated' }), /暂未定位/);
});

test('existing script supplies internal capitals and possessives without turning common words into names', () => {
  const hints = captionCaseHints(
    "Hello everyone. We use DeepMind's research on an iPhone at OpenAI.",
  );
  const segment = {
    text: "HELLO EVERYONE I LIKE DEEPMIND'S WORK ON AN IPHONE",
    displayText: "Hello everyone I like Deepmind's work on an iphone",
  };
  assert.equal(
    captionDisplayText(segment, hints),
    "Hello everyone I like DeepMind's work on an iPhone",
  );
  assert.equal(hints.has('everyone'), false);
  assert.equal(hints.has('hello'), false);
  assert.equal(
    captionDisplayText({ text: 'IT HELPS US', displayText: 'It helps us' }, hints),
    'It helps us',
  );
});

test('fallback recognizer capitalization is kept and casing leaves issue slices aligned', () => {
  const hints = captionCaseHints();
  assert.equal(
    captionDisplayText({ text: 'Already written by Alice at NASA.' }, hints),
    'Already written by Alice at NASA.',
  );
  const raw = 'I  USE OPENAI, AND I I SPEAK';
  const shown = captionDisplayText(
    { text: raw, displayText: 'i  use openai, and i i speak' },
    hints,
  );
  const start = raw.indexOf('I I');
  assert.equal(shown.slice(start, start + 3), 'I I');
  assert.equal(shown.replace(/[A-Za-z]/g, ''), raw.replace(/[A-Za-z]/g, ''));
});
