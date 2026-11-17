import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createSpeechApi } from '../../rehearsal/server/speech.mjs';

const pcm = (samples = 1600) => Buffer.alloc(samples * 4).toString('base64');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fixture(run, mode = 'normal', options = {}) {
  const api = createSpeechApi(
    {},
    {
      command: process.execPath,
      args: [fileURLToPath(new URL('./fixtures/speech-worker.mjs', import.meta.url)), mode],
      ...options,
    },
  );
  const server = http.createServer(async (req, res) => {
    if (!(await api(req, res, new URL(req.url, 'http://localhost')))) res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const status = () => fetch(`${base}/api/rehearsal/speech/status`).then((r) => r.json());
  let initial;
  const post = async (action, data, headers = {}, signal) => {
    const response = await fetch(`${base}/api/rehearsal/speech/${action}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: base,
        'x-stagecue-speech-token': initial.token,
        ...headers,
      },
      body: JSON.stringify(data),
      signal,
    });
    return { status: response.status, ...(await response.json()) };
  };
  try {
    initial = await status();
    assert.equal(initial.state, 'loading');
    await run({ api, base, post, status, token: initial.token });
  } finally {
    await api.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('real IPC warms once and returns revision events for sequential audio and finish', async () => {
  await fixture(async ({ api, post, status }) => {
    const ready = await api.warmup();
    assert.equal(await api.warmup(), ready);
    assert.equal((await status()).state, 'ready');
    const sessionId = randomUUID();
    assert.deepEqual(await post('start', { sessionId, audioOrigin: 1.25 }), {
      status: 200,
      sessionId,
      events: [],
    });
    const first = await post('audio', { sessionId, startSample: 0, audio: pcm() });
    assert.equal(first.status, 200);
    assert.equal(first.events[0].state, 'partial');
    const final = await post('finish', { sessionId });
    assert.equal(final.status, 200);
    assert.equal(final.events[0].revision, 2);
    assert.equal((await post('audio', { sessionId, startSample: 1600, audio: pcm() })).status, 409);
  });
});

test('mutation requires its own token and same Origin; input bounds preserve session', async () => {
  await fixture(async ({ api, post }) => {
    await api.warmup();
    const sessionId = randomUUID();
    assert.equal(
      (await post('start', { sessionId, audioOrigin: 0 }, { Origin: 'https://elsewhere.test' }))
        .status,
      403,
    );
    assert.equal(
      (
        await post(
          'start',
          { sessionId, audioOrigin: 0 },
          { 'x-stagecue-speech-token': 'repair-token' },
        )
      ).status,
      403,
    );
    assert.equal((await post('start', { sessionId: 'bad', audioOrigin: 0 })).status, 400);
    assert.equal((await post('start', { sessionId, audioOrigin: -1 })).status, 400);
    assert.equal((await post('start', { sessionId, audioOrigin: 0 })).status, 200);
    assert.equal((await post('audio', { sessionId, startSample: 10, audio: pcm() })).status, 400);
    assert.equal(
      (await post('audio', { sessionId, startSample: 0, audio: pcm(16001) })).status,
      400,
    );
    assert.equal((await post('audio', { sessionId, startSample: 0, audio: '??==' })).status, 400);
    const nan = Buffer.alloc(4);
    nan.writeFloatLE(NaN);
    assert.equal(
      (await post('audio', { sessionId, startSample: 0, audio: nan.toString('base64') })).status,
      400,
    );
    assert.equal(
      (await post('audio', { sessionId, startSample: 0, audio: 'A'.repeat(270000) })).status,
      413,
    );
    assert.equal((await post('audio', { sessionId, startSample: 0, audio: pcm() })).status, 200);
  });
});

test('session count and overlapping audio are bounded', async () => {
  await fixture(async ({ api, post }) => {
    await api.warmup();
    const sessionIds = Array.from({ length: 4 }, () => randomUUID());
    for (const sessionId of sessionIds)
      assert.equal((await post('start', { sessionId, audioOrigin: 0 })).status, 200);
    assert.equal((await post('start', { sessionId: randomUUID(), audioOrigin: 0 })).status, 429);
    const sessionId = sessionIds[0];
    const first = post('audio', { sessionId, startSample: 0, audio: pcm() });
    await delay(20);
    const overlap = await post('audio', { sessionId, startSample: 0, audio: pcm() });
    assert.equal(overlap.status, 409);
    assert.equal((await first).status, 200);
  }, 'slow-audio');
});

test('chunked body limits respond without accepting oversized audio', async () => {
  await fixture(async ({ api, base, token }) => {
    await api.warmup();
    const response = await new Promise((resolve, reject) => {
      const req = http.request(
        `${base}/api/rehearsal/speech/audio`,
        {
          method: 'POST',
          headers: { Origin: base, 'x-stagecue-speech-token': token },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        },
      );
      req.on('error', reject);
      req.write('A'.repeat(150000));
      req.end('A'.repeat(150000));
    });
    assert.equal(response, 413);
  });
});

test('cancelled requests still count toward the bounded IPC queue', async () => {
  await fixture(async ({ api, post }) => {
    await api.warmup();
    const sessionId = randomUUID();
    await post('start', { sessionId, audioOrigin: 0 });
    const blocked = post('audio', { sessionId, startSample: 0, audio: pcm() });
    await delay(15);
    const starts = [];
    for (let i = 0; i < 6; i++) {
      const next = randomUUID();
      starts.push(post('start', { sessionId: next, audioOrigin: 0 }));
      await delay(5);
      await post('cancel', { sessionId: next });
    }
    const responses = await Promise.all(starts);
    assert.ok(responses.some((result) => result.status === 429));
    assert.ok(responses.every((result) => [409, 429].includes(result.status)));
    await api.close();
    assert.equal((await blocked).status, 503);
  }, 'hang-audio');
});

test('cancel isolates pending results immediately and another round receives only its own events', async () => {
  await fixture(async ({ api, post }) => {
    await api.warmup();
    const old = randomUUID();
    await post('start', { sessionId: old, audioOrigin: 0 });
    const pending = post('audio', { sessionId: old, startSample: 0, audio: pcm() });
    await delay(20);
    assert.equal((await post('cancel', { sessionId: old })).status, 200);
    assert.equal((await pending).status, 409);
    assert.equal((await post('start', { sessionId: old, audioOrigin: 0 })).status, 409);
    const next = randomUUID();
    assert.equal((await post('start', { sessionId: next, audioOrigin: 2 })).status, 200);
    const result = await post('audio', { sessionId: next, startSample: 0, audio: pcm() });
    assert.equal(result.sessionId, next);
    assert.equal(result.events[0].resultId, `${next}:0`);
  }, 'slow-audio');
});

test('idle and disconnected sessions are released', async () => {
  await fixture(
    async ({ api, post }) => {
      await api.warmup();
      const sessionId = randomUUID();
      await post('start', { sessionId, audioOrigin: 0 });
      await delay(140);
      assert.equal((await post('finish', { sessionId })).status, 409);
      const next = randomUUID();
      await post('start', { sessionId: next, audioOrigin: 0 });
      const controller = new AbortController();
      const unfinished = post(
        'audio',
        { sessionId: next, startSample: 0, audio: pcm() },
        {},
        controller.signal,
      );
      const rejection = assert.rejects(unfinished, { name: 'AbortError' });
      await delay(20);
      controller.abort();
      await rejection;
      await delay(20);
      assert.equal((await post('finish', { sessionId: next })).status, 409);
    },
    'slow-audio',
    { idleMs: 60 },
  );
});

test('worker exit rejects pending audio and reports error without restarting', async () => {
  await fixture(async ({ api, post, status }) => {
    await api.warmup();
    const sessionId = randomUUID();
    await post('start', { sessionId, audioOrigin: 0 });
    assert.equal((await post('audio', { sessionId, startSample: 0, audio: pcm() })).status, 503);
    assert.equal((await status()).state, 'error');
    assert.equal((await post('start', { sessionId: randomUUID(), audioOrigin: 0 })).status, 503);
  }, 'exit-audio');
});

test('missing model is reported as service error and process timeout rejects work', async () => {
  await fixture(async ({ api, status }) => {
    await assert.rejects(api.warmup(), /fixture missing model/);
    assert.equal((await status()).state, 'error');
  }, 'startup-error');
  await fixture(async ({ api, status }) => {
    await assert.rejects(api.warmup(), /无效消息/);
    assert.equal((await status()).state, 'error', 'invalid IPC must not terminate the HTTP server');
  }, 'null-startup');
  await fixture(
    async ({ api, post, status }) => {
      await api.warmup();
      const sessionId = randomUUID();
      await post('start', { sessionId, audioOrigin: 0 });
      assert.equal((await post('audio', { sessionId, startSample: 0, audio: pcm() })).status, 503);
      assert.equal((await status()).state, 'error');
    },
    'hang-audio',
    { requestTimeoutMs: 60 },
  );
});

test('close rejects work, reaps its process, and never loads an unused instance', async () => {
  await fixture(async ({ api, post }) => {
    const ready = await api.warmup();
    const pid = Number(ready.engine.slice('fixture-'.length));
    const sessionId = randomUUID();
    await post('start', { sessionId, audioOrigin: 0 });
    const pending = post('audio', { sessionId, startSample: 0, audio: pcm() });
    await delay(20);
    await api.close();
    assert.equal((await pending).status, 503);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  }, 'slow-audio');
  const unused = createSpeechApi({}, { command: 'this-command-does-not-exist' });
  await unused.close();
  await assert.rejects(unused.warmup(), /已关闭/);
});
