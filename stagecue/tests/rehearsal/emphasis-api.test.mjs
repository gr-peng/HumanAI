import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../../server.mjs';
import {
  paragraphs,
  sentences,
  outputBudget,
  validateSuggestions,
  suggestEmphasis,
} from '../../rehearsal/server/emphasis.mjs';
const item = (quote, context = quote) => ({
  kind: 'stress',
  quote,
  context,
  reason: '核心概念',
  delivery: '可以稍慢，也可突出别处',
});
const response = (value) =>
  new Response(
    JSON.stringify({
      status: 'completed',
      output: [
        {
          type: 'message',
          status: 'completed',
          content: [{ type: 'output_text', text: JSON.stringify(value) }],
        },
      ],
    }),
  );

test('sentence spans preserve UTF16, paragraphs, titles, initials, decimals, quotes and stage notes', () => {
  const text =
    '  😀 Dr. Smith and J. Brown read 3.14 in the U.S. today. Next question: Why?\r\n\r\n（点）Use image I. The attacker adds delta.\nHe said, "Wait. Come back." Then left.';
  const rows = sentences(text);
  assert.deepEqual(
    rows.map((s) => s.text),
    [
      '😀 Dr. Smith and J. Brown read 3.14 in the U.S. today.',
      'Next question: Why?',
      '（点）Use image I.',
      'The attacker adds delta.',
      'He said, "Wait.',
      'Come back."',
      'Then left.',
    ],
  );
  assert.deepEqual(
    rows.map((s) => s.id),
    ['p1s1', 'p1s2', 'p2s1', 'p2s2', 'p3s1', 'p3s2', 'p3s3'],
  );
  for (const row of rows) assert.equal(text.slice(row.start, row.end), row.text);
  assert.equal(paragraphs(text)[1].text, '（点）Use image I. The attacker adds delta.');
});

const sentenceAdvice = (kind) => ({ ...item(''), kind, context: '' });
const groups = (text, choose = () => []) => ({
  sentences: sentences(text).map((s) => ({ sentenceId: s.id, suggestions: choose(s) })),
});

test('word and sentence advice coexist; exact context disambiguates repeated quotes without invented offsets', () => {
  const text = '😀 clean water today, clean water tomorrow.\r\n\r\n  A better future. ';
  const result = validateSuggestions(
    groups(text, (s) =>
      s.paragraphId === 'p1'
        ? [
            item('clean water'),
            item('clean water', 'clean water tomorrow'),
            item('clean water', 'clean water tomorrow'),
            item('invented'),
            sentenceAdvice('rhythm'),
            sentenceAdvice('intonation'),
          ]
        : [item('better future', 'invented context'), item('better future')],
    ),
    text,
    2,
  );
  assert.equal(result.rejected, 4);
  assert.equal(result.suggestions.length, 4);
  assert.equal(result.sentences.length, 2);
  for (const s of result.suggestions)
    assert.equal(text.slice(s.script.start, s.script.end), s.script.text);
  const shared = result.suggestions.filter((s) => s.sentenceId === 'p1s1');
  assert.deepEqual(new Set(shared.map((s) => s.kind)), new Set(['stress', 'rhythm', 'intonation']));
  const whole = shared.find((s) => s.kind === 'rhythm');
  const word = shared.find((s) => s.kind === 'stress');
  assert.ok(whole.script.start < word.script.start && whole.script.end > word.script.end);
});

test('invalid kinds, cross-sentence quotes and duplicate sentence advice are rejected, empty rows remain valid', () => {
  const text = 'First point. Second point.';
  const result = validateSuggestions(
    groups(text, (s) =>
      s.id === 'p1s1'
        ? [
            item('point. Second point.'),
            { ...item('point'), kind: 'performance-score' },
            item('First'),
            item('First point'),
            sentenceAdvice('rhythm'),
            sentenceAdvice('rhythm'),
            { ...sentenceAdvice('intonation'), quote: 'First point.' },
            { ...item('point'), reason: ' ' },
          ]
        : [],
    ),
    text,
    1,
  );
  assert.equal(result.rejected, 6);
  assert.equal(result.suggestions.length, 2);
  assert.equal(result.sentences.length, 2);
  assert.equal(validateSuggestions(groups(text), text, 1).suggestions.length, 0);
});

test('no suggestion quota: 6, 12, 40 and 80 sentences preserve advice in the last sentence', () => {
  for (const count of [6, 12, 40, 80]) {
    const text = Array.from(
      { length: count },
      (_, i) => `Topic ${i}: support reliable access for our community.`,
    ).join(' ');
    const result = validateSuggestions(
      groups(text, () => [item('reliable access'), sentenceAdvice('rhythm')]),
      text,
      1,
    );
    assert.equal(result.suggestions.length, 2 * count);
    assert.equal(result.sentences.length, count);
    assert.equal(result.sentences.at(-1).end, text.length);
    assert.equal(
      result.suggestions.filter((s) => s.sentenceId === result.sentences.at(-1).id).length,
      2,
    );
    assert.ok(outputBudget(text) >= 2048 && outputBudget(text) <= 24576);
  }
  assert.ok(
    outputBudget('One point. '.repeat(53)) > outputBudget('One point '.repeat(53)),
    'sentence-rich text receives more output budget',
  );
  assert.equal(
    outputBudget('Each trial tests a specific local action and reports its outcome. '.repeat(180)),
    24576,
    'long dense scripts have a bounded output budget without a suggestion quota',
  );
});

test('missing, duplicate, unknown or reordered sentences cannot publish partial success even inside one paragraph', async () => {
  const text = 'First point. Second point.\nThird point.';
  const rows = groups(text).sentences;
  for (const candidate of [
    [],
    rows.slice(1),
    [rows[0], rows[0], rows[2]],
    [rows[1], rows[0], rows[2]],
    [rows[0], rows[1], { sentenceId: 'unknown', suggestions: [] }],
    [rows[0], { sentenceId: 'p1s2', suggestions: null }, rows[2]],
  ]) {
    assert.throws(() => validateSuggestions({ sentences: candidate }, text, 1), {
      code: 'incomplete',
    });
  }
  await assert.rejects(
    suggestEmphasis(text, 1, { key: 'fake', fetchImpl: async () => new Response('bad json') }),
    { code: 'incomplete' },
  );
});

test('outgoing request includes only original sentence text and structural IDs, fixed model, no capture data or identifiers', async () => {
  let payload;
  const text = 'A better future. A clearer plan.';
  const result = await suggestEmphasis(text, 99, {
    key: 'fake-key',
    fetchImpl: async (url, request) => {
      assert.equal(url, 'https://api.deepseek.com/responses');
      assert.equal(request.headers.Authorization, 'Bearer fake-key');
      payload = JSON.parse(request.body);
      return response(groups(text, (s) => (s.id === 'p1s1' ? [item('better future')] : [])));
    },
  });
  assert.equal(payload.model, 'deepseek-flash');
  assert.deepEqual(JSON.parse(payload.input), {
    paragraphs: [
      {
        paragraphId: 'p1',
        sentences: [
          { sentenceId: 'p1s1', text: 'A better future.' },
          { sentenceId: 'p1s2', text: 'A clearer plan.' },
        ],
      },
    ],
  });
  assert.ok(!JSON.stringify(payload).includes('fake-key'));
  assert.equal(result.scriptVersion, 99);
  assert.equal(result.sentences.length, 2);
});

test('truncated response, overlarge output, auth, timeout and cancellation are distinct, with one request', async () => {
  for (const fetchImpl of [
    async () =>
      new Response(
        JSON.stringify({
          status: 'incomplete',
          incomplete_details: { reason: 'max_output_tokens' },
        }),
      ),
    async () => new Response('x'.repeat(1024 * 1024 + 1)),
  ])
    await assert.rejects(suggestEmphasis('A complete script.', 1, { key: 'fake', fetchImpl }), {
      code: 'incomplete',
    });
  await assert.rejects(
    suggestEmphasis('A complete script.', 1, {
      key: 'fake',
      fetchImpl: async () => new Response('do not echo', { status: 401 }),
    }),
    { code: 'auth' },
  );
  let calls = 0;
  const slow = async (_, { signal }) => {
    calls++;
    await new Promise((resolve, reject) => {
      const keepAlive = setTimeout(resolve, 1000);
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(keepAlive);
          reject(signal.reason);
        },
        { once: true },
      );
    });
  };
  await assert.rejects(
    suggestEmphasis('A complete script.', 1, { key: 'fake', fetchImpl: slow, timeoutMs: 10 }),
    { code: 'timeout' },
  );
  assert.equal(calls, 1);
  const c = new AbortController();
  const promise = suggestEmphasis('A complete script.', 1, {
    key: 'fake',
    fetchImpl: slow,
    signal: c.signal,
  });
  c.abort();
  await assert.rejects(promise, { code: 'cancelled' });
});
test('API status has no secret; Origin, input, private files and missing config boundaries hold', async () => {
  let calls = 0;
  const server = createServer({
    emphasis: {
      key: '',
      fetchImpl: async () => {
        calls++;
      },
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.deepEqual(await (await fetch(base + '/api/rehearsal/emphasis/status')).json(), {
      configured: false,
      model: 'deepseek-flash',
      promptVersion: 'script-emphasis-v4',
    });
    const post = (body, origin = base) =>
      fetch(base + '/api/rehearsal/emphasis', {
        method: 'POST',
        headers: { Origin: origin },
        body: JSON.stringify(body),
      });
    assert.equal(
      (await post({ text: 'Hello everyone.', scriptVersion: 1 }, 'http://elsewhere')).status,
      403,
    );
    assert.equal(
      (await post({ text: 'Hello everyone.', scriptVersion: 1, transcript: 'private' })).status,
      400,
    );
    assert.equal((await post({ text: 'x'.repeat(15001), scriptVersion: 1 })).status, 400);
    for (const text of [null, 12, {}, ''])
      assert.equal((await post({ text, scriptVersion: 1 })).status, 400);
    assert.equal(
      (await (await post({ text: 'Hello everyone.', scriptVersion: 1 })).json()).code,
      'unconfigured',
    );
    for (const route of ['/.env', '/.env.example', '/rehearsal/server/emphasis.mjs'])
      assert.equal((await fetch(base + route)).status, 404);
    assert.equal((await fetch(base + '/rehearsal/emphasis.mjs')).status, 200);
    assert.equal(calls, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
