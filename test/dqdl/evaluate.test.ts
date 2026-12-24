import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { EvaluateDataQuality } from '../../src/dqdl/evaluate.ts';
import { StaticDateTime } from '../../src/dqdl/model/date-condition.ts';
import { DQRule } from '../../src/dqdl/model/rule.ts';
import { column, table } from '../helpers.ts';
import { rowOutcomes, testRules } from './outcomes.ts';
import { parse, parseRule } from './parse.ts';

const data = column('x INT', [1, 2]);

describe('arguments', () => {
  test('the ruleset can be a text, a ruleset or rules', async () => {
    const text = 'Rules = [ RowCount = 2, IsComplete "x" ]';
    const ruleset = parse(text);
    for (const rules of [text, ruleset, ruleset.rules]) {
      const outcomes = await EvaluateDataQuality.process(data, rules);
      assert.deepEqual(outcomes.map(({ outcome }) => outcome), ['passed', 'passed']);
      const { ruleOutcomes } = await EvaluateDataQuality.processRows(data, rules);
      assert.deepEqual(ruleOutcomes, outcomes);
    }
    assert.deepEqual(await EvaluateDataQuality.process(data, []), []);
  });

  test('that are wrong are named', async () => {
    const rules = 'Rules = [ RowCount = 2 ]';
    const isRuleset = 'The ruleset has to be DQDL text, a DQRuleset or an array of DQRule';
    const isData = 'has to be a Dataset or an array of objects';
    for (const [first, second, sources, message] of [
      [undefined, rules, {}, `The data ${isData}`],
      ['x', rules, {}, `The data ${isData}`],
      [{ x: 1 }, rules, {}, `The data ${isData}`],
      [data, undefined, {}, isRuleset],
      [data, {}, {}, isRuleset],
      [data, ['RowCount = 2'], {}, isRuleset],
      [data, rules, { ref: undefined }, `additionalDataSources.ref ${isData}`],
      [data, rules, { ref: { x: 1 } }, `additionalDataSources.ref ${isData}`],
      [data, rules, { primary: data }, "The name 'primary' stands for the data itself"],
      [data, rules, { Primary: data }, "The name 'Primary' stands for the data itself"],
    ] as any[]) {
      for (const evaluate of [EvaluateDataQuality.process, EvaluateDataQuality.processRows]) {
        await assert.rejects(evaluate(first, second, { additionalDataSources: sources }), {
          name: 'DeequError',
          code: 'INVALID_ARGUMENT',
          message,
        });
      }
    }
  });
});

test('rules that this library cannot evaluate say why', async () => {
  const history = 'needs the results of earlier runs, which this library does not keep';
  const files = 'looks at files, but this library only sees the data';
  for (const [rule, reason] of [
    ['DetectAnomalies "RowCount"', `DetectAnomalies ${history}`],
    ['RowCount > avg(last(3))', `avg(last(3)) ${history}`],
    ['RowCount between 1 and 2 * max(last(5))', `2 * max(last(5)) ${history}`],
    ['ColumnValues "x" > last() with threshold > 0.5', `last() ${history}`],
    ['FileFreshness "s3://bucket" > (now() - 3 days)', `FileFreshness ${files}`],
    ['FileMatch "s3://a" "s3://b"', `FileMatch ${files}`],
    ['FileUniqueness "s3://a" > 0.9', `FileUniqueness ${files}`],
    ['FileSize < 10 MB', `FileSize ${files}`],
  ]) {
    const message = `Rule (or nested rule) not supported due to: ${reason}`;
    await testRules(data, [[rule, 'failed', {}, message]]);
    assert.equal(await rowOutcomes(data, rule), 'NN', rule);
  }
});

test('analyzers, metadata and the names of data sources have no effect', async () => {
  const outcomes = await EvaluateDataQuality.process(
    data,
    `Metadata = { "Version": "1.0" }
    DataSources = { "Primary": "other", "AdditionalDataSources": [ "missing" ] }
    Rules = [ CustomSql "select count(*) from primary" = 2 ]
    Analyzers = [ Completeness "missing" ]`,
  );
  assert.deepEqual(outcomes.map(({ outcome }) => outcome), ['passed']);
});

test('the time that counts is that of the evaluation', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2024, 0, 31, 23, 59) });
  const rule = parseRule('ColumnValues "day" = now()');
  const days = column('day STRING', ['2024-02-01', '2024-02-01']);
  const time = new StaticDateTime('10:30');
  assert.equal(await rowOutcomes(days, rule), 'FF');
  assert.deepEqual(time.evaluate(), new Date('2024-01-31T10:30Z'));
  context.mock.timers.setTime(Date.UTC(2024, 1, 1));
  assert.equal(await rowOutcomes(days, rule), 'TT');
  assert.deepEqual(time.evaluate(), new Date('2024-02-01T10:30Z'));
});

test('dates are compared by their day, and times in lists mean today', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2024, 0, 31, 12) });
  const times = column('t TIMESTAMP', ['2024-01-30 23:59:59', '2024-01-31 00:00:01', '2024-02-01']);
  for (const [rule, rows] of [
    ['ColumnValues "t" > "2024-01-31"', 'FFT'],
    ['ColumnValues "t" = "2024-01-31"', 'FTF'],
    ['ColumnValues "t" in ["10:30","2024-02-01"]', 'FTT'],
  ]) {
    assert.equal(await rowOutcomes(times, rule), rows, rule);
  }
});

test('escape sequences in statements are read once', async () => {
  const texts = column('t STRING', ['line\nbreak', 'a\\nb', 'a\\nb', 'a"', 'a"', 'a\\"']);
  const count = (condition: string, expected: number) =>
    `CustomSql "select count(*) from primary where ${condition}" = ${expected}`;
  await testRules(texts, [
    [count(String.raw`t = 'a\\nb'`, 2), 'passed', { 'Dataset.*.CustomSQL': 2 }],
    [count(String.raw`t = 'line\nbreak'`, 1), 'passed', { 'Dataset.*.CustomSQL': 1 }],
    [count(String.raw`t = 'a\"'`, 2), 'passed', { 'Dataset.*.CustomSQL': 2 }],
    [count(String.raw`t = 'a\\\"'`, 1), 'passed', { 'Dataset.*.CustomSQL': 1 }],
  ]);
});

test('long chains of rules', { timeout: 20_000 }, async () => {
  const count = 3000;
  const text = Array.from({ length: count }, (_, i) => `(ColumnValues "x" != ${-i})`).join(' and ');
  const rule = parseRule(text);
  assert.equal(rule.nestedRules.length, count);
  assert.equal(String(rule), text.replaceAll(' and ', ' AND '));
  await testRules(data, [[rule, 'passed', { 'Column.x.ColumnValues.Compliance': 1 }]]);
  assert.equal(await rowOutcomes(column('x INT', [1, 0, -7, -3000]), rule), 'TFFT');
});

test('long comments', () => {
  const text = `${'# nothing\n\n'.repeat(200_000)}Rules = [ RowCount > 1 ] # the end`;
  assert.equal(parse(text).rules.length, 1);
});

test('the same rule twice', async () => {
  const rule = new DQRule('IsComplete', { parameters: { TargetColumn: 'x' } });
  const outcomes = await EvaluateDataQuality.process(table('x INT', [[1], [null]]), [rule, rule]);
  assert.deepEqual(outcomes.map((outcome) => outcome.outcome), ['failed', 'failed']);
});
