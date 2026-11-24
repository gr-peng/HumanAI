import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../../server.mjs';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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
    const acoustics = await fetch(base + '/rehearsal/acoustics.mjs');
    assert.equal(acoustics.status, 200);
    assert.match(await acoustics.text(), /class AcousticCoach/);
    for (const path of ['/server.mjs', '/setup_models.py', '/.env.local', '/..%2fREADME.md'])
      assert.equal((await fetch(base + path)).status, 404);
    assert.equal((await fetch(base, { method: 'POST' })).status, 405);
    assert.deepEqual((await (await fetch(base + '/api/status')).json()).missing, []);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('an occupied CLI port exits without starting the recognition process', async () => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const result = await new Promise((resolve) =>
      execFile(
        process.execPath,
        [fileURLToPath(new URL('../../server.mjs', import.meta.url))],
        {
          windowsHide: true,
          timeout: 5000,
          env: {
            ...process.env,
            STAGECUE_PORT: String(server.address().port),
            STAGECUE_PYTHON: '__must_not_start_for_an_occupied_port__',
          },
        },
        (error, stdout, stderr) => resolve({ error, stdout, stderr }),
      ),
    );
    assert.equal(result.error?.code, 1);
    assert.equal(result.error?.killed, false);
    assert.match(result.stderr, /EADDRINUSE/);
    assert.doesNotMatch(result.stderr, /English captions/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
