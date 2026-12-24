import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Histogram, NULL_VALUE } from '../../src/analyzers/histogram.ts';
import type { BinData, DistributionBinned } from '../../src/metrics/distribution.ts';
import { AnalysisRunner } from '../../src/runners/analysis-runner.ts';
import { getDfCompleteAndInCompleteColumns } from '../fixtures.ts';
import { table } from '../helpers.ts';
import { check, equals, messagesOf, resultsOf, statusesOf } from './helpers.ts';

const frequencies = ({ bins }: DistributionBinned) => bins.map(({ frequency }) => frequency);
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
const mostFrequent = ({ bins }: DistributionBinned): BinData =>
  bins.reduce((best, bin) => (bin.frequency > best.frequency ? bin : best));

describe('values and their frequencies', () => {
  const data = getDfCompleteAndInCompleteColumns();

  test('of all rows', async () => {
    const tested = check()
      .hasNumberOfDistinctValues('att1', (bins) => bins < 10)
      .hasHistogramValues('att1', (values) => values.get('a').absolute === 4)
      .hasHistogramValues('att1', (values) => values.get('b').absolute === 2)
      .hasHistogramValues('att1', (values) => values.get('a').ratio === 4 / 6)
      .hasHistogramValues('att1', (values) => values.get('b').ratio === 2 / 6)
      .hasHistogramValues('att1', ({ values }) => !values.has('nonexistent'));
    assert.deepEqual(await messagesOf(data, tested), Array(6).fill(''));
  });

  test('with a filter', async () => {
    const tested = check()
      .hasHistogramValues('att1', (values) => values.get('a').absolute === 3)
      .where('att2 is not null')
      .hasHistogramValues('att1', (values) => values.get('b').absolute === 1)
      .where('att2 is not null')
      .hasHistogramValues('att1', (values) => values.get('a').absolute >= 1)
      .where("att2 = 'f'")
      .hasHistogramValues('att2', (values) => values.get('f').absolute >= 2)
      .where("att1 in ('a', 'b')");
    assert.deepEqual(await messagesOf(data, tested), ['', '', '', '']);
  });

  test('with NULLs', async () => {
    const tested = check()
      .hasNumberOfDistinctValues('att2', equals(3))
      .hasNumberOfDistinctValues('att2', equals(2))
      .where("att1 = 'a'")
      .hasHistogramValues('att2', (values) => values.get('f').absolute === 3)
      .hasHistogramValues('att2', (values) => values.get('d').absolute === 1)
      .hasHistogramValues('att2', (values) => values.get(NULL_VALUE).absolute === 2)
      .hasHistogramValues('att2', (values) => values.get('f').ratio === 3 / 6)
      .hasHistogramValues('att2', (values) => values.get('d').ratio === 1 / 6)
      .hasHistogramValues('att2', (values) => values.get(NULL_VALUE).ratio === 2 / 6);
    assert.deepEqual(await messagesOf(data, tested), Array(8).fill(''));
  });

  test('with a limit on the details', async () => {
    const tested = check()
      .hasHistogramValues('att1', (values) => values.get('a').absolute === 4, { maxDetailBins: 10 })
      .hasHistogramValues('att2', (values) => values.get('f').absolute === 3, { maxDetailBins: 5 })
      .hasHistogramValues('att2', ({ values }) => !values.has('d'), { maxDetailBins: 1 });
    assert.deepEqual(await messagesOf(data, tested), ['', '', '']);
  });

  test('of a second column that is not looked at', async () => {
    const numbers = table('category STRING, value INT', [
      ['a', 10],
      ['a', 20],
      ['b', 30],
      ['b', 40],
    ]);
    const tested = check().hasHistogramValues('category', (all) => all.get('a').absolute === 2);
    assert.deepEqual(await messagesOf(numbers, tested), ['']);
  });

  test('of a column that does not exist', async () => {
    const tested = check().hasNumberOfDistinctValues('unKnownColumn', equals(3));
    assert.deepEqual(await statusesOf(data, tested), ['error']);
    const message = 'Input data does not include column unKnownColumn!';
    assert.deepEqual(await messagesOf(data, tested), [message]);
  });

  test("of a column named 'count'", async () => {
    const counts = table('id STRING, count INT', [['id_0', 1], ['id_1', 2], ['id_2', 3]]);
    const tested = check().hasNumberOfDistinctValues('count', equals(3));
    assert.deepEqual(await messagesOf(counts, tested), ['']);

    const sums = table('category STRING, value INT, count INT', [
      ['a', 10, 1],
      ['a', 20, 2],
      ['b', 30, 3],
    ]);
    const histogram = new Histogram('category', { aggregate: { sum: 'value' } });
    const metrics = await AnalysisRunner.onData(sums).addAnalyzer(histogram).run();
    const values = metrics.metric(histogram)!.get();
    assert.deepEqual([values.get('a').absolute, values.get('b').absolute], [30, 30]);
  });
});

describe('numbers in intervals of the same width', () => {
  const values = [
    10, 12, 15, 18, 20, 25, 28, 30, 32, 35, 40, 42, 45, 48, 50, 55, 58, 60, 65, null,
  ];
  const data = table('id INT, value DOUBLE', values.map((value, i) => [i + 1, value]));
  const five = { binCount: 5 };

  test('without a filter', async () => {
    const tested = check()
      .hasHistogramBinnedValues('value', ({ bins }) => bins[0].frequency >= 1, five)
      .hasHistogramBinnedValues('value', ({ bins }) => bins[2].ratio >= 0, five)
      .hasHistogramBinnedValues('value', ({ bins }) => bins[4].frequency >= 0, five)
      .hasHistogramBinnedValues('value', ({ nullCount }) => nullCount > 0, five)
      .hasHistogramBinnedValues('value', ({ nullCount }) => nullCount === 1, five)
      .hasHistogramBinnedValues(
        'value',
        (all) => frequencies(all).filter((frequency) => frequency > 0).length >= 3,
        five,
      )
      .hasHistogramBinnedValues('value', (all) => Math.max(...frequencies(all)) > 2, five)
      .hasHistogramBinnedValues('value', (all) => Math.max(...frequencies(all)) <= 20, five)
      .hasHistogramBinnedValues(
        'value',
        ({ bins }) =>
          bins
            .filter(({ binStart, binEnd }) => binStart >= 20 && binEnd <= 40)
            .reduce((total, { frequency }) => total + frequency, 0) >= 2,
        five,
      )
      .hasHistogramBinnedValues('value', ({ bins }) => bins[0].binStart <= 15, five)
      .hasHistogramBinnedValues('value', ({ bins }) => bins[4].binEnd >= 60, five)
      .hasHistogramBinnedValues('value', (all) => mostFrequent(all).binStart >= 0, five)
      .hasHistogramBinnedValues('value', (all) => sum(frequencies(all).slice(0, 2)) >= 1, five)
      .hasHistogramBinnedValues('value', (all) => Math.min(...frequencies(all)) >= 0, five)
      .hasHistogramBinnedBins('value', (count) => count >= 5, five)
      .hasHistogramBinnedValues('value', ({ numberOfBins }) => numberOfBins >= 5, five)
      .hasHistogramBinnedValues(
        'value',
        ({ bins }) => bins.every(({ binStart, binEnd }) => binEnd > binStart),
        five,
      );
    assert.deepEqual(await messagesOf(data, tested), Array(17).fill(''));
  });

  test('the exact intervals', async () => {
    let bins: readonly BinData[] = [];
    const tested = check().hasHistogramBinnedValues(
      'value',
      (all) => {
        bins = all.bins;
        return true;
      },
      five,
    );
    await resultsOf(data, tested);
    assert.deepEqual(bins, [
      { binStart: 10, binEnd: 21, frequency: 5, ratio: 0.25 },
      { binStart: 21, binEnd: 32, frequency: 3, ratio: 0.15 },
      { binStart: 32, binEnd: 43, frequency: 4, ratio: 0.2 },
      { binStart: 43, binEnd: 54, frequency: 3, ratio: 0.15 },
      { binStart: 54, binEnd: 65, frequency: 4, ratio: 0.2 },
    ]);
  });

  test('with a filter', async () => {
    const tested = check()
      .hasHistogramBinnedValues('value', (all) => Math.max(...frequencies(all)) > 0, five)
      .where('id <= 10')
      .hasHistogramBinnedBins('value', (count) => count >= 3, five)
      .where('value > 20');
    assert.deepEqual(await messagesOf(data, tested), ['', '']);
  });

  test('of a few rows', async () => {
    const few = table('id INT, value DOUBLE, weight INT', [
      [1, 10, 5],
      [2, 15, 3],
      [3, 25, 7],
      [4, 35, 2],
      [5, 45, 8],
    ]);
    const three = { binCount: 3 };
    const tested = check()
      .hasHistogramBinnedValues('value', (all) => Math.max(...frequencies(all)) > 0, three)
      .hasHistogramBinnedValues('value', (all) => Math.min(...frequencies(all)) >= 0, three);
    assert.deepEqual(await messagesOf(few, tested), ['', '']);
  });

  test('assertions that are not met', async () => {
    const tested = check()
      .hasHistogramBinnedValues('value', ({ bins }) => bins.length === 0, five)
      .hasHistogramBinnedBins('value', equals(0), five);
    const [{ status, constraintResults }] = await resultsOf(data, tested);
    assert.equal(status, 'error');
    assert.deepEqual(constraintResults.map((result) => result.status), ['failure', 'failure']);
  });
});

describe('numbers in given intervals', () => {
  const incomes = [
    [25000, 35000, 120000, 150000, 65000, 200000],
    [45000, 55000, 75000, 85000, 95000, null],
  ].flat();
  const data = table('id INT, income DOUBLE', incomes.map((income, i) => [i + 1, income]));
  const edges = { customEdges: [0, 40000, 100000, 300000] };

  test('without a filter', async () => {
    const tested = check()
      .hasHistogramBinnedValues('income', ({ bins }) => bins[0].frequency >= 1, edges)
      .hasHistogramBinnedValues('income', ({ bins }) => bins[1].frequency >= 3, edges)
      .hasHistogramBinnedValues('income', ({ bins }) => bins[2].frequency >= 1, edges)
      .hasHistogramBinnedValues('income', ({ nullCount }) => nullCount > 0, edges)
      .hasHistogramBinnedValues('income', ({ nullCount }) => nullCount === 1, edges)
      .hasHistogramBinnedValues('income', (all) => Math.min(...frequencies(all)) > 0, edges)
      .hasHistogramBinnedValues('income', (all) => Math.max(...frequencies(all)) >= 6, edges)
      .hasHistogramBinnedValues('income', (all) => Math.max(...frequencies(all)) <= 10, edges)
      .hasHistogramBinnedValues('income', ({ bins }) => bins[0].binStart === 0, edges)
      .hasHistogramBinnedValues('income', ({ bins }) => bins[0].binEnd === 40000, edges)
      .hasHistogramBinnedValues('income', ({ bins }) => bins[1].binStart === 40000, edges)
      .hasHistogramBinnedValues('income', ({ bins }) => bins[2].binEnd === 300000, edges)
      .hasHistogramBinnedValues('income', (all) => mostFrequent(all).binStart >= 40000, edges)
      .hasHistogramBinnedValues('income', (all) => Math.min(...frequencies(all)) >= 0, edges)
      .hasHistogramBinnedValues('income', (all) => sum(frequencies(all)) >= 11, edges)
      .hasHistogramBinnedBins('income', (count) => count >= 3)
      .hasHistogramBinnedValues('income', ({ numberOfBins }) => numberOfBins >= 3, edges)
      .hasHistogramBinnedValues(
        'income',
        ({ bins }) => bins.every(({ binStart, binEnd }) => binEnd > binStart),
        edges,
      )
      .hasHistogramBinnedValues('income', (all) => `${frequencies(all)}` === '2,6,3', edges);
    assert.deepEqual(await messagesOf(data, tested), Array(19).fill(''));
  });

  test('with a filter', async () => {
    const tested = check()
      .hasHistogramBinnedValues('income', (all) => Math.max(...frequencies(all)) > 0, edges)
      .where('id <= 6')
      .hasHistogramBinnedBins('income', (count) => count >= 2)
      .where('income > 100000');
    assert.deepEqual(await messagesOf(data, tested), ['', '']);
  });

  test('assertions that are not met', async () => {
    const tested = check()
      .hasHistogramBinnedValues('income', ({ bins }) => bins.length === 0, edges)
      .hasHistogramBinnedBins('income', equals(0));
    const [{ status, constraintResults }] = await resultsOf(data, tested);
    assert.equal(status, 'error');
    assert.deepEqual(constraintResults.map((result) => result.status), ['failure', 'failure']);
  });
});
