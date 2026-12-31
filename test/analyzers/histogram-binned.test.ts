import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  BinnedFrequencies,
  HistogramBinned,
  type HistogramBinnedOptions,
} from '../../src/analyzers/histogram-binned.ts';
import type { DistributionBinned } from '../../src/metrics/distribution.ts';
import { assertClose, assertFailed, column, table, valueOf } from '../helpers.ts';

const INTEGERS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 15, 20, 25, 30];

const binned = (values: unknown[], options: HistogramBinnedOptions, type = 'DOUBLE') =>
  valueOf(new HistogramBinned('v', options), column(`v ${type}`, values));

const frequencies = ({ bins }: DistributionBinned) => bins.map(({ frequency }) => frequency);

const intervals = (distribution: DistributionBinned) =>
  distribution.bins.map((_, i) => distribution.getInterval(i));

/** The bounds of the bins, each of them once. */
const edgesOf = ({ bins }: DistributionBinned) => [
  bins[0].binStart,
  ...bins.map(({ binEnd }) => binEnd),
];

function assertEdges(distribution: DistributionBinned, expected: number[]): void {
  const edges = edgesOf(distribution);
  assert.equal(edges.length, expected.length);
  edges.forEach((edge, i) => assertClose(edge, expected[i], 0.01));
  assert.equal(edges[0], expected[0]);
  assert.equal(edges.at(-1), expected.at(-1));
}

describe('HistogramBinned with bins of equal width', () => {
  test('puts a value on a rounded edge in the bin starting there', async () => {
    const histogram = await binned([10, 10.1, 10.3], { binCount: 3 });
    assert.equal(histogram.get(1).binStart, 10.1);
    assert.deepEqual(frequencies(histogram), [1, 1, 1]);
  });

  test('keeps a value just below an edge in the preceding bin', async () => {
    const histogram = await binned([0, 0.49999999999999994, 0.5, 1], { binCount: 6 });
    assert.equal(histogram.get(3).binStart, 0.5);
    assert.deepEqual(frequencies(histogram), [1, 0, 1, 1, 0, 1]);
  });

  test('keeps finite endpoints and assigns values across an overflowing span', async () => {
    const values = [-1e308, -5e307, 0, 5e307, 1e308];
    const histogram = await binned(values, { binCount: 4 });
    assert.deepEqual(edgesOf(histogram), values);
    assert.deepEqual(frequencies(histogram), [1, 1, 1, 2]);
    const outer = await binned(values, { binCount: 6, includeOverflowBins: true });
    assert.deepEqual(edgesOf(outer), [-Infinity, ...values, Infinity]);
    assert.deepEqual(frequencies(outer), [0, 1, 1, 1, 2, 0]);
  });

  test('uses the observed maximum when multiplying a rounded width changes it', async () => {
    const max = Number.MAX_VALUE;
    const large = await binned([0, 1, max], { binCount: 3 });
    assert.equal(edgesOf(large).at(-1), max);
    assert.deepEqual(frequencies(large), [2, 0, 1]);
    const tiny = Number.MIN_VALUE;
    const small = await binned([0, tiny, 2 * tiny, 3 * tiny], { binCount: 2 });
    assert.deepEqual(edgesOf(small), [0, 2 * tiny, 3 * tiny]);
    assert.deepEqual(frequencies(small), [2, 2]);
  });

  test('of integers', async () => {
    const distribution = await binned(INTEGERS, { binCount: 5 }, 'INT');
    assert.equal(distribution.numberOfBins, 5);
    assertEdges(distribution, [1, 6.8, 12.6, 18.4, 24.2, 30]);
    assert.deepEqual(frequencies(distribution), [6, 4, 1, 1, 2]);
    assert.deepEqual(
      distribution.bins.map(({ ratio }) => ratio),
      [6 / 14, 4 / 14, 1 / 14, 1 / 14, 2 / 14],
    );
    assert.deepEqual(intervals(distribution), [
      '[1.00, 6.80)',
      '[6.80, 12.60)',
      '[12.60, 18.40)',
      '[18.40, 24.20)',
      '[24.20, 30.00]',
    ]);
  });

  test('repeats the counts when it does not compute ratios', async () => {
    const options = { binCount: 5, computeFrequenciesAsRatio: false };
    const distribution = await binned(INTEGERS, options, 'INT');
    assert.deepEqual(frequencies(distribution), [6, 4, 1, 1, 2]);
    assert.deepEqual(distribution.bins.map(({ ratio }) => ratio), [6, 4, 1, 1, 2]);
  });

  test('of fractions', async () => {
    const values = [1.1, 2.5, 3.7, 4.2, 5.8, 6.3, 7.9, 8.1, 9.4, 10.6];
    const distribution = await binned(values, { binCount: 3 });
    assertEdges(distribution, [1.1, 4.27, 7.43, 10.6]);
    assert.deepEqual(frequencies(distribution), [4, 2, 4]);
    assert.deepEqual(intervals(distribution), ['[1.10, 4.27)', '[4.27, 7.43)', '[7.43, 10.60]']);
  });

  test('counts NULLs apart from the bins', async () => {
    const distribution = await binned([1, null, 3, null, 5, 7, null, 9], { binCount: 3 });
    assert.equal(distribution.numberOfBins, 3);
    assertEdges(distribution, [1, 3.67, 6.33, 9]);
    assert.deepEqual(frequencies(distribution), [2, 1, 2]);
    assert.deepEqual(distribution.bins.map(({ ratio }) => ratio), [2 / 8, 1 / 8, 2 / 8]);
    assert.equal(distribution.nullCount, 3);
  });

  test('has no bins without any number', async () => {
    const distribution = await binned([null, null, null, null], { binCount: 3 });
    assert.deepEqual(distribution.bins, []);
    assert.deepEqual([distribution.numberOfBins, distribution.nullCount], [0, 4]);
  });

  test('has empty bins where there are no numbers', async () => {
    const distribution = await binned([1, null, 9, null], { binCount: 5 });
    assert.equal(distribution.numberOfBins, 5);
    assert.deepEqual(frequencies(distribution), [1, 0, 0, 0, 1]);
    assert.equal(distribution.nullCount, 2);
  });

  test('sums another column, with NULL as 0', async () => {
    const analyzer = new HistogramBinned('price', { binCount: 3, aggregate: { sum: 'revenue' } });
    const schema = 'price DOUBLE, revenue INT';
    const first = await valueOf(
      analyzer,
      table(schema, [[100, 50], [150, 75], [250, 100], [300, 125], [450, 200], [500, 250]]),
    );
    assertEdges(first, [100, 233.33, 366.67, 500]);
    assert.deepEqual(frequencies(first), [125, 225, 450]);
    const second = await valueOf(
      analyzer,
      table(schema, [
        [100, 50],
        [null, 999],
        [150, 75],
        [250, null],
        [300, 125],
        [450, 200],
        [null, 888],
      ]),
    );
    assertEdges(second, [100, 216.67, 333.33, 450]);
    assert.deepEqual(frequencies(second), [125, 125, 200]);
    assert.equal(second.nullCount, 1887);
  });

  test('has a single bin when all numbers are the same', async () => {
    const equal = await binned([5, null, 5, null, 5], { binCount: 10 });
    assert.deepEqual(edgesOf(equal), [5, 5]);
    assert.deepEqual(frequencies(equal), [3]);
    assert.equal(equal.nullCount, 2);
    const overflow = await binned([5, 5, 5], { binCount: 5, includeOverflowBins: true });
    assert.equal(overflow.numberOfBins, 3);
    assert.deepEqual(edgesOf(overflow), [-Infinity, 5, 5, Infinity]);
    assert.deepEqual(frequencies(overflow), [0, 3, 0]);
  });
});

describe('HistogramBinned with custom edges', () => {
  test('of integers', async () => {
    const distribution = await binned(INTEGERS, { customEdges: [0, 5, 10, 20, 35] }, 'INT');
    assert.equal(distribution.numberOfBins, 4);
    assert.deepEqual(edgesOf(distribution), [0, 5, 10, 20, 35]);
    assert.deepEqual(frequencies(distribution), [4, 5, 2, 3]);
    assert.deepEqual(
      intervals(distribution),
      ['[0.00, 5.00)', '[5.00, 10.00)', '[10.00, 20.00)', '[20.00, 35.00]'],
    );
  });

  test('of fractions', async () => {
    const values = [1.1, 2.5, 3.7, 4, 4.2, 5.8, 6.3, 7, 7.9, 8.1, 9.4, 10.6];
    const distribution = await binned(values, { customEdges: [1, 4, 7, 11] });
    assert.deepEqual(frequencies(distribution), [3, 4, 5]);
    assert.deepEqual(intervals(distribution), ['[1.00, 4.00)', '[4.00, 7.00)', '[7.00, 11.00]']);
  });

  const cases: [name: string, values: (number | null)[], edges: number[], counts: number[]][] = [
    ['numbers close to an edge', [9.999999999, 10, 10.000000001], [0, 10, 20], [1, 2]],
    ['some NULLs', [1, null, 3, null, 5, 7, null, 9], [0, 4, 8, 10], [2, 2, 1]],
    ['many numbers on the edges', [5, 5, 5, 10, 10, 15], [0, 5, 10, 20], [0, 3, 3]],
    ['a single bin', [1, 2, 3, 4, 5], [0, 10], [5]],
    ['negative edges', [-10, -5, 0, 5, 10], [-15, -2, 3, 12], [2, 1, 2]],
    ['the outer edges', [0, 5, 10, 15, 20], [0, 5, 10, 20], [1, 1, 3]],
    ['gaps', [1, 19], [0, 5, 10, 15, 20], [1, 0, 0, 1]],
    ['unsorted edges', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], [10, 0, 5], [4, 6]],
    ['numbers outside of all bins', [-10, 5, null, 15, 50, null], [0, 10, 20], [1, 1]],
  ];
  for (const [name, values, customEdges, counts] of cases) {
    test(`with ${name}`, async () => {
      const distribution = await binned(values, { customEdges });
      assert.deepEqual(edgesOf(distribution), [...customEdges].sort((a, b) => a - b));
      assert.deepEqual(frequencies(distribution), counts);
      assert.equal(distribution.nullCount, values.filter((value) => value === null).length);
    });
  }
});

describe('HistogramBinned with overflow bins', () => {
  const overflow = (values: unknown[], customEdges: number[]) =>
    binned(values, { customEdges, includeOverflowBins: true });

  const cases: [name: string, values: (number | null)[], edges: number[], counts: number[]][] = [
    ['numbers outside of all bins', [-100, -50, 200, 300], [0, 10, 20], [2, 0, 0, 2]],
    ['NULLs', [-5, null, 5, 25, null], [0, 10, 20], [1, 1, 0, 1]],
    ['numbers on the edges', [0, 10, 20], [0, 10, 20], [0, 1, 2, 0]],
    ['numbers on and between the edges', [0, 5, 10, 15, 20], [0, 10, 20], [0, 2, 3, 0]],
    ['a single inner bin', [-1, 5, 15], [0, 10], [1, 1, 1]],
    ['unsorted edges', [-1, 5, 15], [10, 0], [1, 1, 1]],
    ['no rows', [], [0, 10, 20], [0, 0, 0, 0]],
    ['nothing but NULLs', [null, null, null], [0, 10, 20], [0, 0, 0, 0]],
    [
      'the largest numbers there are',
      [-Number.MAX_VALUE, -1e308, 5, 1e308, Number.MAX_VALUE],
      [0, 10],
      [2, 1, 2],
    ],
  ];
  for (const [name, values, edges, counts] of cases) {
    test(`with ${name}`, async () => {
      const distribution = await overflow(values, edges);
      const sorted = [...edges].sort((a, b) => a - b);
      assert.deepEqual(edgesOf(distribution), [-Infinity, ...sorted, Infinity]);
      assert.deepEqual(frequencies(distribution), counts);
      assert.equal(distribution.nullCount, values.filter((value) => value === null).length);
    });
  }

  test('adds them to bins of equal width', async () => {
    const options = { binCount: 5, includeOverflowBins: true };
    const distribution = await binned([1, 2, 3, 4, 5], options);
    assert.equal(distribution.numberOfBins, 5);
    assert.deepEqual([distribution.get(0).binStart, distribution.get(0).binEnd], [-Infinity, 1]);
    assert.deepEqual([distribution.get(4).binStart, distribution.get(4).binEnd], [5, Infinity]);
    assert.deepEqual(frequencies(distribution), [0, 2, 1, 2, 0]);
  });

  test('does not add edges that are there already', async () => {
    const edges = [-Infinity, 0, 10, 20, Infinity];
    const distribution = await overflow([1, 5, 20, 25], edges);
    assert.deepEqual(edgesOf(distribution), edges);
    assert.deepEqual(frequencies(distribution), [0, 2, 1, 1]);
  });

  test('writes the intervals', async () => {
    assert.deepEqual(
      intervals(await overflow([5], [0, 10])),
      ['(-Inf, 0.00)', '[0.00, 10.00]', '[10.00, Inf)'],
    );
  });

  test('sums another column, for the filtered rows only', async () => {
    const data = table('v DOUBLE, amount INT', [[-5, 100], [5, 200], [15, 300], [25, 400]]);
    const options = { customEdges: [0, 10, 20], includeOverflowBins: true };
    const sums = new HistogramBinned('v', { ...options, aggregate: { sum: 'amount' } });
    assert.deepEqual(frequencies(await valueOf(sums, data)), [100, 200, 300, 400]);
    const filtered = new HistogramBinned('v', { ...options, where: 'amount <= 200' });
    assert.deepEqual(frequencies(await valueOf(filtered, data)), [1, 1, 0, 0]);
  });
});

describe('metrics of a binned histogram', () => {
  const metrics = async (values: unknown[]) => {
    const analyzer = new HistogramBinned('v', { binCount: 2 });
    const metric = await analyzer.calculate(column('v DOUBLE', values));
    return metric.flatten().map(({ name, value }) => [name, value]);
  };

  test('include the number of NULLs, unless there are none', async () => {
    const bins = [
      ['HistogramBinned.bins', 2],
      ['HistogramBinned.abs.bin0', 1],
      ['HistogramBinned.abs.bin1', 1],
    ];
    assert.deepEqual(await metrics([1, 5]), bins);
    assert.deepEqual(
      await metrics([1, null, 5, null]),
      [...bins, ['HistogramBinned.nullCount', 2]],
    );
  });

  test('follow from a state alone', () => {
    const analyzer = new HistogramBinned('v', { customEdges: [0, 10, 20] });
    const state = new BinnedFrequencies([0, 10, 20], Float64Array.of(3, 5), 0, 8);
    assert.deepEqual(analyzer.computeMetricFrom(state).get().bins, [
      { binStart: 0, binEnd: 10, frequency: 3, ratio: 3 / 8 },
      { binStart: 10, binEnd: 20, frequency: 5, ratio: 5 / 8 },
    ]);
    assert.throws(() => state.sum(), { code: 'UNSUPPORTED' });
  });
});

describe('arguments of HistogramBinned', () => {
  test('are either a number of bins or edges', () => {
    const error = {
      code: 'INVALID_ARGUMENT',
      message: 'Must specify either binCount (equal-width) or customEdges (custom)',
    };
    assert.throws(() => new HistogramBinned('v'), error);
    assert.throws(() => new HistogramBinned('v', { binCount: 5, customEdges: [1, 2, 3] }), error);
    assert.throws(() => new HistogramBinned('v', { customEdges: [1] }), {
      code: 'INVALID_ARGUMENT',
      message: 'Custom edges must have at least 2 values',
    });
  });

  test('allow up to 1000 bins, and at least one next to the overflow', async () => {
    const data = column('v INT', [1, 2, 3]);
    const fails = async (options: HistogramBinnedOptions, message: string) =>
      assertFailed(
        await new HistogramBinned('v', options).calculate(data),
        'ILLEGAL_ANALYZER_PARAMETER',
        message,
      );
    const tooMany = 'Cannot return histogram values for more than 1000 bins';
    await fails({ binCount: 1001 }, tooMany);
    await fails({ customEdges: Array.from({ length: 1002 }, (_, i) => i) }, tooMany);
    await fails(
      { binCount: 2, includeOverflowBins: true },
      'binCount must be at least 3 when includeOverflowBins is true (2 overflow + 1 interior)',
    );
  });
});
