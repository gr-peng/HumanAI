import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../../server.mjs';

test('static server exposes only app files, uses local-only media policy and blocks mutation', async () => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const home = await fetch(base);
    assert.equal(home.status, 200);
    assert.match(await home.text(), /StageCue/);
    assert.equal(home.headers.get('permissions-policy'), 'camera=(self), microphone=(self)');
    assert.match(home.headers.get('content-security-policy'), /connect-src 'self'/);
    for (const path of ['/server.mjs', '/setup_models.py', '/.env.local', '/..%2fREADME.md'])
      assert.equal((await fetch(base + path)).status, 404);
    assert.equal((await fetch(base, { method: 'POST' })).status, 405);
    assert.deepEqual((await (await fetch(base + '/api/status')).json()).missing, []);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
