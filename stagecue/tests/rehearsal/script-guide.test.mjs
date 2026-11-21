import test from 'node:test';
import assert from 'node:assert/strict';
import { ScriptGuide, scriptTokens } from '../../rehearsal/script-guide.mjs';

function event(text, extra = {}) {
  return {
    resultId: 'r1',
    revision: 1,
    state: 'final',
    text,
    start: 0,
    end: 6,
    audioEnd: 6,
    words: text.split(/\s+/).map((word, i) => ({
      text: word,
      start: i * 0.3,
      end: null,
      timingSource: 'zipformer-token-start',
    })),
    ...extra,
  };
}

test('comparison normalization preserves original UTF-16 spans and actual ASR text', () => {
  const original = '😀 I’m in the U.S. with twenty-five friends and 1,000 notes.';
  const normalized = scriptTokens(original);
  for (const token of normalized) assert.equal(original.slice(token.start, token.end), token.text);
  assert.ok(normalized.some((token) => token.key === "i'm" && token.text === 'I’m'));
  assert.ok(normalized.some((token) => token.key === 'us' && token.text === 'U.S.'));
  assert.ok(normalized.some((token) => token.key === '25' && token.text === 'twenty-five'));
  assert.ok(normalized.some((token) => token.key === '1000' && token.text === '1,000'));
  const actual = "I'M IN THE US WITH 25 FRIENDS AND 1000 NOTES";
  const result = new ScriptGuide(original).update(event(actual));
  assert.equal(result.status, 'aligned');
  assert.equal(result.transcriptText, actual);
  assert.deepEqual(result.issues, []);
  for (const mapping of result.mappings) {
    assert.equal(original.slice(mapping.script.start, mapping.script.end), mapping.script.text);
    assert.equal(
      actual.slice(mapping.transcript.start, mapping.transcript.end),
      mapping.transcript.text,
    );
  }
});

test('local alignment handles insertion, omission and substitution without shifting following words', () => {
  const source = 'Today we build useful tools for everyone.';
  for (const [actual, kind, expected, quote] of [
    ['Today we really build useful tools for everyone.', 'insertion', '', 'really'],
    ['Today we build tools for everyone.', 'omission', 'useful', ''],
    ['Today we build reliable tools for everyone.', 'substitution', 'useful', 'reliable'],
  ]) {
    const result = new ScriptGuide(source).update(event(actual));
    assert.equal(result.status, 'aligned');
    assert.equal(result.issues.length, 1);
    assert.equal(result.issues[0].kind, kind);
    assert.equal(result.issues[0].expected, expected);
    assert.equal(result.issues[0].quote, quote);
    assert.equal(result.mappings.at(-1).operation, 'match');
    assert.equal(result.mappings.at(-1).script.text, 'everyone');
    if (kind === 'omission') {
      const omitted = result.mappings.find((mapping) => mapping.operation === 'omission');
      assert.equal(omitted.transcript, null);
      assert.equal(omitted.audio.start, null);
      assert.equal(omitted.audio.end, null);
      assert.equal(result.issues[0].start, result.issues[0].end);
    }
  }
});

test('mixed edit ties preserve uncertain phrase correspondence instead of arbitrary word pairs', () => {
  for (const [source, actual, expected, spoken] of [
    [
      'They arrived in a small quiet city on Sunday.',
      'THEY ARRIVED IN A BIG CITY ON SUNDAY',
      'small quiet',
      'BIG',
    ],
    [
      "They carry the woman's suitcase with both hands.",
      "THEY CARRY THE WOMEN'S SUIT CASE WITH BOTH HANDS",
      "woman's suitcase",
      "WOMEN'S SUIT CASE",
    ],
  ]) {
    const result = new ScriptGuide(source).update(event(actual));
    assert.equal(result.status, 'aligned');
    const difference = result.mappings.find((mapping) => mapping.operation === 'difference');
    assert.equal(difference.correspondence, 'difference-span');
    assert.equal(difference.script.text, expected);
    assert.equal(difference.transcript.text, spoken);
    assert.equal(source.slice(difference.script.start, difference.script.end), expected);
    assert.equal(actual.slice(difference.transcript.start, difference.transcript.end), spoken);
    assert.equal(difference.audio.end, null);
    assert.equal(result.issues.length, 1);
    assert.equal(result.issues[0].kind, 'difference');
    assert.equal(result.issues[0].expected, expected);
    assert.match(result.issues[0].message, /对应不确定/);
    assert.ok(
      result.mappings
        .filter((mapping) => mapping.operation === 'match')
        .every((mapping) => mapping.correspondence === 'exact-word'),
    );
  }
});

test('re-speaking, inserted repeated words and distant jumps recover original locations', () => {
  const first = 'Today we build useful tools for everyone.';
  const middle = 'Research makes our results easier to explain.';
  const last = 'Finally our audience can see the clear conclusion.';
  const source = `${first} ${middle.repeat(20)} ${last}`;
  const guide = new ScriptGuide(source);
  const a = guide.update(event(first));
  const b = guide.update(event(last, { resultId: 'r2' }));
  const c = guide.update(event('Today we we build useful tools for everyone.', { resultId: 'r3' }));
  assert.equal(a.scriptRange.start, 0);
  assert.equal(b.status, 'aligned');
  assert.equal(b.scriptRange.start, source.indexOf(last));
  assert.equal(c.status, 'aligned');
  assert.equal(c.scriptRange.start, 0);
  assert.equal(c.issues[0].kind, 'insertion');
});

test('identical phrases at different script locations remain ambiguous without context', () => {
  const repeated = 'We explain our results clearly.';
  const source = `${repeated} A long unrelated section ends here. ${repeated}`;
  const guide = new ScriptGuide(source);
  const ambiguous = guide.update(event(repeated));
  assert.equal(ambiguous.status, 'ambiguous');
  assert.equal(ambiguous.scriptRange, null);
  assert.deepEqual(ambiguous.issues, []);
  assert.ok(ambiguous.mappings.every((mapping) => mapping.script === null));
  assert.equal(ambiguous.mappings[0].audio.start, 0);
  const unrelated = guide.update(
    event('Other different topics concerning farming and music.', { resultId: 'r2' }),
  );
  assert.equal(unrelated.status, 'unlocated');
  assert.deepEqual(unrelated.issues, []);
});

test('long repeated scripts remain ambiguous without materializing every tied edit path', () => {
  const result = new ScriptGuide('a '.repeat(2000)).update(event('a '.repeat(300).trim()));
  assert.equal(result.status, 'ambiguous');
  assert.equal(result.scriptRange, null);
  assert.ok(result.mappings.every((mapping) => mapping.script === null));
});

test('uninterrupted jump and restart retain separate source ranges in speaking order', () => {
  const first = 'Today we build useful tools for everyone.';
  const last = 'Finally our audience can see the clear conclusion.';
  const source = `${first} Research makes our results easier to explain. Other topics include farming and music. ${last}`;
  for (const actual of [`${first} ${last}`, `${first} ${first}`, `${last} ${first}`]) {
    const guide = new ScriptGuide(source);
    const result = guide.update(event(actual));
    assert.equal(result.status, 'aligned', actual);
    assert.equal(result.scriptRanges.length, 2);
    assert.deepEqual(result.issues, []);
    assert.ok(result.mappings.every((mapping) => mapping.operation === 'match'));
    const tail = actual.endsWith(last) ? source.indexOf(last) : 0;
    assert.equal(result.scriptRanges[1].start, tail);
    assert.equal(guide.script[guide.cursor - 1].end, result.scriptRanges[1].end);
    assert.equal(
      result.mappings.filter((mapping) => mapping.alignmentPart === 1)[0].script.start,
      tail,
    );
    assert.equal(result.transcriptText, actual);
  }
});

test('split fallback cannot force unrelated speech or ambiguous anchors into the script', () => {
  const first = 'Today we build useful tools for everyone.';
  const last = 'Finally our audience can see the clear conclusion.';
  const source = `${first} Research makes our results easier to explain. ${last}`;
  const unrelated =
    'These unrelated words concern dinner travel weather horses chocolate mountains and sports.';
  const result = new ScriptGuide(source).update(event(`${first} ${unrelated} ${last}`));
  assert.equal(result.status, 'unlocated');
  assert.deepEqual(result.scriptRanges, []);
  assert.ok(result.mappings.every((mapping) => mapping.script === null));
  const ambiguousSource = `${first} Some extra words introduce a section about music dinner travel and a range of other subjects. ${first} Additional topics follow next. ${last}`;
  const ambiguous = new ScriptGuide(ambiguousSource).update(event(`${first} ${first}`));
  assert.notEqual(ambiguous.status, 'aligned');
  assert.deepEqual(ambiguous.issues, []);
});

test('full script keeps original offsets and new guide reflects edited script positions', () => {
  const source =
    'Our opening introduces the project. Today we build useful tools for everyone. Finally we share our results.';
  const guide = new ScriptGuide(source);
  const result = guide.update(event('Today we build reliable tools for everyone.'));
  assert.equal(result.scriptRange.start, source.indexOf('Today'));
  assert.equal(result.issues[0].scriptStart, source.indexOf('useful'));
  assert.equal(guide.describe().text, source);
  assert.deepEqual(guide.describe().scope, { start: 0, end: source.length });
  assert.equal(Object.hasOwn(guide.describe(), 'mode'), false);
  const full = new ScriptGuide(source).update(event(source.replace('useful', 'reliable')));
  assert.equal(full.status, 'aligned');
  assert.equal(full.mappings[0].script.start, 0);
  assert.equal(full.mappings.at(-1).script.end, source.length - 1);
  assert.equal(full.issues[0].scriptStart, source.indexOf('useful'));
  const edited = `An edited introduction. ${source}`;
  const updated = new ScriptGuide(edited).update(
    event('Today we build reliable tools for everyone.'),
  );
  assert.equal(updated.issues[0].scriptStart, edited.indexOf('useful'));
  assert.notEqual(updated.issues[0].scriptStart, result.issues[0].scriptStart);
});

test('stable revisions and rollback replace associations without advancing final cursor', () => {
  const source = 'Today we build useful tools for everyone. Later we check the results carefully.';
  const guide = new ScriptGuide(source);
  const provisional = guide.update(
    event('Today we build reliable tools for everyone.', {
      state: 'stable',
      stableText: 'Today we build reliable tools for everyone.',
    }),
  );
  assert.equal(provisional.status, 'aligned');
  assert.equal(guide.cursor, 0);
  assert.equal(provisional.issues[0].expected, 'useful');
  assert.equal(provisional.issues[0].provisional, true);
  assert.equal(provisional.issues[0].evidenceState, 'stable');
  assert.ok(provisional.mappings.every((mapping) => mapping.provisional));
  const rollback = guide.update(event('Today we', { revision: 2, state: 'partial' }));
  assert.equal(rollback.status, 'unlocated');
  assert.equal(rollback.scriptRange, null);
  assert.equal(guide.snapshots().length, 1);
  assert.ok(rollback.mappings.every((mapping) => mapping.script === null));
  const final = guide.update(event('Today we build useful tools for everyone.', { revision: 3 }));
  assert.equal(final.status, 'aligned');
  assert.ok(final.mappings.every((mapping) => !mapping.provisional));
  assert.deepEqual(final.issues, []);
  assert.ok(guide.cursor > 0);
  assert.equal(guide.update(event('Today we', { revision: 2, state: 'partial' })), final);
  guide.update(event('Later we check these results carefully.', { resultId: 'r2' }));
  assert.equal(guide.snapshots().length, 2);
  assert.equal(guide.snapshots()[1].issues[0].expected, 'the');
  guide.retract('r2');
  assert.equal(guide.snapshots().length, 1);
  guide.retract('r1');
  assert.equal(guide.cursor, 0);
  assert.deepEqual(guide.snapshots(), []);
});

test('stable script candidates appear before final and never use the changing tail as evidence', () => {
  const source = 'Ignored. Today we build useful tools for everyone.';
  const prefix = 'TODAY WE BUILD RELIABLE TOOLS';
  const text = `${prefix} FOR STRANGERS`;
  const guide = new ScriptGuide(source);
  const result = guide.update(event(text, { state: 'stable', stableText: prefix.toLowerCase() }));
  assert.equal(result.status, 'aligned');
  assert.equal(result.evidenceEnd, prefix.length);
  assert.equal(result.evidenceState, 'stable');
  assert.equal(result.transcriptText, text);
  assert.equal(result.issues.length, 1);
  const issue = result.issues[0];
  assert.equal(issue.quote, 'RELIABLE');
  assert.equal(issue.expected, 'useful');
  assert.equal(source.slice(issue.scriptStart, issue.scriptEnd), 'useful');
  assert.equal(text.slice(issue.start, issue.end), issue.quote);
  assert.ok(issue.end <= result.evidenceEnd);
  assert.equal(guide.cursor, 0);
  const tail = result.mappings.filter((mapping) => mapping.evidenceState === 'partial');
  assert.deepEqual(
    tail.map((mapping) => mapping.transcript.text),
    ['FOR', 'STRANGERS'],
  );
  assert.ok(tail.every((mapping) => mapping.script === null));
  assert.equal(tail[0].audio.start, 1.5);
  assert.ok(result.mappings.every((mapping) => mapping.audio.end === null));
  const changed = guide.update(
    event(`${prefix} AND UNRELATED WORDS`, {
      state: 'stable',
      stableText: prefix,
      revision: 2,
    }),
  );
  assert.equal(changed.issues.length, 1);
  assert.equal(changed.issues[0].expected, 'useful');
  assert.equal(changed.issues[0].revision, 2);
});

test('stable correction, prefix rollback and empty retraction revoke candidate marks immediately', () => {
  const guide = new ScriptGuide('Today we build useful tools for everyone.');
  const wrong = 'Today we build reliable tools for everyone';
  assert.equal(guide.update(event(wrong, { state: 'stable', stableText: wrong })).issues.length, 1);
  const shorter = guide.update(
    event(wrong, {
      state: 'stable',
      stableText: 'Today we build',
      revision: 2,
    }),
  );
  assert.deepEqual(shorter.issues, []);
  assert.equal(
    shorter.mappings.find((mapping) => mapping.transcript?.text === 'reliable').script,
    null,
  );
  const corrected = 'Today we build useful tools for everyone';
  assert.deepEqual(
    guide.update(
      event(corrected, {
        state: 'stable',
        stableText: corrected,
        revision: 3,
      }),
    ).issues,
    [],
  );
  assert.equal(
    guide.update(event(wrong, { state: 'stable', stableText: wrong, revision: 1 })).revision,
    3,
  );
  const empty = guide.update(
    event('', { state: 'partial', stableText: '', words: [], revision: 4 }),
  );
  assert.deepEqual(empty.issues, []);
  assert.deepEqual(empty.mappings, []);
  assert.equal(guide.cursor, 0);
});

test('a stable wrong word is marked as soon as the next word locates it', () => {
  const guide = new ScriptGuide('Today I want to share a simple idea.');
  const stableText = 'Today I want to share a small';
  const update = (text, revision) =>
    guide.update(event(text, { state: 'stable', stableText, revision }));
  assert.deepEqual(update(stableText, 1).issues, []);
  const { issues } = update(`${stableText} idea`, 2);
  assert.deepEqual(
    issues.map(({ quote, expected }) => [quote, expected]),
    [['small', 'simple']],
  );
  assert.equal(issues[0].provisional, true);
  assert.deepEqual(update(`${stableText} difference`, 3).issues, []);
});

test('a stray leading word does not re-mark the last word of a finalized phrase', () => {
  const guide = new ScriptGuide('Today we share an idea. Good tools help our friends.');
  guide.update(event('Today we share an idea.'));
  assert.deepEqual(
    guide.update(event('Of good tools help our friends.', { resultId: 'r2' })).issues,
    [],
  );
  assert.equal(
    guide.update(event('Bad tools help our friends.', { resultId: 'r2', revision: 2 })).issues[0]
      .expected,
    'Good',
  );
});

test('pending prefix endings and missing or malformed stable evidence cannot create differences', () => {
  const source = 'Today we invite twenty five friends and colleagues.';
  const guide = new ScriptGuide(source);
  const text = 'Today we invite twenty five friends';
  for (const [revision, stableText] of [
    [1, 'Today we invite twenty'],
    [2, 'Today we invite twenty five friends'],
    [3, undefined],
    [4, 'Today we invite thirty'],
    [5, 'Today we invite twen'],
  ]) {
    const result = guide.update(event(text, { state: 'stable', stableText, revision }));
    assert.deepEqual(result.issues, [], String(stableText));
    if (revision >= 3) {
      assert.equal(result.evidenceEnd, 0);
      assert.ok(result.mappings.every((mapping) => mapping.script === null));
    }
  }
  const omitted = new ScriptGuide('Today we build useful tools for everyone.');
  assert.deepEqual(
    omitted.update(
      event('Today we build', {
        state: 'stable',
        stableText: 'Today we build',
      }),
    ).issues,
    [],
  );
  const passed = omitted.update(
    event('Today we build tools', {
      state: 'stable',
      stableText: 'Today we build tools',
      revision: 2,
    }),
  );
  assert.equal(passed.issues[0].kind, 'omission');
  assert.equal(passed.issues[0].expected, 'useful');
  const absent = passed.mappings.find((mapping) => mapping.operation === 'omission');
  assert.equal(absent.audio.start, null);
  assert.equal(absent.audio.end, null);
});

test('stable repeated-word insertions remain candidates and final results replace them once', () => {
  const guide = new ScriptGuide('Today we build useful tools for everyone.');
  const text = 'Today we we build useful tools';
  const stable = guide.update(event(text, { state: 'stable', stableText: text }));
  assert.equal(stable.issues[0].kind, 'insertion');
  assert.equal(stable.issues[0].provisional, true);
  const final = guide.update(event(`${text} for everyone`, { revision: 2 }));
  assert.equal(final.issues.length, 1);
  assert.equal(final.issues[0].provisional, false);
  assert.equal(final.issues[0].evidenceState, 'final');
  assert.equal(guide.snapshots().length, 1);
});

test('higher final correction removes stale differences and old time associations', () => {
  const guide = new ScriptGuide('Today we build useful tools for everyone.');
  guide.update(event('Today we build reliable tools for everyone.'));
  const corrected = guide.update(
    event('Today we build useful tools for everyone.', { revision: 2, words: [] }),
  );
  assert.equal(guide.snapshots().length, 1);
  assert.deepEqual(corrected.issues, []);
  assert.ok(corrected.mappings.every((mapping) => mapping.audio.start === null));
});

test('word starts, missing times and segment-only capture times retain their true granularity', () => {
  const text = 'Today we build useful tools for everyone.';
  const guide = new ScriptGuide(text);
  const input = event(text);
  input.words[2].start = null;
  input.words[2].end = 1.0;
  const result = guide.update(input);
  assert.equal(result.mappings[0].audio.start, 0);
  assert.equal(result.mappings[0].audio.end, null);
  assert.equal(result.mappings[0].audio.granularity, 'word-start');
  assert.equal(result.mappings[0].audio.source, 'zipformer-token-start');
  assert.equal(result.mappings[2].audio.start, null);
  assert.equal(result.mappings[2].audio.end, 1.0);
  assert.equal(result.mappings[2].audio.granularity, 'word-end');
  assert.equal(result.mappings[2].audio.missing, true);
  const captured = new ScriptGuide(text).update(
    event(text, { words: [], timingSource: 'capture-segment' }),
  );
  assert.equal(captured.segmentAudio.start, 0);
  assert.equal(captured.segmentAudio.end, 6);
  assert.equal(captured.segmentAudio.granularity, 'segment');
  assert.ok(
    captured.mappings.every(
      (mapping) => mapping.audio.start === null && mapping.audio.end === null,
    ),
  );
  const arrival = new ScriptGuide(text).update(
    event(text, { words: [], timingSource: 'browser-result-arrival' }),
  );
  assert.equal(arrival.segmentAudio.start, null);
  assert.equal(arrival.segmentAudio.end, null);
  assert.equal(arrival.segmentAudio.source, 'unavailable');
  const arrivalWords = new ScriptGuide(text).update(
    event(text, { timingSource: 'browser-result-arrival' }),
  );
  assert.ok(
    arrivalWords.mappings.every(
      (mapping) => mapping.audio.start === null && mapping.audio.end === null,
    ),
  );
});

test('normalization spanning several ASR words preserves all provided starts without invented ends', () => {
  const text = 'Today we invite twenty five friends.';
  const result = new ScriptGuide('Today we invite 25 friends.').update(event(text));
  const number = result.mappings.find((mapping) => mapping.script.text === '25');
  assert.equal(number.transcript.text, 'twenty five');
  assert.equal(number.timings.length, 2);
  assert.equal(number.timings[0].text, 'twenty');
  assert.equal(number.timings[1].text, 'five');
  assert.equal(number.audio.end, null);
  assert.equal(number.audio.granularity, 'word-records');
  const mismatch = new ScriptGuide(text).update(
    event(text, { words: [{ text: 'different', start: 1, end: 2 }] }),
  );
  assert.ok(
    mismatch.mappings.every(
      (mapping) => mapping.audio.start === null && mapping.audio.end === null,
    ),
  );
});

test('punctuation on supplied word records does not lose known word times', () => {
  const text = 'Today, we explain the U.S. findings.';
  const result = new ScriptGuide(text).update(event(text));
  assert.equal(result.mappings[0].audio.start, 0);
  assert.equal(result.mappings.find((mapping) => mapping.script.text === 'U.S.').audio.start, 1.2);
  assert.equal(result.mappings.at(-1).audio.start, 1.5);
  assert.ok(result.mappings.every((mapping) => mapping.audio.end === null));
});

test('script differences remain pending notes, not a semantic or pronunciation verdict', () => {
  const guide = new ScriptGuide('Today we build useful tools for everyone.');
  const result = guide.update(event('Today we build reliable tools for everyone.'));
  assert.equal(result.issues[0].severity, 'note');
  assert.match(result.issues[0].message, /不代表口误或发音错误/);
  assert.equal(
    new ScriptGuide('').update(event('Today we practice public speaking.')).status,
    'disabled',
  );
});

test('legacy compare and preview remain compatible and preview does not move cursor', () => {
  const guide = new ScriptGuide(
    'Today we write readable code for everyone. Then we test the application carefully.',
  );
  assert.equal(guide.preview('Today we write reliable code for everyone.')[0].expected, 'readable');
  assert.equal(guide.cursor, 0);
  assert.equal(guide.compare('Today we write reliable code for everyone.')[0].expected, 'readable');
  assert.equal(guide.compare('Then we test this application carefully.')[0].expected, 'the');
  assert.deepEqual(
    new ScriptGuide('我们今天练习公共演讲', 'chinese')
      .compare('我们今天练习公开演讲')
      .map((issue) => issue.expected),
    ['共'],
  );
});
