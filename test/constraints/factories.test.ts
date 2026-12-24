import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Completeness } from '../../src/analyzers/counts.ts';
import { HistogramBinned } from '../../src/analyzers/histogram-binned.ts';
import { ApproxQuantile } from '../../src/analyzers/quantiles.ts';
import { isOne } from '../../src/checks/check.ts';
import { AnalysisBasedConstraint, type Constraint } from '../../src/constraints/constraint.ts';
import {
  approxCountDistinctConstraint,
  approxQuantileConstraint,
  type Assertion,
  completenessConstraint,
  correlationConstraint,
  dataTypeConstraint,
  duplicateRowCountConstraint,
  histogramBinConstraint,
  histogramBinnedBinConstraint,
  histogramBinnedConstraint,
  histogramConstraint,
  interquartileRangeConstraint,
  kurtosisConstraint,
  maxConstraint,
  maxLengthConstraint,
  meanConstraint,
  minConstraint,
  minLengthConstraint,
  mutualInformationConstraint,
  rangeConstraint,
  skewnessConstraint,
  standardDeviationConstraint,
  sumConstraint,
  varianceConstraint,
  zerosCountConstraint,
} from '../../src/constraints/factories.ts';
import type { Dataset } from '../../src/data/dataset.ts';
import type { DistributionBinned } from '../../src/metrics/distribution.ts';
import {
  getDfMissing,
  getDfWithConditionallyInformativeColumns,
  getDfWithConditionallyUninformativeColumns,
  getDfWithNumericValues,
  getDfWithVariableStringLengthValues,
} from '../fixtures.ts';
import { column, table } from '../helpers.ts';
import { calculate } from './calculate.ts';

const equals =
  (expected: number): Assertion =>
  (value) =>
    value === expected;
const differs =
  (expected: number): Assertion =>
  (value) =>
    value !== expected;
const unmet = (value: string) => `Value: ${value} does not meet the constraint requirement!`;

/** Tests constraints whose assertion holds. */
async function succeed(data: Dataset, ...constraints: Constraint[]): Promise<void> {
  for (const constraint of constraints) {
    const { status, message } = await calculate(constraint, data);
    assert.deepEqual([status, message], ['success', undefined], String(constraint));
  }
}

/** Tests a constraint that fails. */
async function fail(data: Dataset, constraint: Constraint, expected: string): Promise<void> {
  const { status, message } = await calculate(constraint, data);
  assert.deepEqual([status, message], ['failure', expected]);
}

test('completeness', async () => {
  const data = getDfMissing();
  await succeed(
    data,
    completenessConstraint('att1', equals(0.5)),
    completenessConstraint('att2', equals(0.75)),
  );
  await fail(data, completenessConstraint('att1', differs(0.5)), unmet('0.5'));
  await fail(data, completenessConstraint('att2', differs(0.75)), unmet('0.75'));
});

test('approximate quantiles as exact as asked', () => {
  const { analyzer } = approxQuantileConstraint('a', 0.5, isOne, { relativeError: 0, where: 'b' });
  const expected = new ApproxQuantile('a', 0.5, { relativeError: 0, where: 'b' });
  assert.equal(analyzer.key, expected.key);
});

test('intervals', () => {
  const [byDefault, overflow, custom] = [
    histogramBinnedConstraint('a', () => true),
    histogramBinnedBinConstraint('a', isOne, { includeOverflowBins: true, hint: 'hint' }),
    histogramBinnedBinConstraint('a', isOne, { customEdges: [0, 1], where: 'b' }),
  ].map(({ analyzer }) => analyzer.key);
  assert.equal(byDefault, new HistogramBinned('a', { binCount: 10 }).key);
  assert.equal(overflow, new HistogramBinned('a', { binCount: 10, includeOverflowBins: true }).key);
  assert.equal(custom, new HistogramBinned('a', { customEdges: [0, 1], where: 'b' }).key);
  const both = { binCount: 2, customEdges: [0, 1] };
  assert.throws(() => histogramBinnedConstraint('a', () => true, both), /either binCount/);
});

test('zeros count', async () => {
  await succeed(getDfWithNumericValues(), zerosCountConstraint('att2', equals(3)));
});

test('duplicate rows', async () => {
  const data = table('col1 STRING, col2 INT', [['a', 1], ['b', 2], ['a', 1], ['c', 3]]);
  const columns = ['col1', 'col2'];
  await succeed(data, duplicateRowCountConstraint(columns, equals(2)));
  await fail(data, duplicateRowCountConstraint(columns, equals(0)), unmet('2'));
});

test('histograms', async () => {
  const data = getDfMissing();
  await succeed(data, histogramBinConstraint('att1', equals(3)));
  await fail(data, histogramBinConstraint('att1', differs(3)), unmet('3'));
  const unknown = histogramConstraint(
    'att1',
    (all) => all.get('non-existent-column-value').ratio === 3,
  );
  const reason = "The distribution has no value 'non-existent-column-value'";
  await fail(data, unknown, `Can't execute the assertion: ${reason}!`);
});

describe('binned histograms', () => {
  const total = ({ bins }: DistributionBinned) =>
    bins.reduce((sum, { frequency }) => sum + frequency, 0);

  test('with intervals of the same width', async () => {
    await succeed(
      table('id INT, value DOUBLE', [[1, 10], [2, 20], [3, 30], [4, 40], [5, 50]]),
      histogramBinnedConstraint('value', ({ numberOfBins }) => numberOfBins === 10),
      histogramBinnedBinConstraint('value', equals(10)),
    );
    const { status } = await calculate(
      histogramBinnedConstraint('value', (all) => total(all) > 5),
      table('id INT, value DOUBLE', [[1, 10], [2, 20]]),
    );
    assert.equal(status, 'failure');
  });

  test('with given intervals', async () => {
    const incomes = [15000, 25000, 35000, 45000, 55000, 75000, 85000, 120000, 180000];
    const options = { customEdges: [0, 40000, 100000, 200000] };
    const bins = [
      { binStart: 0, binEnd: 40000, frequency: 3, ratio: 3 / 9 },
      { binStart: 40000, binEnd: 100000, frequency: 4, ratio: 4 / 9 },
      { binStart: 100000, binEnd: 200000, frequency: 2, ratio: 2 / 9 },
    ];
    await succeed(
      table('id INT, income DOUBLE', incomes.map((income, i) => [i + 1, income])),
      histogramBinnedConstraint('income', ({ numberOfBins }) => numberOfBins === 3, options),
      histogramBinnedBinConstraint('income', equals(3), options),
      histogramBinnedConstraint(
        'income',
        (all) => {
          assert.deepEqual(all.bins, bins);
          return true;
        },
        options,
      ),
    );
  });

  test('with given intervals that do not fit the assertion', async () => {
    const data = table('id INT, income DOUBLE', [[1, 25000], [2, 75000]]);
    const options = { customEdges: [0, 50000, 100000] };
    for (const constraint of [
      histogramBinnedConstraint('income', ({ numberOfBins }) => numberOfBins === 5, options),
      histogramBinnedConstraint('income', ({ bins }) => bins[0].frequency === 5, options),
    ]) {
      const expected =
        'Value: DistributionBinned(Vector(BinData(0.0,50000.0,1,0.5), ' +
        'BinData(50000.0,100000.0,1,0.5)),2,0) does not meet the constraint requirement!';
      await fail(data, constraint, expected);
    }
  });
});

test('mutual information of columns that say nothing about each other', async () => {
  const data = getDfWithConditionallyUninformativeColumns();
  await succeed(data, mutualInformationConstraint('att1', 'att2', equals(0)));
});

test('statistics', async () => {
  await succeed(
    getDfWithNumericValues(),
    approxQuantileConstraint('att1', 0.5, equals(3)),
    minConstraint('att1', equals(1)),
    maxConstraint('att1', equals(6)),
    rangeConstraint('att1', equals(5)),
    interquartileRangeConstraint('att1', equals(2.5)),
    meanConstraint('att1', equals(3.5)),
    sumConstraint('att1', equals(21)),
    standardDeviationConstraint('att1', equals(1.707825127659933)),
    varianceConstraint('att1', equals(2.9166666666666665)),
    skewnessConstraint('att1', equals(0)),
    kurtosisConstraint('att1', (value) => value < 0),
    approxCountDistinctConstraint('att1', equals(6)),
  );
});

test('lengths', async () => {
  await succeed(
    getDfWithVariableStringLengthValues(),
    minLengthConstraint('att1', equals(0)),
    maxLengthConstraint('att1', equals(4)),
  );
});

test('correlation', async () => {
  await succeed(
    getDfWithConditionallyInformativeColumns(),
    correlationConstraint('att1', 'att2', equals(1)),
  );
  await succeed(
    getDfWithConditionallyUninformativeColumns(),
    correlationConstraint('att1', 'att2', Number.isNaN),
  );
});

test('data types', async () => {
  await succeed(
    column('column DOUBLE', [1, 2]),
    dataTypeConstraint('column', 'fractional', equals(1)),
  );
  await succeed(
    column('column STRING', ['1', '2.0']),
    dataTypeConstraint('column', 'fractional', equals(0.5)),
    dataTypeConstraint('column', 'numeric', equals(1)),
  );
});

test('assertions on any analyzer', async () => {
  const data = getDfMissing();
  const [att1, att2] = [new Completeness('att1'), new Completeness('att2')];
  await succeed(
    data,
    new AnalysisBasedConstraint(att1, (value) => value > 0.4),
    new AnalysisBasedConstraint(att2, (value) => value > 0.7),
  );
  await fail(data, new AnalysisBasedConstraint(att1, (value) => value < 0.4), unmet('0.5'));
  await fail(data, new AnalysisBasedConstraint(att2, (value) => value < 0.7), unmet('0.75'));
});
