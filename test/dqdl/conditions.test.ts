import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  CurrentDate,
  CurrentDateExpression,
  DateBasedCondition,
  NullDateExpression,
  StaticDate,
  StaticDateTime,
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

  test('conditions can be built with plain numbers', () => {
    for (const [operator, operands, text] of [
      ['in', [15, 10.5, new NullNumericOperand(), -2], 'in [15,10.5,NULL,-2]'],
      ['not in', [1, 1], 'not in [1,1]'],
      ['between', [0, new AtomicNumberOperand('1.0')], 'between 0 and 1.0'],
      ['>', [0.95], '> 0.95'],
    ] as const) {
      assert.equal(String(new NumberBasedCondition(operator, operands)), text);
    }
    const condition = new NumberBasedCondition('between', [0.5, 1]);
    const outcomes = [0.5, 0.75, 1].map((value) => condition.evaluate(value));
    assert.deepEqual(outcomes, [false, true, false]);
  });

  test('are written without an exponent, which DQDL does not have', () => {
    for (const [number, text] of [
      [1e-7, '0.0000001'],
      [-1.25e-9, '-0.00000000125'],
      [1e21, '1000000000000000000000'],
      [-1.5e22, '-15000000000000000000000'],
      [0.1, '0.1'],
    ] as const) {
      const operand = new AtomicNumberOperand(number);
      assert.equal(String(operand), text);
      assert.equal(operand.value, number);
    }
  });

  test('have to be numbers', () => {
    for (const operand of ['abc', '1e5', '.5', '', NaN, Infinity]) {
      assert.throws(() => new AtomicNumberOperand(operand), {
        code: 'INVALID_ARGUMENT',
        message: `'${operand}' is not a number that a rule can have`,
      });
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

  test('built by hand have the parentheses that they need', () => {
    const difference = new BinaryExpressionOperand('-', 5, 2);
    for (const [expression, text, value] of [
      [new BinaryExpressionOperand('-', 10, difference), '10 - (5 - 2)', 7],
      [new BinaryExpressionOperand('-', difference, 10), '5 - 2 - 10', -7],
      [new BinaryExpressionOperand('*', 2, difference, true), '(2 * (5 - 2))', 6],
    ] as const) {
      assert.equal(String(expression), text);
      assert.equal(evaluateOperand(expression), value);
      const condition = conditionOf(parseRule(`RowCount = ${text}`), 'number');
      assert.deepEqual(condition, new NumberBasedCondition('=', [expression]));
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
  test('conditions can be built with plain texts', () => {
    const nothing = new KeywordStringOperand('NULL');
    for (const [operator, operands, text] of [
      ['in', ['d', 'a', nothing, 'b c'], 'in ["d","a",NULL,"b c"]'],
      ['not in', [new QuotedStringOperand('d'), 'a'], 'not in ["d","a"]'],
      ['=', ['say "hi"'], String.raw`= "say \"hi\""`],
      ['!=', [String.raw`C:\dir`], String.raw`!= "C:\\dir"`],
      ['matches', [String.raw`\d+ "\w"`], String.raw`matches "\d+ \"\w\""`],
    ] as const) {
      const condition = new StringBasedCondition(operator, operands);
      assert.equal(String(condition), text);
      const read = conditionOf(parseRule(`ColumnValues "a" ${text}`), 'string');
      assert.deepEqual(read, condition);
    }
  });

  test('a pattern has to be a text', () => {
    assert.throws(() => new StringBasedCondition('matches', [new KeywordStringOperand('NULL')]), {
      code: 'INVALID_ARGUMENT',
      message: 'A pattern has to be a text, not NULL',
    });
  });

  /** What stands between the quotes and what it means. */
  const textsOf = (rule: string) =>
    conditionOf(parseRule(rule), 'string').operands.map((operand) =>
      operand.kind === 'text' ? [operand.text, operand.value] : [],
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

  test('can have a backslash before single quotes', () => {
    const special = 'hello!@#$%^&*()';
    for (const [written, value = written] of [
      ["don't"],
      [String.raw`don\'t`, "don't"],
      [String.raw`something\'s vs another's`, "something's vs another's"],
      [''],
      [special],
      [`${special}'s world`],
    ]) {
      const rule = 'ColumnValues "order-id"';
      assert.deepEqual(textsOf(`${rule} = "${written}"`), [[written, value]], written);
      assert.deepEqual(textsOf(`${rule} in ["${written}"]`), [[written, value]], written);
    }
  });

  test('two backslashes are one', () => {
    const rule = 'ColumnValues "order-id"';
    for (const condition of ['= "?"', 'in ["?"]']) {
      const written = [String.raw`\\`, String.raw`\\\\'`, String.raw`\\\"`];
      const values = ['\\', String.raw`\\'`, String.raw`\"`];
      written.forEach((text, i) => {
        const [[, value]] = textsOf(`${rule} ${condition.replace('?', text)}`);
        assert.equal(value, values[i], text);
      });
    }
  });

  test('are printed as they were written', () => {
    for (const text of [
      String.raw`ColumnValues "a" in ["a\"b","\d"]`,
      String.raw`ColumnValues "a" = "it\'s \\ it's"`,
      String.raw`ColumnValues "a" matches "\d+\.\d"`,
    ]) {
      assert.equal(String(parseRule(text)), text);
    }
    const pattern = String.raw`\d+'`;
    assert.deepEqual(textsOf(`ColumnValues "a" matches "${pattern}"`), [[pattern, pattern]]);
  });
});

describe('dates', () => {
  const day2023 = new StaticDate('2023-01-01');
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
      assert.equal(String(new DateBasedCondition(operator, operands)), text);
    }
  });

  test('lists can have days, times and NULL', () => {
    const nothing = new NullDateExpression();
    const operands = [day2023, now, before(2, 'days'), after(72, 'hours'), nothing];
    const text = '["2023-01-01",now(),(now() - 2 days),(now() + 72 hours),NULL]';
    for (const operator of ['in', 'not in'] as const) {
      assert.equal(String(new DateBasedCondition(operator, operands)), `${operator} ${text}`);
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
    assert.throws(() => new StaticDate('1.2.2022'), {
      code: 'INVALID_ARGUMENT',
      message: "'1.2.2022' is not a date like 2024-01-31",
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

  test('are those of the current day in the time zone of the rule', () => {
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
        conditionOf(rule, 'date').operands.map((operand) =>
          operand.evaluate(new Date(NOW), rule.tags.timeZone),
        ),
        moments.map((moment) => new Date(moment)),
        condition,
      );
      assert.equal(String(rule), `FileFreshness "S3://PATH" ${condition}`);
    }
  });

  test('mean the day of the evaluation, not the one on which the rule was read', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const [time] = conditionOf(parseRule('FileFreshness > "21:45"'), 'date').operands;
    assert.deepEqual(time.evaluate(), new Date('2024-07-15T21:45Z'));
    t.mock.timers.tick(24 * 60 * 60_000);
    assert.deepEqual(time.evaluate(), new Date('2024-07-16T21:45Z'));
  });

  test('have to exist', () => {
    for (const time of ['13:30 PM', '9:60 AM', '24:01', '99:99']) {
      const message = `'${time}' is not a time of the day`;
      rejectsRule(`FileFreshness > "${time}"`, `line 1:10 ${message}`);
      assert.throws(() => new StaticDateTime(time), { code: 'INVALID_RULESET', message });
    }
    const message = "'America/New_Chicago' is not a known time zone";
    rejectsRule(
      'FileFreshness > "9:30 AM" with timeZone = "America/New_Chicago"',
      `line 1:10 ${message}`,
    );
    assert.throws(() => new StaticDateTime('9:30 AM').evaluate(new Date(), 'America/New_Chicago'), {
      code: 'INVALID_RULESET',
      message,
    });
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

  test('have a whole number', () => {
    for (const amount of [1.5, -1, NaN]) {
      const message = `'${amount} days' does not have a whole number`;
      assert.throws(() => days(amount), { code: 'INVALID_ARGUMENT', message });
    }
  });

  test('conditions are printed as DQDL', () => {
    const list = [hours(3), days(4), hours(96), days(7)];
    for (const [operator, operands, text] of [
      ['between', [hours(3), days(4)], 'between 3 hours and 4 days'],
      ['not between', [hours(3), days(4)], 'not between 3 hours and 4 days'],
      ['>', [hours(256)], '> 256 hours'],
      ['>=', [days(2)], '>= 2 days'],
      ['<', [hours(25000)], '< 25000 hours'],
      ['<=', [days(24)], '<= 24 days'],
      ['=', [days(10)], '= 10 days'],
      ['!=', [days(10)], '!= 10 days'],
      ['in', list, 'in [3 hours,4 days,96 hours,7 days]'],
      ['not in', list, 'not in [3 hours,4 days,96 hours,7 days]'],
    ] as const) {
      assert.equal(String(new DurationBasedCondition(operator, operands)), text);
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
    rejectsRule('FileSize > 5.5', "line 1:10 '5.5 B' does not have a whole number");
  });
});
