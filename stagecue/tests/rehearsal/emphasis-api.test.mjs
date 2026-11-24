import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../../server.mjs';
import {
  paragraphs,
  outputBudget,
  validateSuggestions,
  suggestEmphasis,
} from '../../rehearsal/server/emphasis.mjs';
const item = (quote, context = quote) => ({
  quote,
  context,
  reason: '核心概念',
  delivery: '可以稍慢，也可突出别处',
  methods: ['pitch', 'pause'],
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

test('quotes use original UTF16 offsets, repeated phrases need unique exact context', () => {
  const text = '😀 clean water today, clean water tomorrow.\r\n\r\n  A better future. ';
  const p = paragraphs(text);
  const result = validateSuggestions(
    {
      paragraphs: [
        {
          paragraphId: 'p1',
          suggestions: [
            item('clean water'),
            item('clean water', 'clean water tomorrow'),
            item('clean water', 'clean water tomorrow'),
            item('invented'),
          ],
        },
        {
          paragraphId: 'p2',
          suggestions: [item('better future', 'invented context'), item('better future')],
        },
      ],
    },
    text,
    2,
  );
  assert.equal(result.rejected, 4);
  assert.equal(result.suggestions.length, 2);
  for (const s of result.suggestions)
    assert.equal(text.slice(s.script.start, s.script.end), s.script.text);
  assert.equal(p[1].text, 'A better future.');
});
test('no suggestion quota: 6, 12, 40 and 80 paragraphs retain the final suggestion', () => {
  for (const count of [6, 12, 40, 80]) {
    const text = Array.from(
      { length: count },
      (_, i) => `Topic ${i}: support reliable access for our community.`,
    ).join('\n');
    const result = validateSuggestions(
      {
        paragraphs: paragraphs(text).map((p) => ({
          paragraphId: p.id,
          suggestions: [item(p.text)],
        })),
      },
      text,
      1,
    );
    assert.equal(result.suggestions.length, count);
    assert.equal(result.suggestions.at(-1).script.end, text.length);
    assert.ok(outputBudget(text) >= 2048 && outputBudget(text) <= 16384);
  }
});
test('missing, duplicate, reordered paragraphs and invalid JSON cannot publish partial success', async () => {
  const text = 'First topic.\nSecond topic.';
  for (const groups of [
    [],
    [{ paragraphId: 'p1', suggestions: [] }],
    [
      { paragraphId: 'p1', suggestions: [] },
      { paragraphId: 'p1', suggestions: [] },
    ],
  ])
    assert.throws(() => validateSuggestions({ paragraphs: groups }, text, 1), {
      code: 'incomplete',
    });
  await assert.rejects(
    suggestEmphasis(text, 1, { key: 'fake', fetchImpl: async () => new Response('bad json') }),
    { code: 'incomplete' },
  );
});
test('outgoing request contains only paragraphs and prompt, fixed flash model, no identifiers or sensor data', async () => {
  let payload;
  const result = await suggestEmphasis('A better future.', 99, {
    key: 'fake-key',
    fetchImpl: async (url, request) => {
      assert.equal(url, 'https://api.deepseek.com/responses');
      payload = JSON.parse(request.body);
      assert.equal(request.headers.Authorization, 'Bearer fake-key');
      return response({
        paragraphs: [{ paragraphId: 'p1', suggestions: [item('better future')] }],
      });
    },
  });
  assert.equal(payload.model, 'deepseek-flash');
  assert.deepEqual(JSON.parse(payload.input), {
    paragraphs: [{ paragraphId: 'p1', text: 'A better future.' }],
  });
  assert.ok(!JSON.stringify(payload).includes('fake-key'));
  assert.equal(result.scriptVersion, 99);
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
      promptVersion: 'script-emphasis-v2',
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
