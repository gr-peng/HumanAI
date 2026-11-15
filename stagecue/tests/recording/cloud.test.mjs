import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createCloudRepair, validateEdit, estimateEdit } from '../../recording/server/cloud.mjs';
const edit = {
  start: 1,
  end: 6,
  text: 'We write readable code.',
  previousText: 'Welcome.',
  nextText: 'Thank you.',
  ownVoiceConfirmed: true,
  uploadAuthorized: true,
};
test('rejects out of range or unauthorized cloud edits; contextual text is included in estimate', () => {
  for (const patch of [
    { end: 15 },
    { start: -1 },
    { text: '' },
    { end: 1.2 },
    { uploadAuthorized: false },
    { ownVoiceConfirmed: false },
  ])
    assert.throws(() => validateEdit({ ...edit, ...patch }, 20));
  const valid = validateEdit(edit, 20);
  assert.deepEqual(estimateEdit(valid, { ttsPer1k: 10, syncPerSecond: 1 }), {
    tts: 0.52,
    sync: 6.35,
  });
});
test('optional provider workflow submits once per step, never leaks secrets, reserves across restarts, and blocks overspending', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stagecue-cloud-test-')),
    id = randomUUID(),
    dir = path.join(folder, id);
  fs.mkdirSync(dir);
  const jobs = new Map([[id, { id, dir, analysis: { duration: 10 } }]]);
  let active = null,
    calls = [];
  const deps = {
    jobs,
    storageRoot: folder,
    readJson: async (r) => r.data,
    json: (r, status, data) => Object.assign(r, { status, data }),
    getActive: () => active,
    setActive: (v) => {
      active = v;
    },
    pollMs: 1,
    processor: async (job, action) => {
      if (action === 'preview') {
        fs.writeFileSync(path.join(dir, 'cloud-input.mp4'), 'silent video');
        fs.writeFileSync(path.join(dir, 'cloud-preview.wav'), 'approved audio');
      }
    },
    fetcher: async (url, options = {}) => {
      calls.push({ url: String(url), options });
      if (String(url).includes('elevenlabs.io')) return new Response('mock audio');
      if (String(url) === 'https://api.sync.so/v2/generate') {
        assert.equal(options.body.get('model'), 'lipsync-2');
        assert.ok(options.headers['Idempotency-Key']);
        return Response.json({ id: 'test-generation', status: 'PENDING' });
      }
      if (String(url).endsWith('/test-generation'))
        return Response.json({
          id: 'test-generation',
          status: 'COMPLETED',
          outputUrl: 'https://assets.sync.so/test-output.mp4',
        });
      assert.equal(options.headers, undefined);
      return new Response('mock video');
    },
  };
  let cloud = createCloudRepair(deps);
  const request = async (route, data, method = 'POST') => {
    const res = {};
    assert.equal(
      await cloud.route({ method, data }, res, new URL('http://localhost/api/repair/' + route)),
      true,
    );
    return res.data;
  };
  try {
    await assert.rejects(request(`jobs/${id}/cloud/preview`, edit), /配置/);
    assert.equal(calls.length, 0);
    await assert.rejects(
      request('cloud/credentials', { credentialsOnly: true, syncKey: 'bad\r\nheader' }),
      /格式/,
    );
    const draft = await request('cloud/credentials', {
      credentialsOnly: true,
      elevenKey: 'draft-test-secret',
      syncKey: 'test-prefix.draft-sync-secret',
    });
    assert.equal(draft.elevenConfigured, true);
    assert.equal(draft.syncConfigured, true);
    assert.equal(draft.voiceConfigured, false);
    assert.equal(draft.rates, null);
    assert.equal(calls.length, 0);
    assert.ok(!JSON.stringify(draft).includes('secret'));
    await assert.rejects(request(`jobs/${id}/cloud/preview`, edit), /配置/);
    assert.equal(calls.length, 0);
    const config = await request('cloud/credentials', {
      elevenKey: 'test-secret-eleven',
      syncKey: 'test-secret-sync',
      voiceId: 'own-voice',
      ttsPer1k: 10,
      syncPerSecond: 1,
      subscriptionRmb: 5,
      pricesConfirmed: true,
    });
    assert.ok(!JSON.stringify(config).includes('secret'));
    assert.equal(config.reservedRmb, 5);
    assert.equal(calls.length, 0);
    await request(`jobs/${id}/cloud/preview`, edit);
    await jobs.get(id).cloudDone;
    assert.equal(jobs.get(id).cloud.state, 'preview');
    assert.equal(calls.length, 1);
    assert.equal(JSON.parse(calls[0].options.body).previous_text, edit.previousText);
    await assert.rejects(request(`jobs/${id}/cloud/lipsync`, { audioApproved: false }), /试听/);
    assert.equal(calls.length, 1);
    await request(`jobs/${id}/cloud/lipsync`, {
      actionId: jobs.get(id).cloud.actionId,
      audioApproved: true,
      uploadAuthorized: true,
    });
    await jobs.get(id).cloudDone;
    assert.equal(jobs.get(id).cloud.state, 'complete');
    assert.equal(calls.length, 4);
    assert.equal(active, null);
    await assert.rejects(
      request(`jobs/${id}/cloud/lipsync`, {
        actionId: jobs.get(id).cloud.actionId,
        audioApproved: true,
        uploadAuthorized: true,
      }),
    );
    assert.equal(calls.length, 4);
    const reserved = cloud.config().reservedRmb;
    cloud = createCloudRepair(deps);
    assert.equal(cloud.config().reservedRmb, reserved);
    await request('cloud/credentials', {
      elevenKey: 'test',
      voiceId: 'test',
      ttsPer1k: 1000,
      syncPerSecond: 20,
      subscriptionRmb: 5,
      pricesConfirmed: true,
    });
    await assert.rejects(request(`jobs/${id}/cloud/preview`, edit), /预算/);
    assert.equal(calls.length, 4);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});
