import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Completeness } from '../../src/analyzers/counts.ts';
import { MaxLength } from '../../src/analyzers/extremes.ts';
import { CountDistinct, Uniqueness } from '../../src/analyzers/grouping.ts';
import { Histogram } from '../../src/analyzers/histogram.ts';
import { Mean } from '../../src/analyzers/sums.ts';
import { Check } from '../../src/checks/check.ts';
import { Dataset } from '../../src/data/dataset.ts';
import { VerificationSuite } from '../../src/verification/suite.ts';
import { assertFailed, valueOf } from '../helpers.ts';

const people = Dataset.fromRows([
  { id: 1, address: { city: 'Rome', 'zip.code': '00100', floor: 1 }, 'a.b': 1 },
  { id: 2, address: { city: 'Oslo', 'zip.code': null, floor: 3 }, 'a.b': 2 },
  { id: 3, address: { city: 'Rome', 'zip.code': '00120', floor: 2 }, 'a.b': 3 },
  { id: 4, address: null, 'a.b': 4 },
]);

describe('fields inside structs', () => {
  test('are analyzed like columns', async () => {
    assert.equal(await valueOf(new Completeness('address.city'), people), 0.75);
    assert.equal(await valueOf(new Completeness('address.`zip.code`'), people), 0.5);
    assert.equal(await valueOf(new Mean('address.floor'), people), 2);
    assert.equal(await valueOf(new MaxLength('address.city'), people), 4);
    assert.equal(await valueOf(new CountDistinct('address.city'), people), 2);
    assert.equal(await valueOf(new Uniqueness(['address.city', 'address.floor']), people), 1);
    const { values } = await valueOf(new Histogram('address.city'), people);
    assert.equal(values.get('Rome')?.absolute, 2);
  });

  test('give way to columns of the same name', async () => {
    assert.equal(await valueOf(new Mean('a.b'), people), 2.5);
    assert.equal(await valueOf(new Mean('`a.b`'), people), 2.5);
  });

  test('that do not exist', async () => {
    for (const name of ['address.town', 'addres.city', 'id.city', 'address.city.name']) {
      assertFailed(await new Completeness(name).calculate(people), 'NO_SUCH_COLUMN');
    }
  });

  test('can be checked', async () => {
    const check = new Check('error', 'addresses')
      .isContainedIn('address.city', ['Rome', 'Oslo'])
      .isContainedIn('address.floor', { lowerBound: 1, upperBound: 3 })
      .isNonNegative('address.floor')
      .isPositive('`address`.floor')
      .isLessThanOrEqualTo('address.floor', 'id', { where: 'id IN (1, 3)' })
      .areAnyComplete(['address.city', 'id'])
      .hasMaxLength('address.city', (length) => length === 4)
      .hasPattern('address.city', /^[A-Z]/, (share) => share === 0.75)
      .isUnique('address.floor');
    const result = await new VerificationSuite().onData(people).addCheck(check).run();
    assert.deepEqual(result.failures.map(({ message }) => message), []);
    const rows = await (await result.rowLevelResultsAsDataset(people)).toRows();
    assert.deepEqual(rows.map(({ addresses }) => addresses), [true, true, true, false]);
  });
});
