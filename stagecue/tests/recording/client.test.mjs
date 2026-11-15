import test from 'node:test';
import assert from 'node:assert/strict';
import { createRepairClient } from '../../recording/browser/api.mjs';

test('recording transport preserves JSON, binary uploads, and the current cancellation signal', async (t) => {
  let token = 'first-token';
  let controller = new AbortController();
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (path, options) => {
    requests.push({ path, ...options });
    return Response.json({ ok: true });
  });
  const api = createRepairClient({
    getToken: () => token,
    getSignal: () => controller.signal,
  });

  assert.deepEqual(await api('/api/repair/config'), { ok: true });
  assert.deepEqual(requests[0].headers, {});
  assert.equal(requests[0].signal, controller.signal);

  token = 'next-token';
  controller = new AbortController();
  const body = { segments: [], poses: [], cuts: [] };
  await api('/api/repair/jobs/example/render', 'POST', body);
  assert.deepEqual(requests[1].headers, {
    'x-stagecue-token': token,
    'Content-Type': 'application/json',
  });
  assert.equal(requests[1].body, JSON.stringify(body));
  assert.equal(requests[1].signal, controller.signal);

  const video = new Blob(['video'], { type: 'video/webm' });
  await api('/api/repair/jobs', 'POST', video);
  assert.equal(requests[2].body, video);
  assert.deepEqual(requests[2].headers, { 'x-stagecue-token': token });
});

test('recording transport keeps server errors and aborts visible to the session', async (t) => {
  const api = createRepairClient({ getToken: () => 'token', getSignal: () => undefined });
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ error: '片段尚未准备好' }, { status: 409 }),
  );
  await assert.rejects(api('/api/repair/jobs/example/render', 'POST', {}), /片段尚未准备好/);

  const cancelled = new DOMException('已取消', 'AbortError');
  globalThis.fetch.mock.mockImplementation(async () => {
    throw cancelled;
  });
  await assert.rejects(api('/api/repair/jobs/example'), (error) => error === cancelled);
});
