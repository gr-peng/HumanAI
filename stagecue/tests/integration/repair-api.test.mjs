import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createServer } from '../../server.mjs';

test('repair API requires same-origin token, handles real media and byte ranges, and deletes only its own copy', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'humanai-repair-test-'));
  const sample = path.join(folder, 'sample.mp4');
  execFileSync(process.env.STAGECUE_FFMPEG || 'ffmpeg', [
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=c=blue:s=320x240:r=25',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=48000',
    '-t',
    '11',
    '-c:v',
    'libx264',
    '-c:a',
    'aac',
    sample,
  ]);
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const original = fs.readFileSync(sample);
  let id;
  try {
    const config = await (await fetch(base + '/api/repair/config')).json();
    assert.equal(config.maxSeconds, 120);
    assert.equal(config.token.length, 48);
    assert.equal(
      (await fetch(base + '/api/repair/jobs', { method: 'POST', body: original })).status,
      403,
    );
    assert.equal(
      (
        await fetch(base + '/api/repair/jobs', {
          method: 'POST',
          headers: { origin: 'http://unrelated.invalid', 'x-stagecue-token': config.token },
          body: original,
        })
      ).status,
      403,
    );
    const headers = { origin: base, 'x-stagecue-token': config.token };
    const upload = await fetch(base + '/api/repair/jobs', {
      method: 'POST',
      headers,
      body: original,
    });
    assert.equal(upload.status, 202);
    let job = await upload.json();
    id = job.id;
    const busy = await fetch(base + '/api/repair/jobs', {
      method: 'POST',
      headers,
      body: original,
    });
    assert.equal(busy.status, 409);
    const deadline = Date.now() + 90000;
    while (job.state === 'preparing' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      job = await (await fetch(base + `/api/repair/jobs/${id}`)).json();
    }
    assert.equal(job.state, 'ready', JSON.stringify(job));
    assert.ok(job.analysis.duration >= 10 && job.analysis.duration <= 12);
    const range = await fetch(base + job.files.original, { headers: { range: 'bytes=0-31' } });
    assert.equal(range.status, 206);
    assert.equal((await range.arrayBuffer()).byteLength, 32);
    assert.match(range.headers.get('content-range'), /^bytes 0-31\//);
    const invalidRange = await fetch(base + job.files.original, {
      headers: { range: 'bytes=999999999-' },
    });
    assert.equal(invalidRange.status, 416);
    assert.equal((await fetch(base + `/api/repair/files/${id}/source.bin`)).status, 404);
    const takeUrl = base + `/api/repair/jobs/${id}/cloud/import?start=0&end=11`;
    assert.equal((await fetch(takeUrl, { method: 'POST', body: original })).status, 403);
    const take = await fetch(takeUrl, { method: 'POST', headers, body: original });
    assert.equal(take.status, 202);
    let combined = await take.json();
    const takeDeadline = Date.now() + 90000;
    while (combined.state === 'assembling' && Date.now() < takeDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      combined = await (await fetch(base + `/api/repair/jobs/${id}/cloud/status`)).json();
    }
    assert.equal(combined.state, 'complete', combined.message);
    for (const file of [combined.files.video, combined.files.audio]) {
      assert.equal((await fetch(base + file, { method: 'HEAD' })).status, 200);
    }
    const combinedReport = await (await fetch(base + combined.files.report)).json();
    assert.equal(combinedReport.replacementSource, 'user-imported audio/video');
    assert.ok(combinedReport.durationDifferenceMs <= 40);
    assert.equal(
      (
        await fetch(base + `/api/repair/jobs/${id}/render`, {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ segments: 'bad', poses: [] }),
        })
      ).status,
      400,
    );
    const deleted = await fetch(base + `/api/repair/jobs/${id}/delete`, {
      method: 'POST',
      headers,
    });
    assert.equal(deleted.status, 200);
    assert.equal((await fetch(base + job.files.original)).status, 404);
    assert.deepEqual(fs.readFileSync(sample), original);
  } finally {
    if (id) {
      const config = await (await fetch(base + '/api/repair/config')).json();
      await fetch(base + `/api/repair/jobs/${id}/delete`, {
        method: 'POST',
        headers: { origin: base, 'x-stagecue-token': config.token },
      }).catch(() => {});
    }
    await new Promise((resolve) => server.close(resolve));
    fs.unlinkSync(sample);
    fs.rmdirSync(folder);
  }
});
