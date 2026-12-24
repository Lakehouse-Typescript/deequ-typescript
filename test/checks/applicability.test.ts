import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Analyzer } from '../../src/analyzers/analyzer.ts';
import { Completeness, Compliance } from '../../src/analyzers/counts.ts';
import { Maximum, Minimum } from '../../src/analyzers/extremes.ts';
import type { Check } from '../../src/checks/check.ts';
import type { DeequErrorCode } from '../../src/errors.ts';
import { randomData } from '../../src/verification/applicability.ts';
import { VerificationSuite } from '../../src/verification/suite.ts';
import { check, warning } from './helpers.ts';

const SCHEMA =
  'stringCol STRING, stringCol2 STRING, byteCol BYTE, shortCol SHORT, intCol INT, intCol2 INT, ' +
  'longCol LONG, floatCol FLOAT, floatCol2 FLOAT, doubleCol DOUBLE, doubleCol2 DOUBLE, ' +
  'decimalCol DECIMAL(38, 18), decimalCol2 DECIMAL(38, 18), decimalCol3 DECIMAL(5, 2), ' +
  'decimalCol4 DECIMAL(8, 4), timestampCol TIMESTAMP, timestampCol2 TIMESTAMP, ' +
  'booleanCol BOOLEAN, booleanCol2 BOOLEAN';
const suite = new VerificationSuite();

describe('applicability of checks', () => {
  /** Tests which constraints fit the schema, in their order. */
  async function testCheck(
    tested: Check<any, any>,
    applicable: boolean[],
    codes: DeequErrorCode[] = [],
  ): Promise<void> {
    const result = await suite.isCheckApplicableToData(tested, SCHEMA);
    assert.equal(result.isApplicable, codes.length === 0);
    assert.deepEqual([...result.constraintApplicabilities.keys()], tested.constraints);
    assert.deepEqual([...result.constraintApplicabilities.values()], applicable);
    assert.deepEqual(result.failures.map(({ error }) => error.code), codes);
    const failed = tested.constraints.filter((_, i) => !applicable[i]);
    assert.deepEqual(result.failures.map(({ name }) => name), failed.map(String));
  }

  test('checks that fit', async () => {
    await testCheck(warning().isComplete('stringCol').isNonNegative('floatCol'), [true, true]);
  });

  test('conditions that select no row', async () => {
    const strict = 'intCol = 5 AND stringCol = "x"';
    await testCheck(check().hasMean('intCol', Boolean, { where: strict }), [true]);
  });

  test('columns that do not exist', async () => {
    await testCheck(warning().isComplete('stringColasd'), [false], ['NO_SUCH_COLUMN']);
  });

  test('invalid SQL', async () => {
    const invalidFilter = warning().isComplete('booleanCol').where('foo + bar___');
    await testCheck(invalidFilter, [false], ['INVALID_SQL']);
    const result = await suite.isCheckApplicableToData(warning().isNonNegative(''), SCHEMA);
    assert.equal(result.isApplicable, false);
    assert.equal(result.failures.length, 1);
  });

  test('every constraint is reported', async () => {
    await testCheck(check().isComplete('stringCol').isUnique('stringCol'), [true, true]);
    await testCheck(
      check()
        .hasColumn('intCol')
        .isComplete('missing')
        .hasMin('stringCol', Boolean)
        .hasSize(Boolean),
      [true, false, false, true],
      ['NO_SUCH_COLUMN', 'WRONG_COLUMN_TYPE'],
    );
  });
});

describe('applicability of analyzers', () => {
  async function testAnalyzers(analyzers: Analyzer[], codes: DeequErrorCode[]): Promise<void> {
    const { isApplicable, failures } = await suite.areAnalyzersApplicableToData(analyzers, SCHEMA);
    assert.equal(isApplicable, codes.length === 0);
    assert.deepEqual(failures.map(({ error }) => error.code), codes);
  }

  test('analyzers that fit', async () => {
    await testAnalyzers([new Completeness('stringCol')], []);
  });

  test('columns that do not exist', async () => {
    await testAnalyzers([new Completeness('stringColasd')], ['NO_SUCH_COLUMN']);
  });

  test('invalid SQL', async () => {
    await testAnalyzers([new Compliance('', '')], ['INVALID_SQL']);
    const where = 'foo + bar___';
    await testAnalyzers([new Completeness('booleanCol', { where })], ['INVALID_SQL']);
  });

  test('extremes of decimals', async () => {
    const columns = ['decimalCol', 'decimalCol2', 'decimalCol3', 'decimalCol4'];
    await testAnalyzers(columns.flatMap((name) => [new Minimum(name), new Maximum(name)]), []);
  });
});

test('the made-up data has values of all types and is always the same', async () => {
  const schema =
    `${SCHEMA}, date DATE, bytes BINARY, list ARRAY<INT>, map MAP<STRING, DOUBLE>, ` +
    'struct STRUCT<a: INT, b: STRING>, local TIMESTAMP_NTZ, id INT NOT NULL';
  const rows = await randomData(schema, 1000).toRows();
  assert.equal(rows.length, 1000);
  assert.deepEqual(await randomData(schema, 1000).toRows(), rows);
  for (const name of Object.keys(rows[0])) {
    const missing = rows.filter((row) => row[name] === null).length;
    assert.ok(name === 'id' ? missing === 0 : missing > 0 && missing < 50, `${name}: ${missing}`);
  }
});
