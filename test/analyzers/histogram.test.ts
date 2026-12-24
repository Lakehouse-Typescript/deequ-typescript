import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  Histogram,
  type HistogramOptions,
  NULL_VALUE,
} from '../../src/analyzers/histogram.ts';
import type { Distribution } from '../../src/metrics/distribution.ts';
import {
  getDateDf,
  getDfFull,
  getDfMissing,
  getDfWithNumericValues,
} from '../fixtures.ts';
import { assertFailed, column, table, valueOf } from '../helpers.ts';

/** Texts that occur the given numbers of times. */
function repeated(counts: Record<string, number>): string[] {
  return Object.entries(counts).flatMap(([text, count]) => Array<string>(count).fill(text));
}

const histogramOf = (values: unknown[], options?: HistogramOptions, type = 'STRING') =>
  valueOf(new Histogram('v', options), column(`v ${type}`, values));

const absolutes = ({ values }: Distribution) =>
  [...values].map(([value, { absolute }]) => [value, absolute]);

const ratios = ({ values }: Distribution) =>
  [...values].map(([value, { ratio }]) => [value, ratio]);

describe('Histogram', () => {
  test('has the most frequent values first, with their share of all rows', async () => {
    const colors = repeated({ Blue: 4, Green: 3, Red: 1, Yellow: 5 });
    const distribution = await histogramOf(colors);
    assert.deepEqual(absolutes(distribution), [
      ['Yellow', 5],
      ['Blue', 4],
      ['Green', 3],
      ['Red', 1],
    ]);
    assert.deepEqual(ratios(distribution), [
      ['Yellow', 5 / 13],
      ['Blue', 4 / 13],
      ['Green', 3 / 13],
      ['Red', 1 / 13],
    ]);
    assert.equal(distribution.argmax, 'Yellow');
  });

  test('repeats the counts when it does not compute ratios', async () => {
    const answers = repeated({ Neutral: 3, Satisfied: 4, Dissatisfied: 2, 'Very Satisfied': 6 });
    const distribution = await histogramOf(answers, { computeFrequenciesAsRatio: false });
    const expected = [
      ['Very Satisfied', 6],
      ['Satisfied', 4],
      ['Neutral', 3],
      ['Dissatisfied', 2],
    ];
    assert.deepEqual(absolutes(distribution), expected);
    assert.deepEqual(ratios(distribution), expected);
  });

  test('of booleans', async () => {
    const values = [true, true, true, false, false, true];
    const distribution = await histogramOf(values, undefined, 'BOOLEAN');
    assert.deepEqual(absolutes(distribution), [['true', 4], ['false', 2]]);
  });

  test('of numbers', async () => {
    const distribution = await valueOf(new Histogram('att2'), getDfWithNumericValues());
    assert.equal(distribution.numberOfBins, 4);
    assert.deepEqual(absolutes(distribution), [['0', 3], ['5', 1], ['6', 1], ['7', 1]]);
  });

  test('writes numbers as Spark does', async () => {
    const values = [1, 1, 1e7, 1e7, 1e7, -0, 0.5];
    const distribution = await histogramOf(values, undefined, 'DOUBLE');
    assert.deepEqual(absolutes(distribution), [['1.0E7', 3], ['1.0', 2], ['-0.0', 1], ['0.5', 1]]);
  });

  test('counts NULL too', async () => {
    const distribution = await valueOf(new Histogram('att1'), getDfMissing());
    assert.equal(distribution.numberOfBins, 3);
    assert.deepEqual(absolutes(distribution), [[NULL_VALUE, 6], ['a', 4], ['b', 2]]);
    const onlyNulls = await histogramOf([null, null, null, null], { maxDetailBins: 5 }, 'DOUBLE');
    assert.equal(onlyNulls.numberOfBins, 1);
    assert.deepEqual(absolutes(onlyNulls), [[NULL_VALUE, 4]]);
  });

  test('puts values that are equally frequent in alphabetical order', async () => {
    const counts = {
      'Iris-setosa': 51,
      'Iris-virginica': 50,
      'Iris-versicolor': 50,
      'Iris-xiphium': 10,
    };
    const distribution = await histogramOf(repeated(counts));
    assert.deepEqual(
      [...distribution.values.keys()],
      ['Iris-setosa', 'Iris-versicolor', 'Iris-virginica', 'Iris-xiphium'],
    );
  });

  test('groups values with a function', async () => {
    const data = getDfMissing();
    const binningFunction = (value: string | null) =>
      value === 'a' || value === 'b' ? 'Value1' : 'Value2';
    const first = await valueOf(new Histogram('att1', { binningFunction }), data);
    assert.equal(first.numberOfBins, 2);
    assert.deepEqual(absolutes(first), [['Value1', 6], ['Value2', 6]]);

    const answers = ['excellent', 'very good', 'good', 'okay', 'poor', 'excellent', 'good'];
    const opinions = new Map([['good', 'neutral'], ['okay', 'neutral'], ['poor', 'negative']]);
    const second = await histogramOf(answers, {
      binningFunction: (answer) => opinions.get(answer) ?? 'positive',
    });
    assert.deepEqual(absolutes(second), [['neutral', 3], ['positive', 3], ['negative', 1]]);
  });

  test('groups numbers with a function', async () => {
    const binningFunction = (age: number) => (age < 18 ? 'minor' : age < 65 ? 'adult' : 'senior');
    const ages = [15, 25, 35, 45, 70, 80, 16, 30];
    const distribution = await histogramOf(ages, { binningFunction }, 'INT');
    assert.deepEqual(absolutes(distribution), [['adult', 4], ['minor', 2], ['senior', 2]]);
  });

  test('sums another column', async () => {
    const analyzer = new Histogram('product', { aggregate: { sum: 'units' } });
    const distribution = await valueOf(analyzer, getDateDf());
    assert.deepEqual(
      absolutes(distribution),
      [['Electronics', 60], ['Furniture', 55], ['Cosmetics', 20]],
    );
    assert.deepEqual(
      ratios(distribution),
      [['Electronics', 60 / 135], ['Furniture', 55 / 135], ['Cosmetics', 20 / 135]],
    );
  });

  test('sums NULL as 0', async () => {
    const data = table('category STRING, sales INT', [
      ['Electronics', 100],
      [null, 999],
      ['Electronics', 200],
      ['Furniture', null],
      ['Electronics', 300],
      ['Furniture', 250],
      ['Cosmetics', 75],
      [null, 888],
    ]);
    const analyzer = new Histogram('category', { aggregate: { sum: 'sales' } });
    assert.deepEqual(
      absolutes(await valueOf(analyzer, data)),
      [[NULL_VALUE, 1887], ['Electronics', 600], ['Furniture', 250], ['Cosmetics', 75]],
    );
  });

  test('sums numbers only', async () => {
    const analyzer = new Histogram('att1', { aggregate: { sum: 'item' } });
    assertFailed(await analyzer.calculate(getDfFull()), 'WRONG_COLUMN_TYPE');
  });
});

describe('Histogram with details for some values', () => {
  test('counts the rows of all other values together', async () => {
    const values = repeated({ A: 5, B: 4, C: 3, D: 2, E: 1 });
    const distribution = await histogramOf(values, { maxDetailBins: 3 });
    assert.deepEqual(absolutes(distribution), [['A', 5], ['B', 4], ['C', 3]]);
    assert.deepEqual([distribution.numberOfBins, distribution.tailCount], [5, 3]);
    assert.throws(() => distribution.get('D'), { code: 'INVALID_ARGUMENT' });
  });

  test('has no other rows when there are details for all', async () => {
    for (const maxDetailBins of [10, 3]) {
      const distribution = await histogramOf(repeated({ A: 2, B: 2, C: 1 }), { maxDetailBins });
      assert.deepEqual([distribution.values.size, distribution.tailCount], [3, 0]);
    }
  });

  test('can be about a single value', async () => {
    const values = repeated({ A: 3, B: 2, C: 1 });
    const distribution = await histogramOf(values, { maxDetailBins: 1 });
    assert.deepEqual(absolutes(distribution), [['A', 3]]);
    assert.equal(distribution.tailCount, 3);
  });

  test('NULL is a value like any other', async () => {
    const distribution = await histogramOf(['A', 'A', 'B', null, 'C', null], { maxDetailBins: 2 });
    assert.deepEqual(absolutes(distribution), [['A', 2], [NULL_VALUE, 2]]);
    assert.equal(distribution.tailCount, 2);
  });

  test('sums the other rows too', async () => {
    const data = table('category STRING, amount INT', [
      ['A', 100],
      ['A', 200],
      ['B', 50],
      ['B', 75],
      ['C', 10],
      ['D', 5],
    ]);
    const analyzer = new Histogram('category', { maxDetailBins: 2, aggregate: { sum: 'amount' } });
    const distribution = await valueOf(analyzer, data);
    assert.deepEqual(absolutes(distribution), [['A', 300], ['B', 125]]);
    assert.equal(distribution.tailCount, 15);
  });

  test('there can be more other rows than of the most frequent value', async () => {
    const rare = Array.from({ length: 100 }, (_, i) => `Rare${i % 50}`);
    const values = [...repeated({ Top1: 10, Top2: 8, Top3: 6 }), ...rare];
    const distribution = await histogramOf(values, { maxDetailBins: 3 });
    assert.deepEqual(absolutes(distribution), [['Top1', 10], ['Top2', 8], ['Top3', 6]]);
    assert.equal(distribution.tailCount, 100);
  });

  test('takes equally frequent values in alphabetical order', async () => {
    const values = repeated({ Banana: 2, Apple: 2, Cherry: 2, Date: 2 });
    const distribution = await histogramOf(values, { maxDetailBins: 2 });
    assert.deepEqual(absolutes(distribution), [['Apple', 2], ['Banana', 2]]);
    assert.equal(distribution.tailCount, 4);
  });

  test('has ratios of all rows', async () => {
    const distribution = await histogramOf(repeated({ A: 5, B: 3, C: 2 }), { maxDetailBins: 2 });
    assert.deepEqual(ratios(distribution), [['A', 0.5], ['B', 0.3]]);
  });

  test('of the filtered rows only', async () => {
    const data = table('id INT, category STRING', [
      [1, 'A'],
      [2, 'A'],
      [3, 'A'],
      [4, 'B'],
      [5, 'B'],
      [6, 'C'],
      [7, 'C'],
      [8, 'D'],
    ]);
    const analyzer = new Histogram('category', { maxDetailBins: 2, where: 'id <= 6' });
    const distribution = await valueOf(analyzer, data);
    assert.deepEqual(absolutes(distribution), [['A', 3], ['B', 2]]);
    assert.deepEqual([distribution.numberOfBins, distribution.tailCount], [3, 1]);
  });

  test('of values that a function groups', async () => {
    const names = new Map([['USA', 'US'], ['GB', 'UK']]);
    const countries = ['US', 'USA', 'UK', 'GB', 'France', 'Germany', 'Italy'];
    const distribution = await histogramOf(countries, {
      binningFunction: (country) => names.get(country) ?? country,
      maxDetailBins: 2,
    });
    assert.deepEqual(absolutes(distribution), [['UK', 2], ['US', 2]]);
    assert.equal(distribution.tailCount, 3);
  });

  test('gives details for 1 to 1000 values', async () => {
    const create = (maxDetailBins: number) => new Histogram('att1', { maxDetailBins });
    const data = getDfFull();
    assertFailed(
      await create(1001).calculate(data),
      'ILLEGAL_ANALYZER_PARAMETER',
      'Cannot return histogram values for more than 1000 values',
    );
    assertFailed(
      await create(0).calculate(data),
      'ILLEGAL_ANALYZER_PARAMETER',
      'maxDetailBins must be at least 1',
    );
    assert.equal((await create(1000).calculate(data)).success, true);
  });
});

describe('metrics of a histogram', () => {
  const names = async (options: HistogramOptions) => {
    const data = column('v STRING', ['A', 'A', 'A', 'B', 'B', 'C']);
    const metric = await new Histogram('v', options).calculate(data);
    return metric.flatten().map(({ name, value }) => [name, value]);
  };

  test('include the number of other rows', async () => {
    assert.deepEqual(await names({ maxDetailBins: 1 }), [
      ['Histogram.bins', 3],
      ['Histogram.abs.A', 3],
      ['Histogram.ratio.A', 0.5],
      ['Histogram.tailCount', 3],
    ]);
  });

  test('do not mention other rows when there are none', async () => {
    assert.deepEqual(await names({}), [
      ['Histogram.bins', 3],
      ['Histogram.abs.A', 3],
      ['Histogram.ratio.A', 0.5],
      ['Histogram.abs.B', 2],
      ['Histogram.ratio.B', 2 / 6],
      ['Histogram.abs.C', 1],
      ['Histogram.ratio.C', 1 / 6],
    ]);
  });
});
