import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { DQAnalyzer, DQRule } from '../../src/dqdl/model/rule.ts';
import { DQRuleset } from '../../src/dqdl/model/ruleset.ts';
import { parse, rejects } from './parse.ts';

const lines = (...texts: string[]): string => texts.join('\n');

const METADATA = lines('Metadata = {', '    "Version": "1.0"', '}');
const RULES = lines('Rules = [', '    IsPrimaryKey "colA"', ']');

describe('rules', () => {
  test('have a type each, in their order', () => {
    const { rules, analyzers } = parse('Rules = [ RowCount > 1, ColumnCount = 3]');
    assert.deepEqual(
      rules.map((rule) => [rule.ruleType, String(rule)]),
      [['RowCount', 'RowCount > 1'], ['ColumnCount', 'ColumnCount = 3']],
    );
    assert.deepEqual(analyzers, []);
  });

  test('are single ones and composites', () => {
    const ruleset = parse(
      'Rules = [    Completeness "col_1" < 0.5, ' +
        '    (Uniqueness "col_2" between 0.2 and 0.4) and (Completeness "col_2" > 0.7),' +
        '    RowCount = 100]',
    );
    assert.equal(
      String(ruleset),
      lines(
        'Rules = [',
        '    Completeness "col_1" < 0.5,',
        '    (Uniqueness "col_2" between 0.2 and 0.4) AND (Completeness "col_2" > 0.7),',
        '    RowCount = 100',
        ']',
      ),
    );
  });

  test('the same text gives the same ruleset', () => {
    const text = 'Rules = [ IsPrimaryKey "colA" "colB" ]';
    assert.notEqual(parse(text), parse(text));
    assert.deepEqual(parse(text), parse(text));
  });
});

describe('metadata and data sources', () => {
  test('are read and printed', () => {
    const version = 'Metadata = { "Version": "1.0" }';
    const primary = '"Primary": "orders-table"';
    const additional = '"AdditionalDataSources": [ "ref-table" ]';
    for (const [sources, name, additionalNames, printed] of [
      ['', undefined, [], []],
      [`{ ${primary} }`, 'orders-table', [], [`    ${primary}`]],
      [
        `{ ${primary}, ${additional} }`,
        'orders-table',
        ['ref-table'],
        [`    ${primary},`, `    ${additional}`],
      ],
      [`{ ${additional} }`, undefined, ['ref-table'], [`    ${additional}`]],
    ] as const) {
      const dataSources = sources === '' ? '' : `DataSources = ${sources}`;
      const ruleset = parse(`${version}\n${dataSources} \nRules = [ IsPrimaryKey "colA" ]`);
      assert.deepEqual(ruleset.metadata, { Version: '1.0' });
      assert.equal(ruleset.primarySourceName, name);
      assert.deepEqual(ruleset.additionalDataSourcesNames, additionalNames);
      assert.deepEqual(ruleset.rules.map(({ ruleType }) => ruleType), ['IsPrimaryKey']);
      const middle = printed.length === 0 ? [] : [lines('DataSources = {', ...printed, '}')];
      assert.equal(String(ruleset), [METADATA, ...middle, RULES].join('\n\n'));
      assert.deepEqual(parse(String(ruleset)), ruleset);
    }
  });

  test('can be left out', () => {
    const ruleset = parse('Rules = [ IsPrimaryKey "colA" ]');
    assert.deepEqual(ruleset.metadata, {});
    assert.equal(ruleset.primarySourceName, undefined);
    assert.equal(String(ruleset), RULES);
  });

  test('can have several additional sources, with any names', () => {
    const { additionalDataSourcesNames } = parse(
      'DataSources = { "AdditionalDataSources": [ "my table", "a,b" ] } Rules = [ RowCount > 1 ]',
    );
    assert.deepEqual(additionalDataSourcesNames, ['my table', 'a,b']);
  });

  test('have no other keys', () => {
    const rules = 'Rules = [ IsPrimaryKey "colA" ]';
    const metadata = 'Metadata = { "Version": "1.0" }';
    for (const [head, section] of [
      ['Metadata = { "VersionFoo": "1.0" }', 'Metadata'],
      [
        `${metadata} DataSources = ` +
          '{ "PrimaryFoo": "orders-table", "AdditionalDataSources": [ "ref-table" ] }',
        'Sources',
      ],
      [
        `${metadata} DataSources = ` +
          '{ "Primary": "orders-table", "AdditionalDataSourcesFoo": [ "ref-table" ] }',
        'Sources',
      ],
    ]) {
      rejects(`${head} ${rules}`, `Unsupported key provided in ${section} section`);
    }
    rejects(`Metadata = {} ${rules}`, 'Empty dictionary provided');
    rejects(`DataSources = {} ${rules}`, 'Empty dictionary provided');
    rejects(
      `DataSources = { "AdditionalDataSources": "a" } ${rules}`,
      'Additional sources must be an array of values.',
    );
  });
});

describe('analyzers', () => {
  const sources =
    'DataSources = { "Primary": "orders-table", "AdditionalDataSources": [ "ref-table" ] }';
  const printedSources = lines(
    'DataSources = {',
    '    "Primary": "orders-table",',
    '    "AdditionalDataSources": [ "ref-table" ]',
    '}',
  );

  test('follow the rules', () => {
    const ruleset = parse(
      `Metadata = { "Version": "1.0" }\n${sources}\n` +
        'Rules = [ IsPrimaryKey "colA" ] \nAnalyzers = [ Completeness "colA" ]',
    );
    assert.equal(ruleset.primarySourceName, 'orders-table');
    assert.deepEqual(ruleset.additionalDataSourcesNames, ['ref-table']);
    assert.deepEqual(ruleset.rules.map(String), ['IsPrimaryKey "colA"']);
    assert.deepEqual(ruleset.analyzers.map(({ ruleType }) => ruleType), ['Completeness']);
    assert.equal(
      String(ruleset),
      [
        METADATA,
        printedSources,
        RULES,
        lines('Analyzers = [', '    Completeness "colA"', ']'),
      ].join('\n\n'),
    );
  });

  test('need no rules', () => {
    const analyzers = 'Analyzers = [ RowCount, Completeness of "col-A" ]';
    for (const text of [analyzers, `Rules = [] ${analyzers}`]) {
      const ruleset = parse(text);
      assert.deepEqual(ruleset.rules, []);
      assert.deepEqual(
        ruleset.analyzers.map(({ ruleType, parameters }) => [ruleType, parameters]),
        [['RowCount', {}], ['Completeness', { TargetColumn: 'col-A' }]],
      );
      const { isQuoted, connectorWord } = ruleset.analyzers[1].parameterValues.TargetColumn;
      assert.deepEqual([isQuoted, connectorWord], [true, 'of']);
    }
  });

  test('are printed without rules as well', () => {
    const withSources = parse(
      `Metadata = { "Version": "1.0" }\n${sources}\n` +
        'Analyzers = [ RowCount, Completeness "colA", Uniqueness of col_A ]',
    );
    assert.equal(withSources.primarySourceName, 'orders-table');
    assert.deepEqual(withSources.additionalDataSourcesNames, ['ref-table']);
    assert.deepEqual(withSources.rules, []);
    const analyzers = lines(
      'Analyzers = [',
      '    RowCount,',
      '    Completeness "colA",',
      '    Uniqueness of col_A',
      ']',
    );
    assert.equal(String(withSources), [METADATA, printedSources, analyzers].join('\n\n'));
    const all = parse(
      'Analyzers = [ Completeness "colA", AllStatistics of AllColumns, Uniqueness of "col_A" ]',
    );
    assert.deepEqual(
      all.analyzers.map(({ ruleType }) => ruleType),
      ['Completeness', 'AllStatistics', 'Uniqueness'],
    );
    assert.equal(
      String(all),
      lines(
        'Analyzers = [',
        '    Completeness "colA",',
        '    AllStatistics of AllColumns,',
        '    Uniqueness of "col_A"',
        ']',
      ),
    );
  });

  test('or rules have to be there', () => {
    for (const text of ['Rules = []', 'Analyzers = []', 'Rules = [] Analyzers = []']) {
      rejects(text, 'No rules or analyzers provided.');
    }
  });
});

test('a ruleset that is built by hand is printed as a document', () => {
  const ruleset = new DQRuleset([new DQRule('IsComplete', { parameters: { TargetColumn: 'a' } })], {
    analyzers: [new DQAnalyzer('RowCount')],
    metadata: { Version: '1.0' },
    primarySourceName: 'orders',
    additionalDataSourcesNames: ['x', 'y'],
    variables: { one: 'a', more: ['b', 'c'] },
    defaultLabels: { team: 'data' },
  });
  const text = lines(
    METADATA,
    '',
    'DataSources = {',
    '    "Primary": "orders",',
    '    "AdditionalDataSources": [ "x", "y" ]',
    '}',
    '',
    'one = "a"',
    'more = ["b", "c"]',
    '',
    'DefaultLabels=["team"="data"]',
    '',
    'Rules = [',
    '    IsComplete "a"',
    ']',
    '',
    'Analyzers = [',
    '    RowCount',
    ']',
  );
  assert.equal(String(ruleset), text);
  assert.equal(String(parse(text)), text);
});
