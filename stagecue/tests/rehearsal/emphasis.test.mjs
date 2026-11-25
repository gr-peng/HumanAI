import test from 'node:test';
import assert from 'node:assert/strict';
import { EmphasisCoach } from '../../rehearsal/emphasis.mjs';
const text = 'Today we bring clean water to every home.';
const service = { configured: true, model: 'deepseek-flash', promptVersion: 'script-emphasis-v4' };
const result = (version) => ({
  ...service,
  complete: true,
  scriptVersion: version,
  sentences: [{ id: 'p1s1', paragraphId: 'p1', start: 0, end: text.length, text }],
  suggestions: [
    {
      id: 'focus-1',
      kind: 'stress',
      sentenceId: 'p1s1',
      script: { start: 15, end: 26, text: 'clean water' },
      reason: '主题',
      delivery: '稍慢',
    },
  ],
});
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
};
const tick = () => new Promise((r) => setImmediate(r));

test('empty and oversized scripts do not send; unconfigured and failed services preserve original', async () => {
  const coach = new EmphasisCoach();
  const unexpected = () => {
    throw Error('unexpected fetch');
  };
  await coach.request(unexpected);
  assert.equal(coach.status, 'no-script');
  coach.reset('x'.repeat(15001));
  await coach.request(unexpected);
  assert.equal(coach.status, 'input');
  assert.equal(coach.text.length, 15001);
  coach.reset(text);
  await coach.request(async () => Response.json({ ...service, configured: false }));
  assert.equal(coach.status, 'unconfigured');
  assert.equal(coach.text, text);
  coach.reset(text);
  await coach.request(async () => {
    throw Error('offline');
  });
  assert.equal(coach.status, 'unavailable');
  assert.equal(coach.result, null);
});
test('only script text and version are sent; repeated preparation reuses the completed result', async () => {
  const coach = new EmphasisCoach();
  coach.reset(text);
  let calls = 0;
  const fetcher = async (url, options) => {
    calls++;
    if (url.endsWith('/status')) return Response.json(service);
    assert.deepEqual(JSON.parse(options.body), { text, scriptVersion: coach.version });
    return Response.json(result(coach.version));
  };
  await coach.request(fetcher);
  const complete = coach.result;
  coach.reset(text);
  await coach.request(fetcher);
  assert.equal(calls, 3, 'reimport checks the service version but reuses matching suggestions');
  assert.equal(coach.result.promptVersion, complete.promptVersion);
  assert.equal(coach.result.suggestions[0].script.text, complete.suggestions[0].script.text);
  assert.notEqual(
    coach.result.scriptVersion,
    complete.scriptVersion,
    'old round snapshot stays separate',
  );
  const report = coach.report();
  assert.equal(report.scope, 'script-only');
  assert.deepEqual(report.sentences, complete.sentences);
  assert.equal(report.suggestions[0].kind, 'stress');
  for (const field of ['checks', 'summaries', 'alignmentEpoch', 'rule'])
    assert.equal(field in report, false);
});
test('same-text preparation while loading does not cancel or duplicate the request', async () => {
  const coach = new EmphasisCoach();
  coach.reset(text);
  const wait = deferred();
  let signal,
    posts = 0;
  const pending = coach.request(async (url, options) => {
    if (url.endsWith('/status')) return Response.json(service);
    signal = options.signal;
    posts++;
    return wait.promise;
  });
  await tick();
  coach.reset(text);
  await coach.request(() => {
    throw Error('duplicate');
  });
  assert.equal(signal.aborted, false);
  assert.equal(posts, 1);
  wait.resolve(Response.json(result(coach.version)));
  await pending;
  assert.equal(coach.status, 'complete');
});
test('replacement and removal abort old work; late success or failure cannot replace the new script', async () => {
  for (const late of [
    Response.json(result(2)),
    Response.json({ error: 'old failure' }, { status: 503 }),
  ]) {
    const coach = new EmphasisCoach();
    coach.reset(text);
    const wait = deferred();
    let signal;
    const pending = coach.request(async (url, options) => {
      if (url.endsWith('/status')) return Response.json(service);
      signal = options.signal;
      return wait.promise;
    });
    await tick();
    coach.reset('New script.');
    assert.equal(signal.aborted, true);
    await coach.request(async (url) =>
      Response.json(url.endsWith('/status') ? service : result(coach.version)),
    );
    const current = coach.result;
    wait.resolve(late);
    await pending;
    assert.equal(coach.text, 'New script.');
    assert.equal(coach.result, current);
    assert.equal(coach.status, 'complete');
    coach.reset('');
    assert.equal(coach.result, null);
    assert.equal(coach.status, 'no-script');
  }
});
test('a delayed service-status response cannot revive a cancelled script', async () => {
  const coach = new EmphasisCoach();
  coach.reset(text);
  const wait = deferred();
  const pending = coach.request(() => wait.promise);
  coach.reset('');
  wait.resolve(Response.json(service));
  await pending;
  assert.equal(coach.status, 'no-script');
});
test('cache is matched by full text, model and prompt version', async () => {
  const coach = new EmphasisCoach();
  coach.reset(text);
  await coach.request(async (url) =>
    Response.json(url.endsWith('/status') ? service : result(coach.version)),
  );
  coach.reset('Different.');
  coach.reset(text);
  await coach.request(async (url) => {
    assert.ok(url.endsWith('/status'));
    return Response.json(service);
  });
  assert.equal(coach.status, 'complete');
  coach.reset('Different.');
  coach.reset(text);
  let posts = 0;
  await coach.request(async (url) => {
    if (url.endsWith('/status')) return Response.json({ ...service, promptVersion: 'new-version' });
    posts++;
    return Response.json({ ...result(coach.version), promptVersion: 'new-version' });
  });
  assert.equal(posts, 1);
});

test('reimporting the completed current script refreshes an outdated prompt without changing the old report', async () => {
  const coach = new EmphasisCoach();
  coach.reset(text);
  await coach.request(async (url) =>
    Response.json(url.endsWith('/status') ? service : result(coach.version)),
  );
  const oldReport = coach.report();
  coach.reset(text);
  assert.equal(coach.result, null, 'old-version highlights wait for validation');
  let posts = 0;
  await coach.request(async (url) => {
    if (url.endsWith('/status')) return Response.json({ ...service, promptVersion: 'next-prompt' });
    posts++;
    return Response.json({ ...result(coach.version), promptVersion: 'next-prompt' });
  });
  assert.equal(posts, 1);
  assert.equal(coach.result.promptVersion, 'next-prompt');
  assert.equal(oldReport.promptVersion, service.promptVersion);
  assert.notEqual(oldReport.scriptVersion, coach.report().scriptVersion);
});
test('truncation and incomplete or mismatched versions never publish partial suggestions', async () => {
  for (const value of [
    { code: 'incomplete', error: '输出截断' },
    { ...result(99) },
    { ...result(2), complete: false },
    { ...result(2), sentences: undefined },
  ]) {
    const coach = new EmphasisCoach();
    coach.reset(text);
    await coach.request(async (url) =>
      url.endsWith('/status')
        ? Response.json(service)
        : Response.json(value, { status: value.code ? 502 : 200 }),
    );
    assert.equal(coach.result, null);
    assert.equal(coach.text, text);
    assert.equal(coach.report().complete, false);
  }
});
