import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Check, Dataset, runSql, VerificationSuite } from '../../src/index.ts';

const WORDS = [
  'true',
  'false',
  'null',
  'not',
  'case',
  'select',
  'with',
  'current_date',
  'current_timestamp',
  'current_user',
  'user',
  'interval',
  'date',
  'exists',
];

describe('column names that are SQL words', () => {
  for (const word of WORDS) {
    it(`builds conditions for a column named ${word}`, async () => {
      const data = Dataset.fromRows([
        { [word]: 5, b: 1 },
        { [word]: 6, b: 2 },
      ]);
      const check = new Check('error', word)
        .isNonNegative(word)
        .isPositive(word)
        .isGreaterThan(word, 'b')
        .areComplete([word, 'b'])
        .isContainedIn(word, { lowerBound: 5, upperBound: 6 });
      const result = await new VerificationSuite().onData(data).addCheck(check).run();
      assert.deepEqual(result.failures, []);
    });
  }

  it('prefers a column over a function without parentheses', async () => {
    const t = [{ Current_Date: 5 }];
    const found = await runSql('select current_date, current_date + 1 as x from t', { t });
    assert.deepEqual(await found.toRows(), [{ Current_Date: 5, x: 6 }]);
  });

  it('calls the function when there is no such column', async () => {
    const found = await runSql('select current_date from t', { t: [{ a: 1 }] });
    assert.deepEqual(found.columns, ['current_date()']);
  });
});
