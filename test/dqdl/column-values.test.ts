import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Dataset } from '../../src/data/dataset.ts';
import { EvaluateDataQuality } from '../../src/dqdl/evaluate.ts';
import {
  type DateExpression,
  DateBasedCondition,
  NullDateExpression,
  StaticDate,
} from '../../src/dqdl/model/date-condition.ts';
import {
  AtomicNumberOperand,
  BinaryExpressionOperand,
  FunctionCallOperand,
  NullNumericOperand,
  NumberBasedCondition,
  type NumericOperand,
} from '../../src/dqdl/model/number-condition.ts';
import { type Condition, DQRule } from '../../src/dqdl/model/rule.ts';
import {
  KeywordStringOperand,
  QuotedStringOperand,
  StringBasedCondition,
  type StringConditionOperator,
  type StringOperand,
} from '../../src/dqdl/model/string-condition.ts';
import { getDfFull, getDfWithNumericValues } from '../fixtures.ts';
import { column, counted, table } from '../helpers.ts';
import { evaluate, rowOutcomes, testRules, testValues, unmet } from './outcomes.ts';

const compliance = (name: string, ratio: number) => ({
  [`Column.${name}.ColumnValues.Compliance`]: ratio,
});
const minimum = (name: string, value: number) => ({ [`Column.${name}.Minimum`]: value });
const maximum = (name: string, value: number) => ({ [`Column.${name}.Maximum`]: value });
const unsupported = (reason: string) => `Rule (or nested rule) not supported due to: ${reason}`;

/** A rule on the column `x` that is not read from DQDL. */
const ruleWith = (condition: Condition) =>
  new DQRule('ColumnValues', { parameters: { TargetColumn: 'x' }, condition });

describe('numbers', () => {
  const [low, high, isNull] = ['5.0', '25.0', 'NULL'].map(unmet);

  test('comparisons look at the smallest and the biggest value', async () => {
    const values = [null, 5, 10, 15, 20, 25];
    const min = minimum('x', 5);
    const max = maximum('x', 25);
    for (const [condition, rows, metrics, reasons] of [
      ['> 10', 'FFFTTT', min, [low]],
      ['>= 10', 'FFTTTT', min, [low]],
      ['< 20', 'FTTTFF', max, [high]],
      ['<= 20', 'FTTTTF', max, [high]],
      ['= 5', 'FTFFFF', { ...min, ...max }, [high]],
      ['= 15', 'FFFTFF', { ...min, ...max }, [low, high]],
      ['> 0', 'FTTTTT', min, []],
      ['>= 5', 'FTTTTT', min, []],
      ['< 100', 'FTTTTT', max, []],
      ['<= 25', 'FTTTTT', max, []],
    ] as const) {
      const rule = `ColumnValues "x" ${condition}`;
      const data = column('x INT', values);
      assert.equal(await rowOutcomes(data, rule), rows, rule);
      await testRules(data, [[rule, 'failed', metrics, [...reasons, isNull].join('\n')]]);
      const complete = column('x INT', values.slice(1));
      await testRules(complete, [
        reasons.length === 0
          ? [rule, 'passed', metrics]
          : [rule, 'failed', metrics, reasons.join('\n')],
      ]);
    }
    await testRules(column('x INT', [7, 7]), [
      ['ColumnValues "x" = 7', 'passed', { ...minimum('x', 7), ...maximum('x', 7) }],
    ]);
  });

  test('between excludes its bounds', async () => {
    const rule = 'ColumnValues "age" between 18 and 65';
    const ages = [null, 17, 18, 19, 64, 65];
    assert.equal(await rowOutcomes(column('age INT', ages), rule), 'FFFTTF');
    await testRules(column('age INT', ages.slice(1)), [
      [rule, 'failed', compliance('age', 0.4), unmet(0.4)],
    ]);
    await testRules(column('age INT', [19, 64]), [[rule, 'passed', compliance('age', 1)]]);
  });

  test('adjacent long IDs stay distinct in comparisons and reported row outcomes', async () => {
    const ids = [9007199254740992n, 9007199254740993n, 9007199254740994n];
    const data = column('id BIGINT', ids);
    for (const [condition, rows] of [
      ['= 9007199254740993', 'FTF'],
      ['!= 9007199254740993', 'TFT'],
      ['> 9007199254740992', 'FTT'],
      ['>= 9007199254740993', 'FTT'],
      ['< 9007199254740993', 'TFF'],
      ['<= 9007199254740992', 'TFF'],
      ['between 9007199254740992 and 9007199254740994', 'FTF'],
      ['not between 9007199254740992 and 9007199254740994', 'TFT'],
    ]) {
      const rule = `ColumnValues "id" ${condition}`;
      assert.equal(await rowOutcomes(data, rule), rows, rule);
      assert.equal((await evaluate(data, rule)).outcome, 'failed', rule);
      const matching = column('id BIGINT', ids.filter((_, i) => rows[i] === 'T'));
      assert.equal((await evaluate(matching, rule)).outcome, 'passed', rule);
    }
    const pair = counted(column('id BIGINT', ids.slice(0, 2)));
    const results = await EvaluateDataQuality.process(pair.data, `Rules = [
      ColumnValues "id" = 9007199254740993,
      ColumnValues "id" = 9007199254740993 with threshold = 0.5,
      ColumnValues "id" > 9007199254740992
    ]`);
    assert.equal(pair.passes(), 1);
    assert.deepEqual(results.map((r) => r.outcome), ['failed', 'passed', 'failed']);
    assert.equal(results[0].failureReason, 'Expected every row to match. The matching fraction was 0.5.');
    assert.deepEqual(Object.keys(results[0].evaluatedMetrics), [
      'Column.id.Minimum',
      'Column.id.Maximum',
    ]);
    assert.deepEqual(results[1].evaluatedMetrics, compliance('id', 0.5));
    assert.deepEqual(Object.keys(results[2].evaluatedMetrics), ['Column.id.Minimum']);
  });

  test('signed long limits and fractional boundaries retain every digit', async () => {
    const data = column('x BIGINT', [-(2n ** 63n), -(2n ** 63n) + 1n, 2n ** 63n - 1n]);
    for (const [condition, rows] of [
      ['= -9223372036854775808', 'TFF'],
      ['> -9223372036854775807.9', 'FTT'],
      ['<= -9223372036854775807.9', 'TFF'],
      ['>= 9223372036854775806.99', 'FFT'],
      ['< 9223372036854775806.99', 'TTF'],
      ['in [9223372036854775807, 0.000000000000000000001]', 'FFT'],
      ['not in [-9223372036854775808, 9223372036854775807]', 'FTF'],
    ]) {
      assert.equal(await rowOutcomes(data, `ColumnValues "x" ${condition}`), rows, condition);
    }
  });

  test('exact decimal comparisons apply the same filters, nulls and thresholds', async () => {
    const data = table('`order total` DECIMAL(20,2), active BOOLEAN', [
      ['9007199254740992.01', false],
      ['9007199254740992.02', true],
      [null, true],
    ]);
    const equal = 'ColumnValues "order total" = 9007199254740992.02';
    const filtered = `${equal} where "active"`;
    const valid = `${equal} where "active AND \`order total\` IS NOT NULL"`;
    assert.equal(await rowOutcomes(data, equal), 'FTF');
    assert.equal(await rowOutcomes(data, filtered), 'TTF');
    assert.equal(await rowOutcomes(data, valid), 'TTT');
    assert.equal((await evaluate(data, valid)).outcome, 'passed');
    assert.equal((await evaluate(data, filtered)).outcome, 'failed');
    await testRules(data, [
      [`${equal} with threshold = 0.3333333333333333`, 'passed', compliance('order total', 1 / 3)],
      [
        'ColumnValues "order total" in [9007199254740992.02, NULL] with threshold > 0.5',
        'passed',
        compliance('order total', 2 / 3),
      ],
    ]);
    const pair = column('x DECIMAL(20,2)', ['9007199254740992.01', '9007199254740992.02']);
    const rule = 'ColumnValues "x" = 9007199254740992.02';
    assert.equal((await evaluate(pair, rule)).outcome, 'failed');
    assert.equal(await rowOutcomes(pair, rule), 'FT');
  });

  test('decimal comparisons preserve the full 38 digits at both ends of the scale', async () => {
    const max = '9'.repeat(38);
    const data = column('x DECIMAL(38,0)', ['-' + max, '0', max, null]);
    for (const [condition, rows] of [
      ['> 0.1', 'FFTF'],
      ['between -0.1 and 0.1', 'FTFF'],
      ['not between -0.1 and 0.1', 'TFTF'],
      [`> ${max}.1`, 'FFFF'],
      [`< -${max}.1`, 'FFFF'],
      [`in [${max}, 0.1, NULL]`, 'FFTT'],
      ['not in [0.1, NULL]', 'TTTF'],
      ['!= 0.1', 'TTTT'],
      ['= 0.1', 'FFFF'],
    ]) {
      assert.equal(await rowOutcomes(data, `ColumnValues "x" ${condition}`), rows, condition);
    }
    const fraction = '0.' + '0'.repeat(37);
    const tiny = column('x DECIMAL(38,38)', [fraction + '1', fraction + '2']);
    assert.equal(await rowOutcomes(tiny, `ColumnValues "x" = ${fraction}2`), 'FT');
    assert.equal(await rowOutcomes(tiny, `ColumnValues "x" > ${fraction}15`), 'FT');
  });

  test('between counts NULL as a row that does not pass', async () => {
    const rule = 'ColumnValues "amount" between 0 and 10';
    const data = column('amount INT', [3, 5, null, 7]);
    const share = compliance('amount', 0.75);
    assert.equal(await rowOutcomes(data, rule), 'TTFT');
    await testRules(data, [
      [rule, 'failed', share, `${unmet(0.75)}\n${isNull}`],
      [`${rule} with threshold > 0.8`, 'failed', share, unmet(0.75)],
      [`${rule} with threshold > 0.7`, 'passed', share],
      [`${rule} where "amount > 0"`, 'passed', compliance('amount', 1)],
    ]);
  });

  test('conditions on single values', async () => {
    const values = [null, 0, 1, 2, 10, 15, 20, 500];
    await testValues('`error-code` INT', values, 'Column.error-code.ColumnValues.Compliance', [
      ['ColumnValues "error-code" in [1, 2, 3]', 'FFTTFFFF'],
      ['ColumnValues "error-code" not in [500, 503]', 'TTTTTTTF'],
      ['ColumnValues "error-code" != 0', 'TFTTTTTT'],
      ['ColumnValues "error-code" not between 10 and 20', 'FTTTTFTT'],
      ['ColumnValues "error-code" = NULL', 'TFFFFFFF'],
      ['ColumnValues "error-code" != NULL', 'FTTTTTTT'],
      ['ColumnValues "error-code" in [NULL]', 'TFFFFFFF'],
      ['ColumnValues "error-code" not in [NULL]', 'FTTTTTTT'],
      ['ColumnValues "error-code" in [1, 2, NULL]', 'TFTTFFFF'],
      ['ColumnValues "error-code" not in [500, NULL]', 'FTTTTTTF'],
    ]);
  });

  test('names of columns', async () => {
    for (const name of ['column-with-dashes', 'column with spaces', 'table.column']) {
      const metric = `Column.${name}.ColumnValues.Compliance`;
      await testValues(`\`${name}\` INT`, [null, 1, 2, 3], metric, [
        [`ColumnValues "${name}" in [1, 2]`, 'FTTF'],
      ]);
    }
  });

  test('rules on a table', async () => {
    const all = compliance('att1', 1);
    await testRules(getDfWithNumericValues(), [
      ['ColumnValues "att1" > 0', 'passed', minimum('att1', 1)],
      ['ColumnValues "att1" < 10', 'passed', maximum('att1', 6)],
      ['ColumnValues "att1" between 0 and 7', 'passed', all],
      ['ColumnValues "att1" in [1, 2, 3, 4, 5, 6]', 'passed', all],
      ['ColumnValues "att1" not in [100, 200]', 'passed', all],
      ['ColumnValues "attNull" in [5, 6, 7, NULL]', 'passed', compliance('attNull', 1)],
      ['ColumnValues "att1" > 100', 'failed', minimum('att1', 1), unmet('1.0')],
      [
        'ColumnValues "missing" > 100',
        'failed',
        {},
        'Input data does not include column missing!',
      ],
    ]);
  });

  test('where', async () => {
    const data = table('price INT, category STRING', [
      [5, 'electronics'],
      [7, 'electronics'],
      [0, 'books'],
      [null, 'books'],
      [-1, null],
    ]);
    await testRules(data, [
      [
        `ColumnValues "price" > 0 where "category = 'electronics'"`,
        'passed',
        minimum('price', 5),
      ],
      [
        `ColumnValues "price" > 0 where "category = 'books'"`,
        'failed',
        minimum('price', 0),
        `${unmet('0.0')}\n${isNull}`,
      ],
      [
        `ColumnValues "price" < 6 where "category = 'electronics'"`,
        'failed',
        maximum('price', 7),
        unmet('7.0'),
      ],
    ]);
  });

  test('a threshold counts for every condition', async () => {
    const data = column('x INT', [null, 5, 10, 15]);
    await testRules(data, [
      ['ColumnValues "x" > 5 with threshold >= 0.5', 'passed', compliance('x', 0.5)],
      ['ColumnValues "x" > 5 with threshold > 0.5', 'failed', compliance('x', 0.5), unmet(0.5)],
      ['ColumnValues "x" between 5 and 20 with threshold = 0.5', 'passed', compliance('x', 0.5)],
      ['ColumnValues "x" in [5, 10, 15] with threshold > 0.7', 'passed', compliance('x', 0.75)],
    ]);
  });

  test('operands that do not fit', async () => {
    const ten = new AtomicNumberOperand(10);
    const last = new FunctionCallOperand('last', [ten]);
    const sum = new BinaryExpressionOperand('+', ten, ten);
    const data = column('x INT', [1]);
    for (const [operator, operands, reason] of [
      ['between', [ten, new NullNumericOperand()], 'BETWEEN requires two operands.'],
      ['not between', [new NullNumericOperand(), ten], 'NOT BETWEEN requires two operands.'],
      ['>', [new NullNumericOperand()], 'ColumnValues > requires one number.'],
      [
        '>',
        [sum],
        'ColumnValues rule only supports numeric operands or NULL keyword in conditions.',
      ],
      [
        '>',
        [last],
        'last(10) needs the results of earlier runs, which only anomaly checks have',
      ],
    ] as [NumberBasedCondition['operator'], NumericOperand[], string][]) {
      const rule = ruleWith(new NumberBasedCondition(operator, operands));
      await testRules(data, [[rule, 'failed', {}, unsupported(reason)]]);
    }
    for (const [operator, operands, message] of [
      ['between', [ten], "A condition with 'between' needs two operands, but has 1"],
      ['not between', [ten], "A condition with 'not between' needs two operands, but has 1"],
      ['>', [], "A condition with '>' needs one operand, but has 0"],
      ['>', [ten, ten], "A condition with '>' needs one operand, but has 2"],
    ] as const) {
      assert.throws(() => new NumberBasedCondition(operator, operands), { message });
    }
  });
});

describe('texts', () => {
  const metric = 'Column.x.ColumnValues.Compliance';
  const rule = (operator: StringConditionOperator, ...operands: StringOperand[]) =>
    ruleWith(new StringBasedCondition(operator, operands));
  const nothing = new KeywordStringOperand('NULL');

  test('keywords', async () => {
    // Whether a missing text is empty is neither true nor false
    await testValues('x STRING', [null, '', '  ', 'a', ' a '], metric, [
      [rule('in', nothing), 'TFFFF'],
      [rule('not in', nothing), 'FTTTT'],
      ['ColumnValues "x" in [EMPTY]', 'NTFFF'],
      ['ColumnValues "x" not in [EMPTY]', 'NFTTT'],
      ['ColumnValues "x" in [WHITESPACES_ONLY]', 'NFTFF'],
      ['ColumnValues "x" not in [WHITESPACES_ONLY]', 'NTFTT'],
      ['ColumnValues "x" in [NULL, EMPTY, "a"]', 'TTFTF'],
      ['ColumnValues "x" not in [NULL, EMPTY, "a"]', 'FFTFT'],
      ['ColumnValues "x" = EMPTY', 'NTFFF'],
      ['ColumnValues "x" != EMPTY', 'NFTTT'],
    ]);
  });

  test('quoted texts', async () => {
    const values = [null, '', 'ACTIVE', 'active', 'DELETED', "O'Brien", '1,2,3', '4'];
    await testValues('x STRING', values, metric, [
      ['ColumnValues "x" = "ACTIVE"', 'FFTFFFFF'],
      ['ColumnValues "x" != "DELETED"', 'TTTTFTTT'],
      ['ColumnValues "x" in ["1,2,3", "4"]', 'FFFFFFTT'],
      ['ColumnValues "x" not in ["active", "DELETED"]', 'TTTFFTTT'],
      [`ColumnValues "x" = "O'Brien"`, 'FFFFFTFF'],
      [rule('=', new QuotedStringOperand("O'Brien")), 'FFFFFTFF'],
    ]);
    await testRules(getDfFull(), [
      ['ColumnValues "att1" in ["a", "b"]', 'passed', compliance('att1', 1)],
      ['ColumnValues "att1" in ["a"]', 'failed', compliance('att1', 0.75), unmet(0.75)],
    ]);
  });

  test('patterns', async () => {
    const values = [null, '', 'me@mail.com', 'me@mail_com', 'me@mail.com.au', 'TEST1', 'a TEST'];
    await testValues('x STRING', values, 'Column.x.PatternMatch', [
      [String.raw`ColumnValues "x" matches ".*@.*\.com"`, 'FFTFFFF'],
      [
        rule('matches', new QuotedStringOperand(String.raw`.*@.*\.com`)),
        'FFTFFFF',
      ],
      ['ColumnValues "x" not matches "TEST.*"', 'FFTTTFT'],
    ]);
  });

  test('where leaves out rows for which it is NULL', async () => {
    const data = table('item STRING, championnationality STRING, runnerupnationality STRING', [
      ['1', 'USA', 'AUS'],
      ['2', 'GER', 'AUS'],
      ['3', 'USA', null],
      ['4', 'GER', null],
      ['5', 'USA', 'USA'],
    ]);
    const rule =
      'ColumnValues "championnationality" in ["USA","AUS"] ' +
      `where "runnerupnationality = 'AUS'"`;
    await testRules(data, [
      [rule, 'failed', compliance('championnationality', 0.5), unmet(0.5)],
    ]);
  });
});

describe('dates', () => {
  const metric = 'Column.order date.ColumnValues.Compliance';
  const orders = (dates: readonly (string | null)[], type = 'STRING'): Dataset =>
    table(
      `id INT, order_date ${type}`,
      dates.map((date, i) => [i + 1, date]),
    );

  test('conditions', async () => {
    const values = [null, '2022-01-01', '2022-06-15', '2022-06-15 23:59:59', '2023-01-01'];
    const bounds = '"2022-01-01" and "2023-01-01"';
    for (const type of ['STRING', 'TIMESTAMP']) {
      await testValues(`\`order date\` ${type}`, values, metric, [
        ['ColumnValues "order date" > "2022-06-15"', 'FFFFT'],
        ['ColumnValues "order date" >= "2022-06-15"', 'FFTTT'],
        ['ColumnValues "order date" < "2022-06-15"', 'FTFFF'],
        ['ColumnValues "order date" <= "2022-06-15"', 'FTTTF'],
        ['ColumnValues "order date" = "2022-06-15"', 'FFTTF'],
        ['ColumnValues "order date" != "2022-06-15"', 'TTFFT'],
        [`ColumnValues "order date" between ${bounds}`, 'FFTTF'],
        [`ColumnValues "order date" not between ${bounds}`, 'TTFFT'],
        ['ColumnValues "order date" in ["2022-01-01", "2022-06-15"]', 'FTTTF'],
        ['ColumnValues "order date" not in ["2022-06-15"]', 'TTFFT'],
        ['ColumnValues "order date" in ["2022-06-15", NULL]', 'TFTTF'],
        ['ColumnValues "order date" not in ["2022-06-15", NULL]', 'FTFFT'],
      ]);
    }
  });

  test('NULL alone', async () => {
    await testValues('x DATE', [null, '2022-01-01'], 'Column.x.ColumnValues.Compliance', [
      [ruleWith(new DateBasedCondition('=', [new NullDateExpression()])), 'TF'],
      [ruleWith(new DateBasedCondition('!=', [new NullDateExpression()])), 'FT'],
    ]);
  });

  test('rules on a table', async () => {
    const fine = compliance('order_date', 1);
    const months = ['2022-02-01', '2022-03-01', '2022-04-01'];
    const dates = '"2022-01-05", "2022-03-15"';
    for (const type of ['STRING', 'DATE']) {
      await testRules(orders(months, type), [
        ['ColumnValues "order_date" > "2022-01-01"', 'passed', fine],
        ['ColumnValues "order_date" >= "2022-02-01"', 'passed', fine],
        ['ColumnValues "order_date" < "2023-01-01"', 'passed', fine],
        ['ColumnValues "order_date" between "2022-01-01" and "2022-12-31"', 'passed', fine],
        ['ColumnValues "order_date" < (now() - 1 days)', 'passed', fine],
        [
          'ColumnValues "order_date" > "2023-01-01"',
          'failed',
          compliance('order_date', 0),
          unmet('0.0'),
        ],
      ]);
      await testRules(orders(['2022-01-05', '2022-01-05', '2022-03-15'], type), [
        [`ColumnValues "order_date" in [${dates}]`, 'passed', fine],
      ]);
      await testRules(orders(['2022-02-01', null, '2022-04-01'], type), [
        [
          'ColumnValues "order_date" > "2022-01-01"',
          'failed',
          compliance('order_date', 2 / 3),
          unmet(2 / 3),
        ],
        ['ColumnValues "order_date" != "2099-01-01"', 'passed', fine],
        ['ColumnValues "order_date" not in ["2099-01-01"]', 'passed', fine],
        [
          'ColumnValues "order_date" > "2022-01-01" with threshold > 0.6',
          'passed',
          compliance('order_date', 2 / 3),
        ],
      ]);
      await testRules(orders(['2021-06-01', '2022-03-01', '2022-04-01'], type), [
        ['ColumnValues "order_date" > "2022-01-01" where "id > 1"', 'passed', fine],
      ]);
    }
  });

  test('now() stands for the whole day', async (context) => {
    context.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2024, 1, 29, 13, 45, 10) });
    const values = ['2024-02-28', '2024-02-29', '2024-02-29 23:00:00', '2024-03-01'];
    await testValues('x STRING', values, 'Column.x.ColumnValues.Compliance', [
      ['ColumnValues "x" > now()', 'FFFT'],
      ['ColumnValues "x" = now()', 'FTTF'],
      ['ColumnValues "x" < (now() - 14 hours)', 'FFFF'],
      ['ColumnValues "x" <= (now() - 14 hours)', 'TFFF'],
      ['ColumnValues "x" >= (now() + 1 days)', 'FFFT'],
    ]);
  });

  test('operands that do not fit', async () => {
    const date = new StaticDate('2022-01-01');
    const none = new NullDateExpression();
    const invalid = (text: string) => `Invalid date operand in ColumnValues rule: ${text}`;
    for (const [operator, operands, reason] of [
      ['>', [none], 'ColumnValues date > requires exactly 1 date operand, got 0.'],
      [
        'between',
        [date, none],
        'ColumnValues date BETWEEN requires exactly 2 date operands, got 1.',
      ],
      ['>', [new StaticDate('2021-30-40')], invalid("'2021-30-40' is not a date")],
      ['between', [date, new StaticDate('2022-13-01')], invalid("'2022-13-01' is not a date")],
      ['in', [new StaticDate('2022-00-01'), none], invalid("'2022-00-01' is not a date")],
    ] as [DateBasedCondition['operator'], DateExpression[], string][]) {
      const rule = ruleWith(new DateBasedCondition(operator, operands));
      await testRules(column('x DATE', ['2022-01-02']), [
        [rule, 'failed', {}, unsupported(reason)],
      ]);
    }
    for (const [operator, operands, message] of [
      ['>', [], "A condition with '>' needs one operand, but has 0"],
      ['=', [date, date], "A condition with '=' needs one operand, but has 2"],
      ['in', [], "A condition with 'in' needs at least one operand, but has 0"],
      ['between', [date], "A condition with 'between' needs two operands, but has 1"],
    ] as const) {
      assert.throws(() => new DateBasedCondition(operator, operands), { message });
    }
  });
});

test('rules without a condition', async () => {
  const rule = new DQRule('ColumnValues', { parameters: { TargetColumn: 'x' } });
  assert.deepEqual(await evaluate(column('x INT', [1]), rule), {
    outcome: 'failed',
    failureReason: unsupported(
      'ColumnValues needs a condition on a text, a number or a date, such as in ["a","b"]',
    ),
    evaluatedMetrics: {},
  });
});
