import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DeequError, isDeequError } from '../src/error-catalog.ts';
import { isDeequError as fromRoot } from '../src/index.ts';

test('DeequError matches by class and code', () => {
  assert.equal(fromRoot, isDeequError);
  const error: unknown = new DeequError('INVALID_SQL', 'Unresolved column');
  assert.equal(isDeequError(error, 'EMPTY_STATE'), false);
  assert.equal(isDeequError(error, 'EMPTY_STATE', 'INVALID_SQL'), true);
  assert.ok(isDeequError(error, 'INVALID_SQL'));
  const actual: 'INVALID_SQL' = error.code;
  assert.equal(actual, 'INVALID_SQL');
  assert.ok(isDeequError(error));
  assert.equal(isDeequError({ code: 'INVALID_SQL' }), false);
  assert.equal(isDeequError(null), false);
});
