import test from 'node:test';
import assert from 'node:assert/strict';
import { parseInstructions, timedIssues } from '../../recording/editing.mjs';
import { generationRequest, repairProviders } from '../../recording/contracts.mjs';

test('cuts require usable word timestamps; missing or combined timestamps cannot invent precise ranges', () => {
  const words = [
    { text: 'I', timestamp: [0, 0.2] },
    { text: 'I', timestamp: [0.3, 0.5] },
    { text: 'write', timestamp: [0.6, 0.8] },
  ];
  assert.equal(timedIssues(words)[0].cuttable, true);
  assert.equal(timedIssues([{ text: 'I I', timestamp: [0, 0.5] }])[0].cuttable, false);
  assert.equal(timedIssues([{ text: 'um', timestamp: [null, null] }])[0].cuttable, false);
});

test('instructions keep unknown requests pending and respect mixed enable/disable clauses', () => {
  const p = parseInstructions('语速改为150；不要改姿态；平衡音量，轻度降噪；把最后一句的口误改掉', {
    targetRate: 140,
  });
  assert.equal(p.changes.targetRate, 150);
  assert.equal(p.changes.motion, false);
  assert.equal(p.changes.level, true);
  assert.equal(p.changes.denoise, true);
  assert.equal(p.pending.length, 1);
  const q = parseInstructions('不要改音量，但要降噪');
  assert.equal(q.changes.level, false);
  assert.equal(q.changes.denoise, true);
  assert.equal(parseInstructions('把“语调”替换为“声音”').applied.length, 0);
  assert.equal(parseInstructions('换一个背景').pending.length, 1);
  assert.equal(parseInstructions('语速改为999').applied.length, 0);
  assert.equal(parseInstructions('不要把语速改为150').changes.pace, false);
  assert.equal(parseInstructions('停顿更长一点').applied.length, 0);
});

test('future generation contract grants no upload permission and advertises no active provider', () => {
  const request = generationRequest({
    sourceId: '12345678-1234-1234-1234-123456789abc',
    instructions: 'replace a word',
  });
  assert.equal(request.uploadAuthorized, false);
  assert.equal(request.status, 'awaiting-provider');
  assert.equal(repairProviders.generative.enabled, false);
});
