import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Analyzer } from '../../src/analyzers/analyzer.ts';
import { Completeness, Size } from '../../src/analyzers/counts.ts';
import { ApproxQuantiles } from '../../src/analyzers/quantiles.ts';
import { NumMatches } from '../../src/analyzers/state.ts';
import { Check } from '../../src/checks/check.ts';
import {
  AnalysisBasedConstraint,
  type AnalysisBasedConstraintOptions,
} from '../../src/constraints/constraint.ts';
import { sizeConstraint } from '../../src/constraints/factories.ts';
import type { Dataset } from '../../src/data/dataset.ts';
import { type DoubleMetric, doubleMetric, failed, succeeded } from '../../src/metrics/metric.ts';
import { AnalyzerContext } from '../../src/runners/analyzer-context.ts';
import { VerificationSuite } from '../../src/verification/suite.ts';
import { getDfMissing } from '../fixtures.ts';
import { column } from '../helpers.ts';
import { calculate } from './calculate.ts';

/** Computes 1 for columns that exist. */
class SampleAnalyzer extends Analyzer<NumMatches, DoubleMetric> {
  readonly columns: readonly [string];

  constructor(column: string) {
    super();
    this.columns = [column];
  }

  async computeStateFrom(data: Dataset): Promise<NumMatches> {
    const [column] = this.columns;
    if (!data.columns.includes(column)) {
      throw new Error(`Missing column ${column}`);
    }
    return new NumMatches(1);
  }

  computeMetricFrom(state: NumMatches): DoubleMetric {
    return doubleMetric('Column', 'sample', this.columns[0], succeeded(state.metricValue()));
  }

  toFailureMetric(error: unknown): DoubleMetric {
    return doubleMetric('Column', 'sample', this.columns[0], failed(error));
  }

  toString(): string {
    return `SampleAnalyzer(${this.columns[0]})`;
  }
}

const data = getDfMissing();
const doubled = { valuePicker: (value: number) => value * 2 };
const isOne = (value: number) => value === 1;
const isTwo = (value: number) => value === 2;
const unmet = 'Value: 1.0 does not meet the constraint requirement!';
const missing = "Missing Analysis, can't run the constraint!";

function sample(
  column: string,
  assertion: (value: number) => boolean,
  options?: AnalysisBasedConstraintOptions<number, number>,
): AnalysisBasedConstraint<number> {
  return new AnalysisBasedConstraint(new SampleAnalyzer(column), assertion, options);
}

async function contextFor(...columns: string[]): Promise<AnalyzerContext> {
  const analyzers = columns.map((column) => new SampleAnalyzer(column));
  return new AnalyzerContext(
    await Promise.all(
      analyzers.map(async (item) => [item, await item.calculate(data)] as const),
    ),
  );
}

test('analyzers become constraints of a check', async () => {
  const completeness = new Completeness('att1');
  const constraint = new AnalysisBasedConstraint(completeness, (value) => value > 1);
  const check = new Check('error', 'Completeness att1', [constraint]);
  const { status } = await new VerificationSuite().onData(data).addCheck(check).run();
  assert.equal(status, 'error');
  const size = new Check('error', 'Size', [sizeConstraint((value) => value > 0)]);
  assert.deepEqual(size.requiredAnalyzers(), [new Size()]);
});

test('assertions see the value of the metric', async () => {
  const [success, failure, error] = [
    await calculate(sample('att1', isOne), data),
    await calculate(sample('att1', (value) => value !== 1), data),
    await calculate(sample('someMissingColumn', isOne), data),
  ];
  assert.deepEqual([success.status, success.message], ['success', undefined]);
  assert.deepEqual([failure.status, failure.message], ['failure', unmet]);
  assert.deepEqual([error.status, error.message], ['failure', 'Missing column someMissingColumn']);
  assert.ok(success.metric && failure.metric && error.metric);
});

test('assertions see what the value picker returns', async () => {
  for (const [column, assertion, status] of [
    ['att1', isTwo, 'success'],
    ['att1', (value: number) => value !== 2, 'failure'],
    ['someMissingColumn', isTwo, 'failure'],
  ] as const) {
    assert.equal((await calculate(sample(column, assertion, doubled), data)).status, status);
  }
});

test('metrics come from the context', async () => {
  const context = await contextFor('att1', 'someMissingColumn');
  for (const [constraint, status] of [
    [sample('att1', isOne), 'success'],
    [sample('att1', (value) => value !== 1), 'failure'],
    [sample('someMissingColumn', (value) => value !== 1), 'failure'],
    [sample('att1', isTwo, doubled), 'success'],
  ] as const) {
    assert.equal((await constraint.evaluate(context)).status, status);
  }
  const { status, message, metric } = await sample('att1', isOne).evaluate(new AnalyzerContext([]));
  assert.deepEqual([status, message, metric], ['failure', missing, undefined]);
});

test('a value picker that fails', async () => {
  const valuePicker = (): number => {
    throw new Error('Something wrong with this picker');
  };
  const constraint = sample('att1', isOne, { valuePicker });
  const expected =
    "Can't retrieve the value to assert on: Something wrong with this picker!";
  for (const result of [
    await calculate(constraint, data),
    await constraint.evaluate(await contextFor('att1')),
  ]) {
    assert.deepEqual([result.status, result.message], ['failure', expected]);
    assert.ok(result.metric);
  }
  const { message, metric } = await constraint.evaluate(new AnalyzerContext([]));
  assert.deepEqual([message, metric], [missing, undefined]);
});

test('hints end the message', async () => {
  const constraint = sample('att1', (value) => value === 0.9, {
    hint: 'Value should be like ...!',
  });
  const { status, message, metric } = await calculate(constraint, data);
  assert.deepEqual([status, message], ['failure', `${unmet} Value should be like ...!`]);
  assert.ok(metric);
});

test('an assertion that fails', async () => {
  const constraint = sample('att1', () => {
    throw new Error('-test-');
  });
  const { status, message, metric } = await calculate(constraint, data);
  assert.deepEqual([status, message], ['failure', "Can't execute the assertion: -test-!"]);
  assert.ok(metric);
});

test('an assertion that does not say yes or no', async () => {
  const constraint = sample('att1', (() => undefined) as unknown as () => boolean);
  assert.equal(
    (await calculate(constraint, data)).message,
    "Can't execute the assertion: it returned undefined instead of true or false!",
  );
});

test('names', () => {
  const analyzer = new Size();
  const assertion = () => true;
  assert.equal(
    new AnalysisBasedConstraint(analyzer, assertion).toString(),
    'AnalysisBasedConstraint(Size(None),<function1>,None,None)',
  );
  assert.equal(
    new AnalysisBasedConstraint(analyzer, assertion, { ...doubled, hint: 'a' }).toString(),
    'AnalysisBasedConstraint(Size(None),<function1>,Some(<function1>),Some(a))',
  );
  assert.equal(
    new AnalysisBasedConstraint(analyzer, assertion, { name: 'my name' }).toString(),
    'my name',
  );
});

test('values of several quantiles in messages', async () => {
  const analyzer = new ApproxQuantiles('x', [0, 1]);
  const constraint = new AnalysisBasedConstraint(analyzer, (values) => values.size === 0);
  const { message } = await calculate(constraint, column('x INT', [1, 2]));
  assert.equal(message, unmet.replace('1.0', 'Map(0.0 -> 1.0, 1.0 -> 2.0)'));
});
