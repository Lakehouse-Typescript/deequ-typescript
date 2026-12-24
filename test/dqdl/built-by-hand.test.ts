import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  AtomicNumberOperand,
  BinaryExpressionOperand,
  type Condition,
  DateBasedCondition,
  DQAnalyzer,
  DQRule,
  type DQRuleOptions,
  DQRuleParameterValue,
  DQRuleset,
  Duration,
  DurationBasedCondition,
  EvaluateDataQuality,
  KeywordStringOperand,
  NumberBasedCondition,
  QuotedStringOperand,
  Size,
  SizeBasedCondition,
  StaticDate,
  StringBasedCondition,
  Tag,
} from '../../src/dqdl/index.ts';
import { column } from '../helpers.ts';
import { parse, parseRule } from './parse.ts';

const ofColumn = { TargetColumn: 'x' };
const [two, three] = [2, 3].map((value) => new AtomicNumberOperand(value));
const more = (value: number) => new NumberBasedCondition('>', [value]);

describe('the text of a rule can be read again', () => {
  for (const [name, rule, text] of [
    [
      'quotes in all texts',
      new DQRule('ColumnValues', {
        parameters: { TargetColumn: 'my "x"' },
        condition: new StringBasedCondition('in', ['say "a"', "it's", 'b']),
        whereClause: 'y = "c"',
        labels: { team: '"d"' },
        tags: [new Tag('note', '"e"')],
      }),
      String.raw`ColumnValues "my \"x\"" in ["say \"a\"","it's","b"] ` +
        String.raw`where "y = \"c\"" labels=["team"="\"d\""] with note = "\"e\""`,
    ],
    [
      'parameters that are no words',
      new DQRule('IsUnique', {
        parameters: {
          TargetColumn1: new DQRuleParameterValue('a b', { isQuoted: false }),
          TargetColumn2: new DQRuleParameterValue('c', { isQuoted: false }),
        },
      }),
      'IsUnique "a b" c',
    ],
    [
      'parameters in another order',
      new DQRule('ReferentialIntegrity', {
        parameters: { ReferenceDatasetColumns: 'ref.id', PrimaryDatasetColumns: 'id' },
        condition: more(0.9),
      }),
      'ReferentialIntegrity "id" "ref.id" > 0.9',
    ],
    [
      'big, small and negative numbers',
      new DQRule('Sum', {
        parameters: ofColumn,
        condition: new NumberBasedCondition('in', [1e21, 1e-7, -2.5]),
      }),
      'Sum "x" in [1000000000000000000000,0.0000001,-2.5]',
    ],
    [
      'expressions',
      new DQRule('RowCount', {
        condition: new NumberBasedCondition('>', [
          new BinaryExpressionOperand('*', two, new BinaryExpressionOperand('+', three, two)),
        ]),
      }),
      'RowCount > 2 * (3 + 2)',
    ],
    [
      'texts that look like dates',
      new DQRule('ColumnValues', {
        parameters: ofColumn,
        condition: new DateBasedCondition('>', [new StaticDate('2024-01-31')]),
      }),
      'ColumnValues "x" > "2024-01-31"',
    ],
    [
      'lengths of time',
      new DQRule('DataFreshness', {
        parameters: ofColumn,
        condition: new DurationBasedCondition('between', [
          new Duration(1, 'hours'),
          new Duration(2, 'days'),
        ]),
      }),
      'DataFreshness "x" between 1 hours and 2 days',
    ],
    [
      'sizes',
      new DQRule('FileSize', { condition: new SizeBasedCondition('<', [new Size(10, 'MB')]) }),
      'FileSize < 10 MB',
    ],
  ] as const) {
    test(name, () => {
      assert.equal(String(rule), text);
      const read = parseRule(text);
      assert.equal(String(read), text);
      assert.deepEqual(read.parameters, rule.parameters);
      assert.deepEqual([read.tags, read.labels], [rule.tags, rule.labels]);
      assert.equal(read.whereClause, rule.whereClause);
      assert.equal(read.condition?.kind, rule.condition?.kind);
    });
  }

  test('texts in lists keep their value', () => {
    const texts = ['a', '2024-01-31x', 'NULL', String.raw`\d+`, 'line\nbreak', '$name'];
    const rule = new DQRule('ColumnValues', {
      parameters: ofColumn,
      condition: new StringBasedCondition('in', texts),
    });
    assert.deepEqual(parseRule(String(rule)).condition, rule.condition);
  });

  test('composite rules', () => {
    const [a, b, c] = ['a', 'b', 'c'].map(
      (name) => new DQRule('IsComplete', { parameters: { TargetColumn: name } }),
    );
    for (const [rule, text] of [
      [
        DQRule.composite('or', [DQRule.composite('and', [a, b]), c]),
        '((IsComplete "a") AND (IsComplete "b")) OR (IsComplete "c")',
      ],
      [
        DQRule.composite('and', [DQRule.composite('and', [a, b]), c]),
        '(IsComplete "a") AND (IsComplete "b") AND (IsComplete "c")',
      ],
      [
        DQRule.composite('and', [DQRule.composite('and', [a, b], { labels: { k: 'v' } }), c]),
        '(((IsComplete "a") AND (IsComplete "b")) labels=["k"="v"]) AND (IsComplete "c")',
      ],
    ] as const) {
      assert.equal(String(rule), text);
      const read = parseRule(text);
      assert.deepEqual(read, rule);
      assert.equal(String(read), text);
    }
  });

  test('rulesets', () => {
    const ruleset = new DQRuleset([new DQRule('RowCount', { condition: more(1) })], {
      analyzers: [new DQAnalyzer('Completeness', { TargetColumn: 'my "x"' })],
      metadata: { Version: '"1"' },
      primarySourceName: 'the "orders"',
      additionalDataSourcesNames: ['a "b"'],
      variables: { quoted: 'say "a"', list: ['"', 'b'] },
      defaultLabels: { team: '"c"' },
    });
    assert.equal(
      String(ruleset),
      [
        String.raw`Metadata = {`,
        String.raw`    "Version": "\"1\""`,
        '}',
        '',
        'DataSources = {',
        String.raw`    "Primary": "the \"orders\"",`,
        String.raw`    "AdditionalDataSources": [ "a \"b\"" ]`,
        '}',
        '',
        String.raw`quoted = "say \"a\""`,
        String.raw`list = ["\"", "b"]`,
        '',
        String.raw`DefaultLabels=["team"="\"c\""]`,
        '',
        'Rules = [',
        '    RowCount > 1',
        ']',
        '',
        'Analyzers = [',
        String.raw`    Completeness "my \"x\""`,
        ']',
      ].join('\n'),
    );
    const read = parse(String(ruleset));
    assert.equal(String(read), String(ruleset));
    assert.equal(read.primarySourceName, 'the "orders"');
    assert.deepEqual(read.additionalDataSourcesNames, ['a "b"']);
    assert.deepEqual(read.rules[0].labels, { team: '"c"' });
  });
});

describe('rules that make no sense', () => {
  /** Why a rule that was built by hand cannot be evaluated. */
  async function reasonOf(ruleType: string, options: DQRuleOptions): Promise<string | undefined> {
    const rule = new DQRule(ruleType as 'RowCount', options);
    const [outcome] = await EvaluateDataQuality.process(column('x INT', [1]), [rule]);
    assert.equal(outcome.outcome, 'failed');
    return outcome.failureReason?.replace('Rule (or nested rule) not supported due to: ', '');
  }

  test('fail and say what is wrong', async () => {
    const parameters = ofColumn;
    const empty: Condition = new StringBasedCondition('=', [new KeywordStringOperand('EMPTY')]);
    for (const [type, options, reason] of [
      [
        'IsCompleet',
        { parameters },
        "There is no rule type 'IsCompleet'. Did you mean 'IsComplete'?",
      ],
      ['Mean', { parameters }, 'Mean needs a condition on a number, such as > 0.9'],
      [
        'Mean',
        { parameters, condition: empty },
        'Mean needs a condition on a number, such as > 0.9',
      ],
      ['IsComplete', { parameters, condition: more(1) }, 'IsComplete takes no condition'],
      ['RowCount', { parameters, condition: more(1) }, 'RowCount takes no parameters, but has 1'],
      [
        'IsComplete',
        { parameters: { Column: 'x' } },
        'IsComplete takes the parameters TargetColumn, but has Column',
      ],
      [
        'SchemaMatch',
        { parameters: { ReferenceDatasetAlias: 'r' }, condition: more(0), whereClause: 'x > 0' },
        'Where clause is not supported for rule type: SchemaMatch',
      ],
      [
        'IsComplete',
        { parameters, whereClause: '' },
        'Empty where condition provided for rule type: IsComplete',
      ],
      [
        'Mean',
        { parameters, condition: more(0), thresholdCondition: more(0.5) },
        'Threshold condition not supported for rule type: Mean',
      ],
      [
        'AllStatistics',
        { parameters, condition: more(0) },
        'AllStatistics is for analyzers only, not for rules',
      ],
    ] as [string, DQRuleOptions, string][]) {
      assert.equal(await reasonOf(type, options), reason);
    }
  });

  test('cannot have parts next to nested rules', () => {
    const nestedRules = [new DQRule('RowCount', { condition: more(1) })];
    for (const [type, options, part] of [
      ['IsComplete', { nestedRules }, 'other'],
      ['Composite', { nestedRules, whereClause: 'x > 1' }, 'whereClause'],
      ['Composite', { nestedRules, condition: more(1) }, 'condition'],
    ] as const) {
      assert.throws(() => new DQRule(type, options), {
        code: 'INVALID_ARGUMENT',
        message: `A rule with nested rules has the type 'Composite' and no ${part}`,
      });
    }
  });

  test('analyzers have to measure something', () => {
    assert.throws(() => new DQAnalyzer('IsComplete', ofColumn), {
      code: 'INVALID_RULESET',
      message: 'IsComplete measures nothing, so it is no analyzer',
    });
    assert.throws(() => new DQAnalyzer('Completeness'), {
      code: 'INVALID_RULESET',
      message: 'Completeness takes 1 parameter (TargetColumn), but has 0',
    });
  });
});

test('plain numbers and texts are enough for conditions', async () => {
  const rules = [
    new DQRule('RowCount', { condition: new NumberBasedCondition('between', [1, 5]) }),
    new DQRule('ColumnValues', {
      parameters: ofColumn,
      condition: new StringBasedCondition('in', ['a', 'b', 'c']),
    }),
    new DQRule('ColumnValues', {
      parameters: ofColumn,
      condition: new StringBasedCondition('!=', [new QuotedStringOperand('d')]),
    }),
  ];
  const outcomes = await EvaluateDataQuality.process(column('x STRING', ['a', 'b', 'c']), rules);
  assert.deepEqual(
    outcomes.map(({ rule, outcome }) => [String(rule), outcome]),
    [
      ['RowCount between 1 and 5', 'passed'],
      ['ColumnValues "x" in ["a","b","c"]', 'passed'],
      ['ColumnValues "x" != "d"', 'passed'],
    ],
  );
});
