import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { Dataset } from '../../src/data/dataset.ts';
import { DeequError } from '../../src/errors.ts';
import type { DistributionValue } from '../../src/metrics/distribution.ts';
import type {
  ColumnProfile,
  NumericColumnProfile,
  ProfiledDataType,
} from '../../src/profiles/column-profile.ts';
import { profileColumns } from '../../src/profiles/column-profiler.ts';
import {
  getDfCompleteAndInCompleteColumns,
  getDfCompleteAndInCompleteColumnsWithSpacesInNames,
  getDfWithNumericFractionalValues,
} from '../fixtures.ts';
import { column, table } from '../helpers.ts';

const NO_TYPES = { unknown: 0, fractional: 0, integral: 0, boolean: 0, string: 0 };

function histogramOf(profile: ColumnProfile | undefined): Record<string, DistributionValue> {
  assert.ok(profile?.histogram);
  return Object.fromEntries(profile.histogram.values);
}

describe('Column profiles', () => {
  test('profiles a text column', async () => {
    const data = getDfCompleteAndInCompleteColumns();
    const { profiles } = await profileColumns(data, {
      restrictToColumns: ['att2'],
      lowCardinalityHistogramThreshold: 1,
    });
    assert.deepEqual([...profiles.keys()], ['att2']);
    assert.deepEqual(profiles.get('att2'), {
      kind: 'string',
      column: 'att2',
      completeness: 2 / 3,
      approximateNumDistinctValues: 2,
      dataType: 'string',
      isDataTypeInferred: true,
      typeCounts: { ...NO_TYPES, unknown: 2, string: 4 },
      minLength: 0,
      maxLength: 1,
    });
  });

  test('profiles columns with spaces in their names', async () => {
    const data = getDfCompleteAndInCompleteColumnsWithSpacesInNames();
    const { profiles } = await profileColumns(data);
    for (const [name, minLength, maxLength] of [
      ['att 1', 1, 3],
      ['att 2', 0, 7],
    ] as const) {
      const profile = profiles.get(name);
      assert.ok(profile?.kind === 'string');
      assert.equal(profile.column, `\`${name}\``);
      assert.equal(profile.minLength, minLength);
      assert.equal(profile.maxLength, maxLength);
    }
  });

  test('takes predefined types for granted', async () => {
    const data = getDfCompleteAndInCompleteColumns();
    const { profiles } = await profileColumns(data, {
      restrictToColumns: ['item'],
      lowCardinalityHistogramThreshold: 1,
      predefinedTypes: { item: 'string' },
    });
    assert.deepEqual(profiles.get('item'), {
      kind: 'string',
      column: 'item',
      completeness: 1,
      approximateNumDistinctValues: 6,
      dataType: 'string',
      isDataTypeInferred: false,
    });
  });

  test('finds the columns of predefined types in any case', async () => {
    const data = getDfCompleteAndInCompleteColumns();
    const { profiles } = await profileColumns<any>(data, { predefinedTypes: { ITEM: 'string' } });
    assert.equal(profiles.get('item')?.isDataTypeInferred, false);
  });

  test('refuses predefined types of unknown columns and unknown types', async () => {
    const data = getDfCompleteAndInCompleteColumns();
    for (const [predefinedTypes, message] of [
      [{ nope: 'string' }, 'Unable to find column nope'],
      [
        { item: 'Integral' },
        'Column item cannot have the type Integral, only unknown, fractional, integral, ' +
          'boolean, string, date, timestamp',
      ],
    ] as const) {
      await assert.rejects(
        profileColumns<any>(data, { predefinedTypes: predefinedTypes as any }),
        new DeequError('INVALID_ARGUMENT', message),
      );
    }
  });

  test('infers the types of columns that are not predefined', async () => {
    const data = getDfCompleteAndInCompleteColumns();
    const { profiles } = await profileColumns(data, {
      predefinedTypes: { item: 'string' },
    });
    assert.equal(profiles.get('att2')?.isDataTypeInferred, true);
    assert.equal(profiles.get('att2')?.dataType, 'string');
  });

  const NUMBERS_FROM_1_TO_6 = {
    completeness: 1,
    approximateNumDistinctValues: 6,
    zerosCount: 0,
    mean: 3.5,
    maximum: 6,
    minimum: 1,
    range: 5,
    interquartileRange: 2.5,
    sum: 21,
    stdDev: 1.707825127659933,
    variance: 2.9166666666666665,
    skewness: 0,
    kurtosis: -1.2685714285714285,
  };

  test('profiles texts that look like numbers', async () => {
    const data = getDfCompleteAndInCompleteColumns();
    const { profiles } = await profileColumns(data, {
      restrictToColumns: ['item'],
      lowCardinalityHistogramThreshold: 1,
    });
    assert.deepEqual(profiles.get('item'), {
      kind: 'numeric',
      column: 'item',
      dataType: 'integral',
      isDataTypeInferred: true,
      typeCounts: { ...NO_TYPES, integral: 6 },
      ...NUMBERS_FROM_1_TO_6,
    });
  });

  test('sketches the distribution of numbers with KLL profiling', async () => {
    const data = getDfCompleteAndInCompleteColumns();
    const { profiles } = await profileColumns(data, {
      restrictToColumns: ['item'],
      kllProfiling: true,
    });
    const { kll, approxPercentiles } = profiles.get('item') as NumericColumnProfile;
    assert.deepEqual(kll?.parameters, [0.64, 2048]);
    assert.deepEqual(kll.data, [[1, 2, 3, 4, 5, 6]]);
    assert.equal(kll.buckets.length, 100);
    const filled = kll.buckets.flatMap(({ count }, i) => (count > 0 ? [[i, count]] : []));
    assert.deepEqual(filled, [
      [0, 1],
      [20, 1],
      [40, 1],
      [60, 1],
      [80, 1],
      [99, 1],
    ]);
    const repeat = (value: number, count: number) => Array.from({ length: count }, () => value);
    assert.deepEqual(approxPercentiles, [
      ...repeat(1, 16),
      ...repeat(2, 17),
      ...repeat(3, 16),
      ...repeat(4, 17),
      ...repeat(5, 17),
      ...repeat(6, 16),
    ]);
  });

  test('profiles numbers', async () => {
    const { profiles } = await profileColumns(getDfWithNumericFractionalValues(), {
      restrictToColumns: ['att1'],
      lowCardinalityHistogramThreshold: 1,
    });
    assert.deepEqual(profiles.get('att1'), {
      kind: 'numeric',
      column: 'att1',
      dataType: 'fractional',
      isDataTypeInferred: false,
      ...NUMBERS_FROM_1_TO_6,
    });
  });

  test('has histograms of text columns', async () => {
    const data = getDfCompleteAndInCompleteColumns();
    const { profiles } = await profileColumns(data, {
      lowCardinalityHistogramThreshold: 10,
    });
    const profile = profiles.get('att2');
    assert.equal(profile?.histogram?.numberOfBins, 3);
    assert.deepEqual(histogramOf(profile), {
      f: { absolute: 3, ratio: 0.5 },
      NullValue: { absolute: 2, ratio: 2 / 6 },
      d: { absolute: 1, ratio: 1 / 6 },
    });
  });

  const REPEATED: readonly [field: string, common: unknown, rare: unknown, names: string[]][] = [
    ['BOOLEAN', true, false, ['true', 'false']],
    ['INT', 2147483647, 2, ['2147483647', '2']],
    ['BIGINT', 1, 2, ['1', '2']],
    ['DOUBLE', 1, 2, ['1.0', '2.0']],
    ['FLOAT', 1, 2, ['1.0', '2.0']],
    ['SMALLINT', 1, 2, ['1', '2']],
    ['TINYINT', 1, 2, ['1', '2']],
  ];
  for (const [type, common, rare, [commonName, rareName]] of REPEATED) {
    test(`has histograms of ${type} columns`, async () => {
      const data = column(`attribute ${type}`, [common, common, common, rare, rare, null]);
      const { profiles } = await profileColumns(data);
      assert.deepEqual(histogramOf(profiles.get('attribute')), {
        [commonName]: { absolute: 3, ratio: 3 / 6 },
        [rareName]: { absolute: 2, ratio: 2 / 6 },
        NullValue: { absolute: 1, ratio: 1 / 6 },
      });
    });
  }

  test('knows bytes, dates and timestamps', async () => {
    const time = new Date(0);
    const data = table('n TINYINT, d DATE, t TIMESTAMP, local TIMESTAMP_NTZ', [
      [3, time, time, '2024-01-02 03:04:05'],
    ]);
    const result = await profileColumns(data);
    const types = [...result.profiles.values()].map(({ kind, dataType }) => [kind, dataType]);
    assert.deepEqual(types, [
      ['numeric', 'integral'],
      ['standard', 'date'],
      ['standard', 'timestamp'],
      ['standard', 'timestamp'],
    ]);
    const { columns } = JSON.parse(result.profilesAsJson());
    assert.deepEqual(
      columns.map((profile: { dataType: string }) => profile.dataType),
      ['Integral', 'Unknown', 'String', 'String'],
    );
  });

  test('profiles lists, maps and structs', async () => {
    const data = table('list ARRAY<INT>, `a map` MAP<STRING, INT>, s STRUCT<x: INT>', [
      [[1], new Map([['k', 1]]), { x: 1 }],
      [[1, 2], null, { x: 1 }],
      [[1], new Map([['k', 2]]), { x: 1 }],
      [null, null, { x: null }],
    ]);
    const { profiles } = await profileColumns(data);
    const nested = (column: string, completeness: number, distinct: number) => ({
      kind: 'standard',
      column,
      completeness,
      approximateNumDistinctValues: distinct,
      dataType: 'unknown',
      isDataTypeInferred: false,
      isNested: true,
    });
    assert.deepEqual(
      [...profiles.values()],
      [nested('list', 0.75, 2), nested('`a map`', 0.5, 2), nested('s', 1, 2)],
    );
  });

  test('has the details of all values when there are more than a thousand', async () => {
    const data = Dataset.fromRows(Array.from({ length: 1500 }, (_, i) => ({ id: `id${i}` })));
    const { profiles } = await profileColumns(data, {
      lowCardinalityHistogramThreshold: 2000,
    });
    assert.equal(profiles.get('id')?.histogram?.values.size, 1500);
  });

  test('profiles numbers in a column whose name needs quotes', async () => {
    const data = table('flower_type STRING, ` length` INT', [
      ['setosa', 5],
      ['setosa', 4],
      ['versicolor', 6],
      ['versicolor', 7],
      ['virginica', 6],
    ]);
    const { profiles } = await profileColumns(data);
    const profile = profiles.get(' length');
    assert.ok(profile?.kind === 'numeric');
    assert.equal(profile.dataType, 'integral');
    assert.equal(profile.completeness, 1);
    assert.equal(profile.maximum, 7);
    assert.equal(profile.minimum, 4);
    assert.deepEqual(Object.keys(histogramOf(profile)).sort(), ['4', '5', '6', '7']);
  });

  test('profiles the passengers of the Titanic', async () => {
    const text = readFileSync(new URL('../fixtures/titanic.csv', import.meta.url), 'utf8');
    const { profiles, numRecords } = await profileColumns(Dataset.fromCsv(text));
    assert.equal(numRecords, 891);
    const expected: readonly [string, number, number, ProfiledDataType, boolean][] = [
      ['PassengerId', 1, 891, 'integral', false],
      ['Survived', 1, 2, 'integral', false],
      ['Pclass', 1, 3, 'integral', false],
      ['Name', 1, 0, 'string', true],
      ['Sex', 1, 2, 'string', true],
      ['Ticket', 1, 681, 'string', true],
      ['Fare', 1, 0, 'fractional', false],
      ['Cabin', 0.22, 0, 'string', true],
    ];
    for (const [name, completeness, distinct, dataType, isInferred] of expected) {
      const profile = profiles.get(name);
      assert.ok(profile);
      assert.equal(profile.dataType, dataType, name);
      assert.equal(profile.isDataTypeInferred, isInferred, name);
      assert.ok(profile.completeness >= completeness, name);
      if (distinct > 0) {
        const error = Math.abs(profile.approximateNumDistinctValues - distinct) / distinct;
        assert.ok(error <= 0.1, name);
      }
    }
  });

  test('names columns that do not exist', async () => {
    const data = getDfCompleteAndInCompleteColumns();
    await assert.rejects(
      profileColumns(data, { restrictToColumns: ['item', 'nope'] }),
      new DeequError('INVALID_ARGUMENT', 'Unable to find column nope'),
    );
  });

  test('writes the JSON of Deequ', async () => {
    const data = table('n INT, t STRING', [
      [0, 'x'],
      [3, null],
    ]);
    const profiles = await profileColumns(data, {
      kllProfiling: true,
      kllParameters: { sketchSize: 8, shrinkingFactor: 0.5, numberOfBuckets: 1 },
    });
    const json = JSON.parse(profiles.profilesAsJson());
    const [n, t] = json.columns;
    assert.equal(n.approxPercentiles.length, 99);
    delete n.approxPercentiles;
    assert.deepEqual(n, {
      column: 'n',
      dataType: 'Integral',
      isDataTypeInferred: 'false',
      completeness: 1,
      approximateNumDistinctValues: 2,
      histogram: [
        { value: '0', count: 1, ratio: 0.5 },
        { value: '3', count: 1, ratio: 0.5 },
      ],
      zerosCount: 1,
      mean: 1.5,
      maximum: 3,
      minimum: 0,
      range: 3,
      interquartileRange: 1.5,
      sum: 3,
      stdDev: 1.5,
      variance: 2.25,
      skewness: 0,
      kurtosis: -2,
      kll: {
        buckets: [{ low_value: 0, high_value: 3, count: 2 }],
        sketch: { parameters: { c: 0.5, k: 8 }, data: '[[0.0,3.0]]' },
      },
    });
    assert.deepEqual(t, {
      column: 't',
      dataType: 'String',
      isDataTypeInferred: 'true',
      completeness: 0.5,
      approximateNumDistinctValues: 1,
      histogram: [
        { value: 'NullValue', count: 1, ratio: 0.5 },
        { value: 'x', count: 1, ratio: 0.5 },
      ],
    });
  });
});
