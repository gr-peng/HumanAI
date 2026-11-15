import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRepairJobs } from '../../recording/server/jobs.mjs';

test('recording cache preserves active jobs and refuses deletion outside its storage root', () => {
  const storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stagecue-jobs-test-'));
  const manager = createRepairJobs({ storageRoot });
  const add = () => {
    const id = randomUUID();
    const job = { id, dir: path.join(storageRoot, id), updated: Date.now() - 3 * 3600e3 };
    fs.mkdirSync(job.dir);
    manager.jobs.set(id, job);
    return job;
  };
  try {
    const active = add();
    const expired = add();
    manager.active = active.id;
    manager.cleanup();
    assert.equal(manager.jobs.has(active.id), true);
    assert.equal(fs.existsSync(active.dir), true);
    assert.equal(manager.jobs.has(expired.id), false);
    assert.equal(fs.existsSync(expired.dir), false);
    assert.throws(() => manager.launch(active, 'prepare'), /已有任务/);
    assert.throws(() => manager.remove({ id: active.id, dir: storageRoot }), /Unsafe cache path/);

    manager.active = null;
    manager.cleanup();
    assert.equal(manager.jobs.size, 0);
    assert.equal(fs.existsSync(active.dir), false);
  } finally {
    manager.close();
    fs.rmdirSync(storageRoot);
  }
});
