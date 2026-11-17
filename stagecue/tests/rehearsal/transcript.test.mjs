import test from 'node:test';
import assert from 'node:assert/strict';
import { captionCaseHints, captionDisplayText } from '../../rehearsal/transcript.mjs';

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
