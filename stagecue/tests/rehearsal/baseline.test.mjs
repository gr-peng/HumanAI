import test from 'node:test';
import assert from 'node:assert/strict';
import { replayBaseline, validateManifest } from '../../../tools/rehearsal-baseline.mjs';

test('fixed synthetic traces retain calibration, negative examples, movement and loss behavior', () => {
  const result = replayBaseline();
  assert.equal(result.traces.length, 6);
  assert.deepEqual(
    result.traces.flatMap((trace) => trace.failures),
    [],
  );
  assert.deepEqual(replayBaseline(), result);
  const head = result.traces.find((trace) => trace.id === 'sustained-head-roll');
  assert.ok(head.summary.firstTiltAt >= 5.6);
  assert.equal(head.summary.cues[0].id, 'head');
});

test('collection manifest requires consent and prevents participant leakage across splits', () => {
  const collected = { id: 'C01', split: 'calibration', status: 'collected', participant: 'P01' };
  assert.ok(
    validateManifest({ humanScenarios: [collected] }).some((e) => e.includes('consentRecord')),
  );
  const valid = { ...collected, consentRecord: 'local/consent.txt', mediaPath: 'local/C01.mp4' };
  assert.deepEqual(validateManifest({ humanScenarios: [valid] }), []);
  const leak = { ...valid, id: 'V01', split: 'held-out' };
  assert.ok(
    validateManifest({ humanScenarios: [valid, leak] }).some((e) => e.includes('both splits')),
  );
  assert.ok(
    validateManifest({ humanScenarios: [{ ...valid, status: 'annotated' }] }).some((e) =>
      e.includes('annotationPath'),
    ),
  );
});
