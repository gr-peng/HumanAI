import test from 'node:test';
import assert from 'node:assert/strict';
import { speechIssues } from '../../shared/text.mjs';

test('flags transcript repetitions and false starts as candidates, not grammatical errors', () => {
  assert.equal(speechIssues('I I want readable code.')[0].type, 'repeat');
  assert.equal(speechIssues('not only that, not only can you read it')[0].type, 'restart');
  assert.equal(speechIssues('re- readable code')[0].type, 'restart');
  assert.equal(speechIssues('re-readable code').length, 0);
  assert.equal(
    speechIssues('So reading readable code and organizing code is also a big part.').length,
    0,
  );
  assert.equal(speechIssues('Um, I mean this example.').length, 2);
  assert.equal(speechIssues('This is good. This is good.').length, 0);
  assert.equal(speechIssues('我们我们需要重试', 'chinese')[0].quote, '我们');
  assert.equal(speechIssues('谢谢大家', 'chinese').length, 0);
});
