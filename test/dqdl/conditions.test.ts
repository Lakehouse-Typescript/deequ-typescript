import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  CurrentDate,
  CurrentDateExpression,
  DateBasedCondition,
  type DateExpression,
  NullDateExpression,
  StaticDate,
} from '../../src/dqdl/model/date-condition.ts';
import {
  Duration,
  DurationBasedCondition,
  type DurationUnit,
} from '../../src/dqdl/model/duration-condition.ts';
import {
  AtomicNumberOperand,
  BinaryExpressionOperand,
  evaluateOperand,
  FunctionCallOperand,
  NullNumericOperand,
  NumberBasedCondition,
  type OperandEvaluator,
} from '../../src/dqdl/model/number-condition.ts';
import { conditionOf } from '../../src/dqdl/model/rule.ts';
import {
  KeywordStringOperand,
  QuotedStringOperand,
  StringBasedCondition,
  type StringConditionOperator,
  type StringKeyword,
} from '../../src/dqdl/model/string-condition.ts';
import { parseRule, parseRules, rejectsRule } from './parse.ts';

describe('numbers', () => {
  test('conditions decide on a number', () => {
    for (const [text, passing, failing] of [
      ['Completeness "colA" between 0.4 and 0.9', [0.5], [0.4, 0.3, 0.9, 0.91]],
      ['Completeness "colA" between 0.2 and 0.8', [0.4], [0.9]],
      ['Completeness "colA" not between 0.4 and 0.9', [0.4, 0.3, 0.9, 0.91], [0.5]],
      ['Completeness "colA" not in [0.4, 0.9]', [0.91], []],
      ['ColumnCorrelation "colA" "colB" between -0.2 and 1.0', [0.9, -0.19], [-0.2001]],
      ['ColumnCorrelation "colA" "colB" not between -0.2 and 1.0', [-0.2, -0.21], [-0.19]],
      ['ColumnCorrelation "colA" "colB" not in [-0.2, 1.0]', [-0.2001], []],
      ['ColumnLength "colA" in [1, 2, 3]', [], [4]],
      ['ColumnLength "colA" not in [1, 2, 3]', [4], []],
      ['ColumnLength "colA" in [1, 2, 3, 4]', [4], []],
      ['ColumnLength "colA" not in [1, 2, 3, 4]', [], [4]],
      ['ColumnValues "colA" in [1, 2, 3, 4]', [], [3.999999, 3.999]],
      ['Completeness "colA" >= 0.4', [0.4, 1], [0.39]],
      ['Completeness "colA" = 1.0', [], [0.9999999999999999]],
      ['Completeness "colA" != 1.0', [0.9999999999999999], []],
      ['DatasetMatch "reference" "colA" not between 0.1 and 1.0', [1], []],
      ['DistinctValuesCount "colA" not between 0.1 and 1.0', [1], []],
      ['Entropy "colA" <= 0.678', [0.677, -0.1], [0.679]],
      ['Entropy "colA" != 0.678', [], [0.678]],
      ['Mean "colA" != 10.0', [], [10]],
      ['RowCount != 10.0', [], [10]],
      ['StandardDeviation "colA" = 10.0', [10], []],
      ['StandardDeviation "colA" = -10000.0', [-10000], []],
      ['StandardDeviation "colA" = 99.34', [], [99.35]],
      ['StandardDeviation "colA" != 10.0', [], [10]],
      ['StandardDeviation "colA" != -10000.0', [], [-10000]],
      ['StandardDeviation "colA" != 99.34', [99.35], []],
      ['Variance "colA" = 10.0', [10], []],
      ['Variance "colA" = -10000.0', [-10000], []],
      ['Variance "colA" = 99.34', [], [99.35]],
      ['Variance "colA" != 10.0', [], [10]],
      ['Variance "colA" != -10000.0', [], [-10000]],
      ['Variance "colA" != 99.34', [99.35], []],
      ['Sum "colA" not in [5.0, 10.0]', [], [10]],
      ['Uniqueness "colA" > 0.4', [0.41], [0.4, -0.4]],
      ['Uniqueness "colA" != 0.4', [-0.4], []],
      ['Uniqueness "colA" = 1.0', [], [0.9999999999999999]],
      ['Uniqueness "colA" != 1.0', [0.9999999999999999], []],
      ['Uniqueness "colA" = 0.9999999999999998', [], [0.9999999999999999]],
      ['Uniqueness "colA" not between 0.1 and 0.5', [0.5], []],
      ['Uniqueness "colA" not in [0.1, 0.1, 0.5]', [0.3], []],
      ['UniqueValueRatio "colA" < -0.4', [-0.5, -0.41], [100.9]],
      ['UniqueValueRatio "colA" not between -0.5 and -0.4', [], [-0.41]],
      ['UniqueValueRatio "colA" not between -0.4 and -0.5', [-0.41], []],
    ] as const) {
      const rule = parseRule(text);
      const condition = conditionOf(rule, 'number');
      assert.ok(String(rule).endsWith(` ${condition}`));
      passing.forEach((metric) => assert.equal(condition.evaluate(metric), true, text));
      failing.forEach((metric) => assert.equal(condition.evaluate(metric), false, text));
    }
  });

  test('so do thresholds', () => {
    const list = 'ColumnValues "colA" in [ "A", "B"]';
    const pattern = 'ColumnValues "colA" matches "[a-zA-Z]"';
    for (const [text, threshold, metric, expected] of [
      [list, 'between 0.4 and 0.9', 0.5, true],
      [list, 'not between 0.4 and 0.9', 0.5, false],
      [list, '> 0.6', 0.59, false],
      [list, '>= 0.5', 0.5, true],
      [list, '< 0.333', 0.334, false],
      [list, '<= 0.333', 0.3, true],
      [list, '= 0.2', 0.2, true],
      [pattern, 'between 0.4 and 0.9', 0.5, true],
      [pattern, '> 0.6', 0.59, false],
      [pattern, '>= 0.5', 0.5, true],
      [pattern, '< 0.333', 0.332, true],
      [pattern, '<= 0.333', 0.3, true],
      [pattern, '= 0.2', 0.2, true],
      [pattern, '!= 0.2', 0.2, false],
      ['ColumnValues "Customer_ID" in [1,2,3,4,5,6,7,8,9]', '> 0.98', 0.979, false],
    ] as const) {
      const rule = parseRule(`${text} with threshold ${threshold}`);
      assert.equal(rule.condition?.kind, text.includes('[1,2') ? 'number' : 'string');
      assert.equal(String(rule.thresholdCondition), threshold);
      assert.ok(String(rule).endsWith(` with threshold ${threshold}`));
      assert.equal(rule.thresholdCondition?.evaluate(metric), expected, threshold);
    }
  });

  test('lists are sorted by number', () => {
    const operand = (value: string | null) =>
      value === null ? new NullNumericOperand() : new AtomicNumberOperand(value);
    for (const [operator, operands, text, sorted] of [
      ['in', ['15', '10', '20', '5'], 'in [15,10,20,5]', 'in [5,10,15,20]'],
      ['in', ['1.5', '1.0', '2.0', '0.5'], 'in [1.5,1.0,2.0,0.5]', 'in [0.5,1.0,1.5,2.0]'],
      ['not in', ['15', '10', '20', '5'], 'not in [15,10,20,5]', 'not in [5,10,15,20]'],
      ['in', ['15', '10', null, '20', '5'], 'in [15,10,NULL,20,5]', 'in [5,10,15,20,NULL]'],
      ['in', ['15', '10', null, null, '5'], 'in [15,10,NULL,NULL,5]', 'in [5,10,15,NULL,NULL]'],
      ['between', ['10', '5'], 'between 10 and 5', 'between 10 and 5'],
    ] as const) {
      const condition = new NumberBasedCondition(operator, operands.map(operand));
      assert.equal(String(condition), text);
      assert.equal(condition.toSortedString(), sorted);
    }
  });
});

describe('number expressions', () => {
  /** Knows two functions and the multiplication. */
  const evaluator: OperandEvaluator = (operand) => {
    if (operand instanceof BinaryExpressionOperand) {
      return evaluator(operand.operand1) * evaluator(operand.operand2);
    }
    if (operand instanceof FunctionCallOperand) {
      const values = operand.operands.map(evaluator);
      return operand.functionName === 'multiply'
        ? values.reduce((a, b) => a * b, 1)
        : values.reduce((a, b) => a + b / values.length, 0);
    }
    return evaluateOperand(operand);
  };

  test('can have functions', () => {
    for (const [text, equal, unequal] of [
      ['multiply(1,2,3)', 6, 3],
      ['multiply(avg(2,4), avg(10,20))', 45, 40],
    ] as const) {
      const condition = conditionOf(parseRule(`RowCount = ${text}`), 'number');
      assert.equal(condition.evaluate(equal, evaluator), true);
      assert.equal(condition.evaluate(unequal, evaluator), false);
      assert.throws(() => condition.evaluate(equal), { code: 'UNSUPPORTED' });
    }
  });

  test('can have functions in arithmetic', () => {
    const rule = parseRule('RowCount = 2.0 * multiply(avg(2,4), avg(10,20))');
    const condition = conditionOf(rule, 'number');
    assert.equal(condition.evaluate(90, evaluator), true);
    assert.equal(condition.evaluate(45, evaluator), false);
  });

  test('can be arithmetic with parentheses', () => {
    const rule = parseRule('RowCount = 8.0 * (5.0 - (1.0 + (4.0 / 2.0)))');
    const condition = conditionOf(rule, 'number');
    assert.equal(condition.evaluate(16), true);
    assert.equal(condition.evaluate(8), false);
    assert.equal(String(condition), '= 8.0 * (5.0 - (1.0 + (4.0 / 2.0)))');
  });

  test('operators apply from left to right', () => {
    for (const [text, metric] of [
      ['10 - 5 * 2', 10],
      ['10 - (5 * 2)', 0],
      ['10 - 5 - 2', 3],
      ['-3 + 1', -2],
    ] as const) {
      const condition = conditionOf(parseRule(`RowCount = ${text}`), 'number');
      assert.equal(condition.evaluate(metric), true, text);
      assert.equal(String(condition), `= ${text}`);
    }
  });

  test('NULL has no value', () => {
    const condition = conditionOf(parseRule('ColumnValues "a" > null'), 'number');
    assert.equal(String(condition), '> NULL');
    assert.throws(() => condition.evaluate(1), {
      code: 'UNSUPPORTED',
      message: 'NULL is not a number',
    });
  });
});

describe('texts', () => {
  const condition = (operator: StringConditionOperator, ...operands: string[]) =>
    new StringBasedCondition(
      operator,
      operands.map((operand) =>
        /^[A-Z_]{2,}$/.test(operand)
          ? new KeywordStringOperand(operand as StringKeyword)
          : new QuotedStringOperand(operand),
      ),
    );

  test('lists are sorted, with keywords last', () => {
    for (const [built, text, sorted] of [
      [condition('in', 'd', 'a', 'b', 'c'), 'in ["d","a","b","c"]', 'in ["a","b","c","d"]'],
      [
        condition('not in', 'd', 'a', 'b', 'c'),
        'not in ["d","a","b","c"]',
        'not in ["a","b","c","d"]',
      ],
      [
        condition('in', 'z', 'a', 'WHITESPACES_ONLY', 'EMPTY', 'c', 'NULL'),
        'in ["z","a",WHITESPACES_ONLY,EMPTY,"c",NULL]',
        'in ["a","c","z",EMPTY,NULL,WHITESPACES_ONLY]',
      ],
    ] as const) {
      assert.equal(String(built), text);
      assert.equal(built.toSortedString(), sorted);
      assert.equal(built.toSortedString({ lowerCase: false }), sorted);
      assert.equal(built.toSortedString({ lowerCase: true }), sorted);
    }
  });

  test('lists can be sorted in lower case', () => {
    assert.equal(
      condition('in', 'D', 'a', 'C', 'b').toSortedString({ lowerCase: true }),
      'in ["a","b","c","d"]',
    );
    const list = condition('in', 'Z', 'a', 'WHITESPACES_ONLY', 'EMPTY', 'C', 'NULL', 's');
    assert.equal(
      list.toSortedString({ lowerCase: true }),
      'in ["a","c","s","z",EMPTY,NULL,WHITESPACES_ONLY]',
    );
    const rule = parseRule(
      'ColumnValues "samCol" in ["B", "a", "C", NULL, EMPTY, WHITESPACES_ONLY ] ' +
        'with ignoreCase = "true"',
    );
    const parsed = conditionOf(rule, 'string');
    assert.equal(String(parsed), 'in ["B","a","C",NULL,EMPTY,WHITESPACES_ONLY]');
    assert.equal(parsed.toSortedString(), 'in ["B","C","a",EMPTY,NULL,WHITESPACES_ONLY]');
    assert.equal(
      parsed.toSortedString({ lowerCase: true }),
      'in ["a","b","c",EMPTY,NULL,WHITESPACES_ONLY]',
    );
  });

  /** The operands and the texts that they mean. */
  const textsOf = (rule: string) =>
    conditionOf(parseRule(rule), 'string').operands.map((operand) =>
      operand instanceof QuotedStringOperand ? [operand.operand, operand.value] : [],
    );

  test('can have quotes, commas and rules inside', () => {
    for (const [list, values] of [
      [String.raw`["ColumnValues in [ \"col-A\" ]"]`, ['ColumnValues in [ "col-A" ]']],
      [String.raw`["a\"b", "c", "d\"e"]`, ['a"b', 'c', 'd"e']],
      ['["a,,b", "c", "d,,,e"]', ['a,,b', 'c', 'd,,,e']],
      ['["A", "B"]', ['A', 'B']],
    ] as const) {
      assert.deepEqual(
        textsOf(`ColumnValues "col-A" in ${list}`),
        values.map((value) => [value, value]),
      );
    }
  });

  test('have a backslash before single quotes', () => {
    const special = 'hello!@#$%^&*()';
    for (const [written, operand, value = operand] of [
      ["don't", String.raw`don\'t`, "don't"],
      [String.raw`don\'t`, String.raw`don\'t`, "don't"],
      [
        String.raw`something\'s vs another's`,
        String.raw`something\'s vs another\'s`,
        "something's vs another's",
      ],
      ['', ''],
      [special, special],
      [`${special}'s world`, String.raw`${special}\'s world`, `${special}'s world`],
    ]) {
      const rule = 'ColumnValues "order-id"';
      assert.deepEqual(textsOf(`${rule} = "${written}"`), [[operand, value]], written);
      assert.deepEqual(textsOf(`${rule} in ["${written}"]`), [[operand, value]], written);
      const sorted = (text: string) => conditionOf(parseRule(text), 'string').toSortedString();
      assert.equal(sorted(`${rule} = "${written}"`), `= "${operand}"`);
      assert.equal(sorted(`${rule} in ["${written}"]`), `in ["${operand}"]`);
    }
  });

  test('lose backslashes in lists only', () => {
    const rule = 'ColumnValues "order-id"';
    const [two, four] = ['\\\\', '\\\\\\\\'];
    assert.deepEqual(textsOf(`${rule} = "${two}"`), [[two, '\\']]);
    assert.deepEqual(textsOf(`${rule} in ["${two}"]`), [['\\', '\\']]);
    assert.deepEqual(textsOf(`${rule} = "${four}'"`), [[`${four}'`, `${two}'`]]);
    assert.deepEqual(textsOf(`${rule} in ["${four}'"]`), [[`${two}'`, `${two}'`]]);
  });

  test('sorted lists compare the texts with their backslashes', () => {
    const rule = parseRule(`ColumnValues "order-id" in ["don't", "won't", "can't"]`);
    assert.equal(
      conditionOf(rule, 'string').toSortedString(),
      String.raw`in ["can\'t","don\'t","won\'t"]`,
    );
  });

  test('are printed as they were written', () => {
    for (const text of [
      String.raw`ColumnValues "a" in ["a\"b","\d"]`,
      String.raw`ColumnValues "a" = "it\'s \\ it's"`,
      String.raw`ColumnValues "a" matches "\d+\.\d"`,
    ]) {
      assert.equal(String(parseRule(text)), text);
    }
    assert.deepEqual(
      textsOf(String.raw`ColumnValues "a" matches "\d+'"`),
      [[String.raw`\d+\'`, String.raw`\d+'`]],
    );
  });
});

describe('dates', () => {
  const [day2020, day2021, day2022, day2023] = [2020, 2021, 2022, 2023].map(
    (year) => new StaticDate(`${year}-01-01`),
  );
  const lastDay = new StaticDate('2023-12-31');
  const now = new CurrentDate();
  const before = (amount: number, unit: DurationUnit) =>
    new CurrentDateExpression('-', new Duration(amount, unit));
  const after = (amount: number, unit: DurationUnit) =>
    new CurrentDateExpression('+', new Duration(amount, unit));

  test('conditions are printed as DQDL', () => {
    for (const [operator, operands, text] of [
      ['between', [day2023, lastDay], 'between "2023-01-01" and "2023-12-31"'],
      ['not between', [day2023, lastDay], 'not between "2023-01-01" and "2023-12-31"'],
      [
        'between',
        [before(4, 'days'), after(72, 'hours')],
        'between (now() - 4 days) and (now() + 72 hours)',
      ],
      [
        'not between',
        [before(4, 'days'), after(72, 'hours')],
        'not between (now() - 4 days) and (now() + 72 hours)',
      ],
      ['between', [now, before(4, 'days')], 'between now() and (now() - 4 days)'],
      ['>', [day2023], '> "2023-01-01"'],
      ['>', [now], '> now()'],
      ['>=', [day2023], '>= "2023-01-01"'],
      ['>=', [before(2, 'days')], '>= (now() - 2 days)'],
      ['<', [now], '< now()'],
      ['<', [after(100, 'days')], '< (now() + 100 days)'],
      ['<=', [day2023], '<= "2023-01-01"'],
      ['<=', [now], '<= now()'],
      ['=', [day2023], '= "2023-01-01"'],
      ['!=', [day2023], '!= "2023-01-01"'],
      ['=', [before(2, 'days')], '= (now() - 2 days)'],
    ] as const) {
      const condition = new DateBasedCondition(operator, operands);
      assert.equal(String(condition), text);
      assert.equal(condition.toSortedString(), text);
    }
  });

  test('lists are sorted by their text', () => {
    const mixed = [day2023, now, before(2, 'days'), after(72, 'hours')];
    const days = [day2023, day2022, day2021, day2020];
    const withNull: DateExpression[] = [day2023, day2022, day2021, new NullDateExpression()];
    const mixedText = '"2023-01-01",now(),(now() - 2 days),(now() + 72 hours)';
    const mixedSorted = '"2023-01-01",(now() + 72 hours),(now() - 2 days),now()';
    const daysText = '"2023-01-01","2022-01-01","2021-01-01","2020-01-01"';
    const daysSorted = '"2020-01-01","2021-01-01","2022-01-01","2023-01-01"';
    for (const [operator, operands, text, sorted] of [
      ['in', mixed, mixedText, mixedSorted],
      ['in', days, daysText, daysSorted],
      ['not in', mixed, mixedText, mixedSorted],
      ['not in', days, daysText, daysSorted],
      [
        'in',
        withNull,
        '"2023-01-01","2022-01-01","2021-01-01",NULL',
        '"2021-01-01","2022-01-01","2023-01-01",NULL',
      ],
    ] as const) {
      const condition = new DateBasedCondition(operator, operands);
      assert.equal(String(condition), `${operator} [${text}]`);
      assert.equal(condition.toSortedString(), `${operator} [${sorted}]`);
    }
  });

  test('conditions are read from rules', () => {
    for (const [written, printed = written] of [
      ['in [ "2022-01-01", "2022-12-31" ]', 'in ["2022-01-01","2022-12-31"]'],
      ['not in [ "2022-01-01", "2022-12-31" ]', 'not in ["2022-01-01","2022-12-31"]'],
      ['>= "2022-01-01"'],
      ['>  "2022-01-01"', '> "2022-01-01"'],
      ['<= "2022-01-01"'],
      ['<  "2022-01-01"', '< "2022-01-01"'],
      ['between "2022-01-01" and "2022-12-31"'],
      ['not between "2022-01-01" and "2022-12-31"'],
      [
        'in [ (now() - 14 days), (now() - 7 days), "2022-01-01" ]',
        'in [(now() - 14 days),(now() - 7 days),"2022-01-01"]',
      ],
      [
        'not in [ (now() - 14 days), (now() - 7 days), "2022-01-01" ]',
        'not in [(now() - 14 days),(now() - 7 days),"2022-01-01"]',
      ],
      ['in [now(),(now() - 4 days),"2023-01-01","2023-02-01"]'],
      ['>= now()'],
      ['>  (now() - 12 hours)', '> (now() - 12 hours)'],
      ['<= (now() + 3 days)'],
      ['<  (now() + 72 hours)', '< (now() + 72 hours)'],
      ['between (now() - 14 days) and now()'],
      ['not between (now() - 14 days) and now()'],
    ]) {
      const rule = parseRule(`ColumnValues "colA" ${written}`);
      assert.equal(String(conditionOf(rule, 'date')), printed);
      assert.equal(String(rule), `ColumnValues "colA" ${printed}`);
    }
  });

  test('stand for a point in time', () => {
    const moment = new Date('2024-02-29T13:45:59.999Z');
    assert.deepEqual(day2023.evaluate(), new Date('2023-01-01'));
    for (const [expression, expected] of [
      [now, '2024-02-29T13:45Z'],
      [after(24, 'minutes'), '2024-02-29T14:09Z'],
      [after(24, 'hours'), '2024-03-01T13:45Z'],
      [before(2, 'days'), '2024-02-27T13:45Z'],
    ] as const) {
      assert.deepEqual(expression.evaluate(moment), new Date(expected));
    }
    assert.equal(new NullDateExpression().evaluate(), null);
    assert.throws(() => new StaticDate('2022-02-30').evaluate(), {
      code: 'INVALID_RULESET',
      message: "'2022-02-30' is not a date",
    });
  });

  test('now() is the clock by default', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2024, 1, 29, 13, 45, 59) });
    assert.deepEqual(now.evaluate(), new Date('2024-02-29T13:45Z'));
    assert.deepEqual(before(1, 'days').evaluate(), new Date('2024-02-28T13:45Z'));
  });

  test('rules on files have them', () => {
    const rules = parseRules(
      'FileFreshness "S3://path" between "2023-02-07" and "2024-07-15"',
      'FileFreshness "S3://path" > (now() - 3 days)',
      'FileFreshness "S3://path" < (now() - 4 days)',
      'FileFreshness between "2023-02-07" and "2024-07-15"',
      'FileFreshness > (now() + 35 minutes)',
      'FileFreshness <= (now() - 35 minutes)',
      'FileFreshness = (now() + 70 minutes)',
    );
    assert.deepEqual(
      rules.map((rule) => {
        const { operator, operands } = conditionOf(rule, 'date');
        return [rule.ruleType, rule.parameters.DataPath, operator, operands.map(String)];
      }),
      [
        ['S3://path', 'between', ['"2023-02-07"', '"2024-07-15"']],
        ['S3://path', '>', ['(now() - 3 days)']],
        ['S3://path', '<', ['(now() - 4 days)']],
        [undefined, 'between', ['"2023-02-07"', '"2024-07-15"']],
        [undefined, '>', ['(now() + 35 minutes)']],
        [undefined, '<=', ['(now() - 35 minutes)']],
        [undefined, '=', ['(now() + 70 minutes)']],
      ].map((expected) => ['FileFreshness', ...expected]),
    );
  });
});

describe('times of the day', () => {
  const NOW = Date.UTC(2024, 6, 15, 2, 30);

  test('are those of today in their time zone', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    for (const [condition, ...moments] of [
      ['> "9:30 AM"', '2024-07-15T09:30Z'],
      ['> "9:30 AM" with timeZone = "UTC"', '2024-07-15T09:30Z'],
      ['> "7:35 PM" with timeZone = "America/Chicago"', '2024-07-15T00:35Z'],
      ['> "9:30 AM" with timeZone = "America/New_York"', '2024-07-14T13:30Z'],
      ['> "19:30" with timeZone = "Asia/Dubai"', '2024-07-15T15:30Z'],
      ['> "19:30" with timeZone = "+05:30"', '2024-07-15T14:00Z'],
      ['between "9:15 AM" and "21:45"', '2024-07-15T09:15Z', '2024-07-15T21:45Z'],
      ['between "12:05 AM" and "12:05 PM"', '2024-07-15T00:05Z', '2024-07-15T12:05Z'],
      ['between "0:30 AM" and "00:30"', '2024-07-15T00:30Z', '2024-07-15T00:30Z'],
    ]) {
      const rule = parseRule(`FileFreshness "S3://PATH" ${condition}`);
      assert.deepEqual(
        conditionOf(rule, 'date').operands.map((operand) => operand.evaluate()),
        moments.map((moment) => new Date(moment)),
        condition,
      );
      assert.equal(String(rule), `FileFreshness "S3://PATH" ${condition}`);
    }
  });

  test('have to exist', () => {
    for (const time of ['13:30 PM', '9:60 AM', '24:01', '99:99']) {
      rejectsRule(
        `FileFreshness > "${time}"`,
        `Error Parsing Date: ${time}. It is not a time of the day.`,
      );
    }
    rejectsRule(
      'FileFreshness > "9:30 AM" with timeZone = "America/New_Chicago"',
      'Error Parsing Time Zone: America/New_Chicago. It is not a known time zone.',
    );
  });

  test('are texts where a text is compared', () => {
    assert.equal(parseRule('ColumnDataType "a" = "9:30 AM"').condition?.kind, 'string');
    assert.equal(parseRule('ColumnValues "a" in ["2022-01-01", "x"]').condition?.kind, 'string');
  });
});

describe('durations', () => {
  const hours = (amount: number) => new Duration(amount, 'hours');
  const days = (amount: number) => new Duration(amount, 'days');

  test('are printed with their unit', () => {
    assert.deepEqual(
      [days(1), days(10), hours(2), hours(20)].map(String),
      ['1 days', '10 days', '2 hours', '20 hours'],
    );
    assert.deepEqual(
      [days(2), hours(3), new Duration(4, 'minutes')].map(({ minutes }) => minutes),
      [2880, 180, 4],
    );
  });

  test('conditions are printed as DQDL', () => {
    const list = [hours(3), days(4), hours(96), days(7)];
    for (const [operator, operands, text, sorted = text] of [
      ['between', [hours(3), days(4)], 'between 3 hours and 4 days'],
      ['not between', [hours(3), days(4)], 'not between 3 hours and 4 days'],
      ['>', [hours(256)], '> 256 hours'],
      ['>=', [days(2)], '>= 2 days'],
      ['<', [hours(25000)], '< 25000 hours'],
      ['<=', [days(24)], '<= 24 days'],
      ['=', [days(10)], '= 10 days'],
      ['!=', [days(10)], '!= 10 days'],
      [
        'in',
        list,
        'in [3 hours,4 days,96 hours,7 days]',
        'in [3 hours,4 days,7 days,96 hours]',
      ],
      [
        'not in',
        list,
        'not in [3 hours,4 days,96 hours,7 days]',
        'not in [3 hours,4 days,7 days,96 hours]',
      ],
    ] as const) {
      const condition = new DurationBasedCondition(operator, operands);
      assert.equal(String(condition), text);
      assert.equal(condition.toSortedString(), sorted);
    }
  });

  test('conditions are read from rules', () => {
    for (const [written, printed = written] of [
      ['in [ 3 hours, 12 hours, 1 days ]', 'in [3 hours,12 hours,1 days]'],
      ['not in [ 3 hours, 12 hours, 1 days ]', 'not in [3 hours,12 hours,1 days]'],
      ['>= 12 hours'],
      ['>  2 days', '> 2 days'],
      ['<= 2 hours'],
      ['<  6 hours', '< 6 hours'],
      ['between 6 hours and 12 hours'],
      ['not between 6 hours and 12 hours'],
    ]) {
      const rule = parseRule(`DataFreshness "colA" ${written}`);
      assert.equal(String(conditionOf(rule, 'duration')), printed);
      assert.equal(String(rule), `DataFreshness "colA" ${printed}`);
    }
  });
});

describe('sizes', () => {
  test('have a unit', () => {
    for (const [unit, bytes] of [
      ['B', 2],
      ['KB', 2048],
      ['MB', 2097152],
      ['GB', 2147483648],
      ['TB', 2199023255552],
    ] as const) {
      const rule = parseRule(`FileSize = 2 ${unit}`);
      const [size] = conditionOf(rule, 'size').operands;
      assert.equal(rule.ruleType, 'FileSize');
      assert.deepEqual([size.amount, size.unit, size.bytes], [2, unit, bytes]);
    }
  });

  test('are bytes without one', () => {
    for (const [written, printed] of [
      ['FileSize > 2', 'FileSize > 2 B'],
      ['FileSize in [3,4,5,6]', 'FileSize in [3 B,4 B,5 B,6 B]'],
    ]) {
      const rule = parseRule(written);
      assert.ok(conditionOf(rule, 'size').operands.every(({ unit }) => unit === 'B'));
      assert.equal(String(rule), printed);
    }
    rejectsRule('FileSize > 5.5', 'Error parsing condition for return type: SIZE');
  });
});
