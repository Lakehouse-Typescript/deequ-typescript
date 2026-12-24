import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Dataset } from '../../src/data/dataset.ts';
import { Distribution } from '../../src/metrics/distribution.ts';
import type {
  ColumnProfile,
  NumericColumnProfile,
  ProfiledDataType,
  StandardColumnProfile,
  StringColumnProfile,
} from '../../src/profiles/column-profile.ts';
import {
  WaldIntervalStrategy,
  WilsonScoreIntervalStrategy,
} from '../../src/suggestions/intervals.ts';
import {
  CategoricalRangeRule,
  CompleteIfCompleteRule,
  type ConstraintRule,
  FractionalCategoricalRangeRule,
  HasMax,
  HasMaxLength,
  HasMean,
  HasMin,
  HasMinLength,
  HasStandardDeviation,
  NonNegativeNumbersRule,
  RetainCompletenessRule,
  RetainTypeRule,
  UniqueIfApproximatelyUniqueRule,
} from '../../src/suggestions/rules.ts';
import { check, resultsOf } from '../checks/helpers.ts';
import { getDfFull, getDfWithCategoricalColumn } from '../fixtures.ts';
import { column } from '../helpers.ts';
import { checkFromCode } from './check-from-code.ts';

function profileOf(fields: Partial<StandardColumnProfile> = {}): StandardColumnProfile {
  return {
    kind: 'standard',
    column: 'col1',
    completeness: 1,
    approximateNumDistinctValues: 100,
    dataType: 'string',
    isDataTypeInferred: false,
    ...fields,
  };
}

function numbersOf(fields: Partial<NumericColumnProfile> = {}): NumericColumnProfile {
  const statistics = { mean: 12.5, maximum: 123.7, minimum: -123.89, stdDev: 1.023 };
  return {
    ...profileOf(),
    kind: 'numeric',
    dataType: 'fractional',
    ...statistics,
    ...fields,
  } as NumericColumnProfile;
}

/** A histogram from the frequencies and ratios of values. */
function histogram(values: Record<string, readonly [absolute: number, ratio: number]>) {
  const entries = Object.entries(values).map(
    ([value, [absolute, ratio]]) => [value, { absolute, ratio }] as const,
  );
  return new Distribution(new Map(entries), entries.length);
}

/** Checks that a suggestion holds on data, and that its code does the same. */
async function assertHolds(
  rule: ConstraintRule,
  profile: ColumnProfile,
  data: Dataset,
  code: string,
  value?: number,
): Promise<void> {
  const { constraint, codeForConstraint } = rule.candidate(profile, 100);
  assert.equal(codeForConstraint, code);
  const results = await resultsOf(
    data,
    check('suggested').addConstraint(constraint),
    checkFromCode(code),
  );
  for (const { status, constraintResults } of results) {
    assert.equal(status, 'success');
    assert.equal(constraintResults.length, 1);
  }
  if (value !== undefined) {
    assert.equal(results[0].constraintResults[0].metric?.get(), value);
  }
}

describe('CompleteIfCompleteRule', () => {
  const rule = new CompleteIfCompleteRule();

  test('applies to complete columns', () => {
    assert.equal(rule.shouldBeApplied(profileOf()), true);
    assert.equal(rule.shouldBeApplied(profileOf({ completeness: 0.25 })), false);
  });

  test('suggests a constraint and its code', () =>
    assertHolds(rule, profileOf({ column: 'att1' }), getDfFull(), '.isComplete("att1")'));
});

describe('RetainCompletenessRule', () => {
  test('applies to columns that are complete enough, but not entirely', () => {
    const [complete, tenPercent, incomplete] = [1, 0.1, 0.25].map((completeness) =>
      profileOf({ completeness }),
    );
    const narrow = new RetainCompletenessRule({ minCompleteness: 0.05, maxCompleteness: 0.9 });
    const fromZero = new RetainCompletenessRule({ minCompleteness: 0 });
    const plain = new RetainCompletenessRule();
    assert.equal(plain.shouldBeApplied(complete), false);
    assert.equal(narrow.shouldBeApplied(complete), false);
    assert.equal(narrow.shouldBeApplied(tenPercent), true);
    assert.equal(fromZero.shouldBeApplied(tenPercent), true);
    assert.equal(fromZero.shouldBeApplied(incomplete), true);
    assert.equal(plain.shouldBeApplied(incomplete), true);
    assert.equal(plain.shouldBeApplied(tenPercent), false);
  });

  for (const [intervalStrategy, completeness, target] of [
    [new WaldIntervalStrategy(), 0.5, 0.4],
    [new WilsonScoreIntervalStrategy(), 0.4, 0.3],
  ] as const) {
    test(`suggests a constraint and its code with ${intervalStrategy}`, () =>
      assertHolds(
        new RetainCompletenessRule({ intervalStrategy }),
        profileOf({ column: 'att1', completeness }),
        getDfFull(),
        `.hasCompleteness("att1", (value) => value >= ${target}, ` +
          `{ hint: "It should be above ${target}!" })`,
      ));
  }

  test('says how it is configured', () => {
    const rule = new RetainCompletenessRule({ minCompleteness: 0.4, maxCompleteness: 0.6 });
    assert.equal(`${rule}`, 'RetainCompletenessRule(0.4,0.6,WaldIntervalStrategy())');
  });
});

describe('Rules for nested columns', () => {
  const nested = (completeness: number) =>
    profileOf({ column: '`a b`', dataType: 'unknown', completeness, isNested: true });
  const lists = (...values: unknown[]) => column('`a b` ARRAY<INT>', values);

  test('suggest that a complete column stays complete', () =>
    assertHolds(
      new CompleteIfCompleteRule(),
      nested(1),
      lists([1], [1, 2]),
      `.satisfies("\`a b\` IS NOT NULL", "'\`a b\`' is not null")`,
    ));

  test('suggest a lower bound for the completeness of others', () =>
    assertHolds(
      new RetainCompletenessRule(),
      nested(0.5),
      lists([1], null),
      `.satisfies("\`a b\` IS NOT NULL", "'\`a b\`' has less than 60% missing values", ` +
        `(value) => value >= 0.4, { hint: "It should be above 0.4!" })`,
    ));

  test('leave out uniqueness, which is only computed for plain columns', () => {
    const rule = new UniqueIfApproximatelyUniqueRule();
    assert.equal(rule.shouldBeApplied(nested(1), 100), false);
  });
});

describe('Percentages in descriptions', () => {
  // 1 - 0.42 is 0.5800000000000001 and 0.57 * 100 is 56.99999999999999.
  const strategyFor = (lowerBound: number) => ({
    calculateTargetConfidenceInterval: () => ({ lowerBound, upperBound: 1 }),
  });

  test('are exact', () => {
    const missing = [0.29, 0.42, 0.57].map((bound) => {
      const rule = new RetainCompletenessRule({ intervalStrategy: strategyFor(bound) });
      return rule.candidate(profileOf({ completeness: 0.6 }), 100).description;
    });
    assert.deepEqual(
      missing,
      [71, 58, 43].map((percent) => `'col1' has less than ${percent}% missing values`),
    );
    const covered = [0.29, 0.57, 0.955].map((bound) => {
      const rule = new FractionalCategoricalRangeRule({ intervalStrategy: strategyFor(bound) });
      const values = histogram({ a: [95, 0.95], b: [5, 0.05] });
      return rule.candidate(profileOf({ histogram: values }), 100).description;
    });
    assert.deepEqual(
      covered,
      ['29.0', '57.0', '95.5'].map(
        (percent) => `'col1' has value range 'a' for at least ${percent}% of values`,
      ),
    );
  });
});

describe('UniqueIfApproximatelyUniqueRule', () => {
  const rule = new UniqueIfApproximatelyUniqueRule();

  test('applies to columns with about as many distinct values as rows', () => {
    const applies = [100, 95, 91, 20].map((approximateNumDistinctValues) =>
      rule.shouldBeApplied(profileOf({ approximateNumDistinctValues }), 100),
    );
    assert.deepEqual(applies, [true, true, false, false]);
  });

  test('suggests a constraint and its code', () =>
    assertHolds(rule, profileOf({ column: 'item' }), getDfFull(), '.isUnique("item")'));
});

describe('RetainTypeRule', () => {
  const rule = new RetainTypeRule();

  test('applies to texts that look like another type', () => {
    const applies = (dataType: ProfiledDataType, isDataTypeInferred: boolean) =>
      rule.shouldBeApplied(profileOf({ dataType, isDataTypeInferred }));
    for (const dataType of ['boolean', 'fractional', 'integral'] as const) {
      assert.equal(applies(dataType, true), true, dataType);
      assert.equal(applies(dataType, false), false, dataType);
    }
    for (const dataType of ['string', 'unknown'] as const) {
      assert.equal(applies(dataType, true), false, dataType);
      assert.equal(applies(dataType, false), false, dataType);
    }
  });

  test('suggests a constraint and its code', () =>
    assertHolds(
      rule,
      profileOf({ column: 'item', dataType: 'integral', isDataTypeInferred: true }),
      getDfFull(),
      '.hasDataType("item", "integral")',
    ));

  test('suggests a type that fits whole numbers among fractions', async () => {
    const typeCounts = { unknown: 0, fractional: 1, integral: 2, boolean: 0, string: 0 };
    const profile = profileOf({
      column: 'n',
      dataType: 'fractional',
      isDataTypeInferred: true,
      typeCounts,
    });
    const data = column('n STRING', ['1', '2', '2.5']);
    await assertHolds(rule, profile, data, '.hasDataType("n", "numeric")');
    const { currentValue, description } = rule.candidate(profile);
    assert.equal(currentValue, 'DataType: Fractional');
    assert.equal(description, "'n' has type Numeric");
  });
});

const PROBLEMATIC = ["'_[a_[]}!@'", '_b%%__'];

describe('CategoricalRangeRule', () => {
  const rule = new CategoricalRangeRule();

  test('applies when at most a tenth of the values occur once', () => {
    const rest = Array.from({ length: 8 }, (_, i) => [`${i + 4}`, [4, 0]]);
    const varied = histogram({ 1: [5, 0], 2: [10, 0], 3: [1, 0], ...Object.fromEntries(rest) });
    const skewed = histogram({ 1: [17, 0.85], 2: [1, 0.05], 3: [1, 0.05], 4: [1, 0.05] });
    const flag = histogram({ 0: [6, 0.6], 1: [4, 0.4] });
    const applies = (dataType: ProfiledDataType, distribution?: Distribution) =>
      rule.shouldBeApplied(profileOf({ dataType, histogram: distribution }));
    for (const dataType of ['string', 'integral'] as const) {
      assert.equal(applies(dataType, varied), true);
      assert.equal(applies(dataType, flag), true);
      assert.equal(applies(dataType, skewed), false);
      assert.equal(applies(dataType), false);
    }
    assert.equal(applies('boolean'), false);
    assert.equal(applies('boolean', histogram({})), false);
    assert.equal(applies('string', histogram({ NullValue: [5, 1] })), false);
  });

  test('suggests a constraint and its code', () =>
    assertHolds(
      rule,
      profileOf({
        column: 'categoricalColumn',
        histogram: histogram({ [PROBLEMATIC[0]]: [4, 0.4], [PROBLEMATIC[1]]: [6, 0.6] }),
      }),
      getDfWithCategoricalColumn(10, PROBLEMATIC),
      `.isContainedIn("categoricalColumn", ["_b%%__", "'_[a_[]}!@'"])`,
    ));

  test('suggests values with quotes and backslashes that hold next to NULLs', async () => {
    const values = ["it's", '\\', '"', "'"];
    const data = column('c STRING', [...values, ...values, null]);
    const counts = Object.fromEntries(values.map((value) => [value, [2, 0.2]] as const));
    const profile = profileOf({
      column: 'c',
      completeness: 8 / 9,
      histogram: histogram({ ...counts, NullValue: [1, 0.2] }),
    });
    await assertHolds(rule, profile, data, String.raw`.isContainedIn("c", ["it's", "\\", "\"", "'"])`);
    assert.deepEqual(rule.candidate(profile).value, values);
  });

  test('lists the values in an order of choice', () => {
    const alphabetical = new CategoricalRangeRule({
      categorySorter: (categories) => [...categories].sort(([a], [b]) => (a < b ? -1 : 1)),
    });
    const profile = profileOf({ histogram: histogram({ b: [6, 0.6], a: [4, 0.4] }) });
    assert.deepEqual(rule.candidate(profile).value, ['b', 'a']);
    assert.deepEqual(alphabetical.candidate(profile).value, ['a', 'b']);
  });
});

describe('FractionalCategoricalRangeRule', () => {
  const rule = new FractionalCategoricalRangeRule();

  test('applies when few values cover most rows', () => {
    const mostly = histogram({ 1: [42, 0.42], 11: [1, 0.01], 0: [57, 0.57] });
    const entirely = histogram({ 1: [5, 0.4], 0: [10, 0.6] });
    const somewhatSkewed = histogram({ 1: [85, 0.85], 2: [7, 0.07], 3: [2, 0.07], 4: [1, 0.01] });
    const skewed = histogram({ 1: [17, 0.79], 2: [1, 0.07], 3: [1, 0.07], 4: [1, 0.07] });
    const applies = (dataType: ProfiledDataType, distribution?: Distribution) =>
      rule.shouldBeApplied(profileOf({ dataType, histogram: distribution }));
    for (const dataType of ['string', 'integral'] as const) {
      assert.equal(applies(dataType, somewhatSkewed), true);
      assert.equal(applies(dataType, mostly), true);
      assert.equal(applies(dataType, skewed), false);
      assert.equal(applies(dataType, entirely), false);
      assert.equal(applies(dataType), false);
    }
    assert.equal(applies('boolean'), false);
    assert.equal(applies('boolean', histogram({})), false);
  });

  test('suggests a constraint and its code', () =>
    assertHolds(
      rule,
      profileOf({
        column: 'categoricalColumn',
        histogram: histogram({
          [PROBLEMATIC[0]]: [6, 0.3],
          [PROBLEMATIC[1]]: [13, 0.65],
          '_b%__': [1, 0.05],
        }),
      }),
      getDfWithCategoricalColumn(10, PROBLEMATIC),
      `.isContainedIn("categoricalColumn", ["_b%%__", "'_[a_[]}!@'"], ` +
        `(value) => value >= 0.9, { hint: "It should be above 0.9!" })`,
    ));

  test('writes the values of a numeric column as numbers', async () => {
    const values = histogram({ 7: [50, 0.5], '-3': [47, 0.47], 12: [3, 0.03] });
    const codeFor = (isDataTypeInferred: boolean) => {
      const profile = profileOf({
        column: 'n',
        dataType: 'integral',
        isDataTypeInferred,
        histogram: values,
      });
      return rule.candidate(profile, 100).codeForConstraint;
    };
    const rest = `, (value) => value >= 0.93, { hint: "It should be above 0.93!" })`;
    assert.equal(codeFor(true), `.isContainedIn("n", ["7", "-3"]${rest}`);
    assert.equal(codeFor(false), `.isContainedIn("n", [7, -3]${rest}`);
    const data = Dataset.fromRows([{ n: 7 }, { n: -3 }]);
    const [result] = await resultsOf(data, checkFromCode(codeFor(false)));
    assert.equal(result.status, 'success');
  });

  test('says how it is configured', () => {
    const wide = new FractionalCategoricalRangeRule({
      targetDataCoverageFraction: 0.5,
      intervalStrategy: new WilsonScoreIntervalStrategy(),
    });
    const text = 'FractionalCategoricalRangeRule(0.5,<function1>,WilsonScoreIntervalStrategy())';
    assert.equal(`${wide}`, text);
  });
});

describe('NonNegativeNumbersRule', () => {
  const rule = new NonNegativeNumbersRule();

  test('applies when the smallest number is not below 0', () => {
    const applies = [-1.76, 0, 0.05].map((minimum) => rule.shouldBeApplied(numbersOf({ minimum })));
    assert.deepEqual(applies, [false, true, true]);
    assert.equal(rule.shouldBeApplied(profileOf()), false);
  });

  test('suggests a constraint and its code', () =>
    assertHolds(rule, numbersOf({ column: 'item' }), getDfFull(), '.isNonNegative("item")'));
});

describe('Rules for the statistics of numbers', () => {
  const rules = [new HasMax(), new HasMin(), new HasMean(), new HasStandardDeviation()];

  test('apply to numeric columns with a statistic', () => {
    for (const rule of rules) {
      assert.equal(rule.shouldBeApplied(profileOf()), false, String(rule));
      assert.equal(rule.shouldBeApplied(numbersOf({ dataType: 'integral' })), true);
      assert.equal(rule.shouldBeApplied(numbersOf({ completeness: 0.25 })), true);
      assert.equal(rule.shouldBeApplied(numbersOf({ isDataTypeInferred: true })), false);
    }
  });

  test('suggest constraints and their code', async () => {
    const data = column('x INT', [1, 4, 10]);
    const profile = numbersOf({
      column: 'x',
      dataType: 'integral',
      maximum: 10,
      minimum: 1,
      mean: 5,
      stdDev: Math.sqrt(14),
    });
    const expected = [
      ['.hasMax("x", (value) => value === 10)', 10, "'x' <= 10.0"],
      ['.hasMin("x", (value) => value === 1)', 1, "'x' >= 1.0"],
      ['.hasMean("x", (value) => value === 5)', 5, "The mean of 'x' is 5.0"],
      [
        '.hasStandardDeviation("x", (value) => value === 3.7416573867739413)',
        3.7416573867739413,
        "The standard deviation of 'x' is 3.7416573867739413",
      ],
    ] as const;
    for (const [i, [code, value, description]] of expected.entries()) {
      await assertHolds(rules[i], profile, data, code, value);
      assert.equal(rules[i].candidate(profile).description, description);
    }
  });
});

describe('Rules for the lengths of texts', () => {
  test('suggest constraints and their code', async () => {
    const profile: StringColumnProfile = {
      ...profileOf({ column: 'x' }),
      kind: 'string',
      minLength: 2,
      maxLength: 4,
    };
    const data = column('x STRING', ['ab', 'abcd', 'abc']);
    await assertHolds(
      new HasMinLength(),
      profile,
      data,
      '.hasMinLength("x", (length) => length >= 2)',
      2,
    );
    await assertHolds(
      new HasMaxLength(),
      profile,
      data,
      '.hasMaxLength("x", (length) => length <= 4)',
      4,
    );
    const { currentValue, description } = new HasMaxLength().candidate(profile);
    assert.equal(currentValue, 'MaxLength: 4.0');
    assert.equal(description, "The length of 'x' <= 4.0");
  });

  test('apply to text columns with lengths', () => {
    for (const rule of [new HasMinLength(), new HasMaxLength()]) {
      const profile = { ...profileOf(), kind: 'string', minLength: 0, maxLength: 0 } as const;
      assert.equal(rule.shouldBeApplied(profile), true);
      assert.equal(rule.shouldBeApplied(profileOf()), false);
      assert.equal(rule.shouldBeApplied(numbersOf()), false);
    }
  });
});
