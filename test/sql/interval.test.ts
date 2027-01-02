import assert from 'node:assert/strict';
import { it } from 'node:test';
import { parseExpression } from '../../src/sql/parser.ts';

it('sums interval amounts exactly before checking the final range', () => {
  for (const unit of ['days', 'months']) {
    assert.deepEqual(
      parseExpression(`INTERVAL '9007199254740993 ${unit} -9007199254740992 ${unit}'`),
      parseExpression(`INTERVAL 1 ${unit}`),
    );
  }
  assert.throws(() => parseExpression("INTERVAL '2147483647 days 1 day'"), /Cannot parse/);
});

it('infers both interval bounds across many repeated units', () => {
  const amounts = '0 hours '.repeat(150_000);
  assert.deepEqual(
    parseExpression(`INTERVAL '1 minute ${amounts}2 days'`),
    parseExpression("INTERVAL '2 days 1 minute'"),
  );
});
