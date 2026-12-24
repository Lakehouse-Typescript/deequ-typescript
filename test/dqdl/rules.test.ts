import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  AtomicNumberOperand,
  NumberBasedCondition,
} from '../../src/dqdl/model/number-condition.ts';
import { DQRuleParameterValue } from '../../src/dqdl/model/parameter.ts';
import { DQRule } from '../../src/dqdl/model/rule.ts';
import { parse, parseRule, parseRules } from './parse.ts';

/** Rules in the form in which they are printed. */
const RULES = [
  'IsPrimaryKey "colA"',
  'IsPrimaryKey "colA" "colB"',
  'IsPrimaryKey colA "col B"',
  'IsPrimaryKey "colA" "colB" "colC"',
  'IsPrimaryKey "colA" where "colA > 100"',
  'RowCount = 100',
  'RowCount != 100',
  'RowCount = -100',
  'RowCount = 100 where "colA > 100"',
  'RowCount between (0.9 * average(last(10))) and 1.1 * average(last(10))',
  'RowCount not between (0.9 * average(last(10))) and 1.1 * average(last(10))',
  'RowCountMatch "reference" = 1.0',
  'RowCountMatch "reference" >= 0.95',
  'RowCountMatch "reference" between 0.8 and 0.98',
  'Completeness "col_1" between 0.5 and 0.8',
  'Completeness of col_1 between 0.5 and 0.8',
  'Completeness of col_1 not between 0.5 and 0.8',
  'Completeness "col_1" between 0.5 and 0.8 where "col-A > 100"',
  'IsComplete "col_1"',
  'IsComplete "col_1" where "col-A > 100"',
  'Completeness "col_1" between -0.5 and -0.4',
  'Completeness "col_1" between (0.9 * avg(last(10))) and (1.1 * avg(last(10)))',
  'ColumnDataType "col_1" = "String"',
  'ColumnDataType "col_1" != "String"',
  'ColumnDataType "col_2" = "Integer"',
  'ColumnDataType "col_1" = "String" with threshold between 0.4 and 0.8',
  'ColumnDataType "col_1" in ["Date","String"]',
  'ColumnDataType "col_1" in ["Date","String"] with threshold > 0.9',
  'ColumnDataType "col_1" = "String" where "col-A > 100"',
  'ColumnNamesMatchPattern "aws_.*_[a-zA-Z0-9]+"',
  'ColumnExists "load_dt"',
  'ColumnCount >= 100',
  'ColumnCount = avg(std(last(10)))',
  'ColumnCount != avg(std(last(10)))',
  'ColumnCount = avg(std(last(percentile(1,2,3))))',
  'ColumnCount > -100.123456',
  'ColumnCorrelation "col_1" "col_2" between 0.4 and 0.8',
  'ColumnCorrelation of col_1 col_2 between 0.4 and 0.8',
  'ColumnCorrelation of col_1 and "col abc" between 0.4 and 0.8',
  'ColumnCorrelation "col_1" "col_2" between -0.44444 and 0.888888',
  'ColumnCorrelation "col_1" "col_2" between 0.4 and 0.8 where "col-A > 100"',
  'Uniqueness "col_1" between 0.1 and 0.2',
  'Uniqueness "col_1" between 0.1 and 0.2 where "col-A > 100"',
  'Uniqueness "col_1" "col_2" > 0.5',
  'Uniqueness "col_1" "col_2" "col_3" > 0.5',
  'IsUnique "col_1"',
  'IsUnique "col_1" "col_2"',
  'IsUnique "col_1" "col_2" "col_3"',
  'IsUnique "col_1" where "col-A > 100"',
  'Uniqueness "col_1" between -0.00000001 and 0.00000000000002',
  'ColumnValues "col_1" between "2022-06-01" and "2022-06-30"',
  'ColumnValues "col_1" between "2022-06-01" and "2022-06-30" where "col-A > 100"',
  'ColumnValues "load_dt" > (now() - 1 days)',
  'ColumnValues "order-id" in [1,2,3,4]',
  'ColumnValues "order-id" in [1,2,3,4,NULL]',
  'ColumnValues "order-id" not in [1,2,3,4]',
  'ColumnValues "order-id" in ["1","2","3","4"]',
  'ColumnValues "order-id" not in ["1","2","3","4"]',
  'ColumnValues "col-A" < (now() + 4 minutes)',
  'ColumnValues "col-A" < (now() - 25 minutes)',
  'ColumnValues "col-A" > "9:30 AM"',
  'ColumnValues "col-A" > "9:30 PM"',
  'ColumnValues "col-A" > "19:30"',
  'ColumnValues "col-A" between "9:00 AM" and "21:50"',
  'Sum "col_A-B.C" > 100.0',
  'Sum "col_A-B.C" > -100.0',
  'Sum "col_A-B.C" > -100.0 where "col-A > 100"',
  'Mean "col_A-B.CD" between 10 and 20',
  'Mean "col_A-B.CD" between -20 and -10',
  'Mean "col_A-B.CD" between -20 and -10 where "col-A > 100"',
  'StandardDeviation "col_A-B.CD" <= 10.0',
  'StandardDeviation "col_A-B.CD" <= -10000.0',
  'StandardDeviation "col_A-B.CD" <= -10000.0 where "col-A > 100"',
  'Variance "col_A-B.CD" <= 10.0',
  'Variance "col_A-B.CD" between 0.1 and 0.5',
  'Variance "col_A-B.CD" <= -10000.0 where "col-A > 100"',
  'Entropy "col_A-B.CD" <= 10.0',
  'Entropy "col_A-B.CD" between 10 and 30',
  'Entropy "col_A-B.CD" between 10 and 30 where "col-A > 100"',
  'DistinctValuesCount "col_A-B.CD" > 1000',
  'DistinctValuesCount "col_A-B.CD" between 10 and 30',
  'DistinctValuesCount "col_A-B.CD" between 10 and 30 where "col-A > 100"',
  'UniqueValueRatio "col_A-B.CD" < 0.5',
  'UniqueValueRatio "col_A-B.CD" between 0.1 and 0.5',
  'UniqueValueRatio "col_A-B.CD" between 0.1 and 0.5 where "col-A > 100"',
  'ColumnLength "col_A-B.CD" < 10',
  'ColumnLength "col_A-B.CD" >= 100',
  'ColumnLength "col_A-B.CD" >= 100 where "col-A > 100"',
  'ColumnValues "col-A" matches "[a-zA-Z0-9]*"',
  'ColumnValues "col-A" not matches "[a-zA-Z0-9]*"',
  'ColumnValues "col-A" >= now()',
  'ColumnValues "col-A" between (now() - 3 hours) and now()',
  'ColumnValues "col-A" not between (now() - 3 hours) and now()',
  'ColumnValues "col-A" between now() and (now() + 3 hours)',
  'ColumnValues "col-A" < (now() + 4 days)',
  'ColumnValues "col-A" = (now() - 3 hours)',
  'ColumnValues "col-A" != (now() - 3 hours)',
  'ColumnValues "col-A" in [now(),(now() - 3 hours),now(),(now() + 4 days)]',
  'ColumnValues "col-A" not in [now(),(now() - 3 hours),now(),(now() + 4 days)]',
  'ColumnValues "col-A" between (now() - 3 hours) and (now() + 14 days)',
  'ColumnValues "col-A" not between (now() - 3 hours) and (now() + 14 days)',
  'ColumnValues "col-A" matches "[a-z]*" with threshold <= 0.4',
  'ColumnValues "col-A" not matches "[a-z]*" with threshold <= 0.4',
  'ColumnValues "col-A" in ["A","B"] with threshold <= 0.4',
  'ColumnValues "col-A" in [1,2,3] with threshold > 0.98',
  'ColumnValues "col-A" = "A" with threshold > 0.98',
  'ColumnValues "col-A" = NULL',
  'ColumnValues "col-A" = EMPTY',
  'ColumnValues "col-A" = WHITESPACES_ONLY',
  'ColumnValues "col-A" != NULL',
  'ColumnValues "col-A" != EMPTY',
  'ColumnValues "col-A" != WHITESPACES_ONLY',
  'ColumnValues "col-A" in ["a",NULL]',
  'ColumnValues "col-A" not in ["a",NULL]',
  'ColumnValues "col-A" in ["a",NULL,EMPTY,WHITESPACES_ONLY]',
  'ColumnValues "col-A" in [NULL,EMPTY,WHITESPACES_ONLY]',
  '(ColumnValues "col-A" not in [NULL,EMPTY,WHITESPACES_ONLY]) OR (ColumnValues "col-B" != ' +
    'WHITESPACES_ONLY)',
  '(ColumnValues "col-A" in [NULL,EMPTY,WHITESPACES_ONLY]) AND (ColumnValues "col-B" != ' +
    'WHITESPACES_ONLY)',
  'ColumnValues "col-A" <= 0.4 with threshold between 0.4 and 0.8',
  'ColumnValues "col-A" <= 0.4 with threshold not between 0.4 and 0.8',
  'ColumnValues "col-A" > 0.4 with threshold > 0.4',
  'ColumnValues "col-A" in ["2022-01-01"] with threshold > 0.98',
  'ColumnValues "col-A" in [NULL]',
  'ColumnValues "col-A" in ["2022-01-01",NULL] with threshold > 0.98',
  'ColumnValues "col-A" not in ["2022-01-01",NULL] with threshold > 0.98',
  'ColumnValues "col-A" = 1 with threshold > 0.98',
  'ColumnValues "col-A" = "2022-01-01" with threshold > 0.98',
  'DataFreshness "col-A" <= 3 days',
  'DataFreshness "col-A" > 3 minutes',
  'DataFreshness "col-A" > 90 minutes',
  'DataFreshness "col-A" between 2 days and 4 days',
  'DataFreshness "col-A" between 2 minutes and 4 minutes',
  'DataFreshness "col-A" <= 3 days where "col-A > 100"',
  'ReferentialIntegrity "col-A" "reference.col-A1" between 0.4 and 0.6',
  'ReferentialIntegrity "col-A" "reference.col-A1" > 0.98',
  'ReferentialIntegrity "col-A" "reference.col-A1" = 0.99',
  'ReferentialIntegrity "col-A,col-B" "reference.{col-A1,col-A2}" = 0.99',
  'DatasetMatch "reference" "ID1,ID2" = 0.99',
  'DatasetMatch "reference" "ID1,ID2" "colA,colB,colC" = 0.99',
  'DatasetMatch "reference" "ID1->ID11,ID2->ID22" "colA->colAA" between 0.4 and 0.8',
  'SchemaMatch "ref-1" between 0.4 and 0.9',
  'SchemaMatch "ref-1" >= 0.6',
  'SchemaMatch "ref-1" >= 1.0',
  'AggregateMatch "sum(col-A)" "sum(colB)" > 0.9',
  'AggregateMatch "sum(col-A)" "sum(reference.colA)" > 0.1',
  'AggregateMatch "avg(col-A)" "avg(reference.colA)" between 0.8 and 0.9',
  'AggregateMatch "SUM(col-A)" "SUM(reference.colA)" >= 0.95',
  'CustomSql "select count(*) from primary" > 0',
  'CustomSql "select col-A from primary"',
  'CustomSql "select col-A from primary" with threshold > 0.5',
  'DetectAnomalies "RowCount"',
  'DetectAnomalies of RowCount',
  'DetectAnomalies of Completeness of "colA"',
  'DetectAnomalies of ColumnCorrelation of "colA" and "colB"',
  'FileMatch "S3://PATH" in ["hashList"]',
  'FileMatch "S3://PATH" in ["hashList","hashList"]',
  'FileMatch in ["hashList","hashList"]',
  'FileMatch "S3://PATH" in ["hashList","hashList"] with hashAlgorithm = "MD5"',
  'FileMatch "S3://PATH1" "S3://PATH2" with randomTagThing = "@sampom"',
  'FileMatch "S3://PATH1" in ["a"] with tag1 = "sampom" with tag2 = "pomsam"',
  'FileMatch "S3://PATH1" "S3://PATH2"',
  'FileUniqueness "S3://PATH1" >= 0.9',
  'FileFreshness "S3://PATH" between "2023-02-07" and "2024-07-15"',
  'FileFreshness "S3://PATH" > (now() - 3 days)',
  'FileUniqueness "S3://PATH" > 0.9',
  'FileUniqueness > 0.5',
  'FileSize between 1 B and 1 GB',
  'FileSize not between 50 GB and 1 TB',
  'FileSize > 5 B',
  'FileSize >= 5 KB',
  'FileSize < 5 MB',
  'FileSize <= 5 GB',
  'FileSize = 5 TB',
  'FileSize != 5 B',
  'FileSize in [5 B]',
  'FileSize not in [500 KB,150 GB]',
  '(RowCount > 0) OR (IsComplete "colA") OR (IsUnique "colA")',
  '(RowCount > 0) OR ((IsComplete "colA") AND (IsUnique "colA"))',
  '((RowCount > 0) AND (IsComplete "colB")) OR ((IsComplete "colA") AND (IsUnique "colA"))',
  'FileFreshness "S3://PATH" > (now() - 30 minutes)',
  'FileFreshness "S3://PATH" > (now() + 45 minutes)',
  'FileFreshness "S3://PATH" > "9:30 AM"',
  'FileFreshness "S3://PATH" > "9:30 PM"',
  'FileFreshness "S3://PATH" > "09:30"',
  'FileFreshness "S3://PATH" > "13:30"',
  'FileFreshness "S3://PATH" > "21:45"',
  'FileFreshness "S3://PATH" > "21:45" with timeZone = "America/New_York"',
  'FileFreshness "S3://PATH" between "9:30 AM" and "9:30 PM"',
  'FileFreshness "S3://PATH" between "9:30 AM" and "9:30 AM"',
  'FileFreshness "S3://PATH" between "09:30" and "21:45"',
  'FileFreshness "S3://PATH" between (now() - 2 hours) and "21:45"',
  'FileFreshness "S3://PATH" between (now() + 5 minutes) and "21:45"',
  'FileFreshness "S3://PATH" between "2024-01-01" and "21:45"',
  'FileFreshness "S3://PATH" between "2024-01-01" and (now() + 10 minutes)',
  'FileSize < 5 B labels=["key"="value"]',
  'FileSize < 5 B labels=["key1"="value1", "key2"="value2"]',
];

const ANALYZERS = [
  'RowCount',
  'RowCountMatch "reference"',
  'Completeness "col_1"',
  'ColumnCount',
  'ColumnCorrelation "col_1" "col_2"',
  'Uniqueness "col_1"',
  'Uniqueness "col_1" "col_2"',
  'Sum "col_A-B.C"',
  'Mean "col_A-B.CD"',
  'StandardDeviation "col_A-B.CD"',
  'Variance "col_A-B.CD"',
  'Entropy "col_A-B.CD"',
  'DistinctValuesCount "col_A-B.CD"',
  'UniqueValueRatio "col_A-B.CD"',
  'ReferentialIntegrity "col-A" "reference.col-A1"',
  'ReferentialIntegrity "col-A,col-B" "reference.{col-A1,col-A2}"',
  'DatasetMatch "reference" "ID1,ID2"',
  'DatasetMatch "reference" "ID1,ID2" "colA,colB,colC"',
  'DatasetMatch "reference" "ID1->ID11,ID2->ID22" "colA->colAA"',
  'SchemaMatch "ref-1"',
  'AggregateMatch "sum(col-A)" "sum(colB)"',
  'AggregateMatch "sum(col-A)" "sum(reference.colA)"',
  'AggregateMatch "avg(col-A)" "avg(reference.colA)"',
  'AggregateMatch "SUM(col-A)" "SUM(reference.colA)"',
  'CustomSql "select count(*) from primary"',
  'AllStatistics "id"',
];

const numbers = (operator: 'in' | '>', ...operands: number[]) =>
  new NumberBasedCondition(
    operator,
    operands.map((operand) => new AtomicNumberOperand(operand)),
  );

describe('rules as text', () => {
  test('are the text that was read', () => {
    for (const text of RULES) {
      assert.equal(String(parseRule(text)), text);
    }
  });

  test('are the text in JSON as well', () => {
    const text = 'ColumnValues "col-A" in ["A","B"]';
    assert.equal(JSON.stringify(parseRules(text)), JSON.stringify([text]));
  });

  test('the same text gives the same rule', () => {
    for (const text of [...RULES, 'IsComplete "colA" where "colB is NOT NULL"']) {
      const [first, second] = [parseRule(text), parseRule(text)];
      assert.notEqual(first, second);
      assert.deepEqual(first, second);
    }
  });

  test('blanks and comments do not matter', () => {
    const { rules } = parse(
      '# A comment with "quotes\nRules=[RowCount>1,# one\n\tColumnValues "a"in["1" , NULL]\r\n' +
        'with threshold>0.5]# the end',
    );
    assert.deepEqual(rules.map(String), [
      'RowCount > 1',
      'ColumnValues "a" in ["1",NULL] with threshold > 0.5',
    ]);
  });

  test('where, with and labels can come in any order', () => {
    const parts = ['where "b > 1"', 'with threshold > 0.5', 'with x = "1"', 'labels=["k"="v"]'];
    const text = `ColumnValues "a" > 1 ${parts.join(' ')}`;
    for (const order of [parts, parts.toReversed(), [parts[1], parts[3], parts[2], parts[0]]]) {
      assert.equal(String(parseRule(`ColumnValues "a" > 1 ${order.join(' ')}`)), text);
    }
  });
});

describe('analyzers', () => {
  test('are printed as they were read', () => {
    for (const text of ANALYZERS) {
      const { rules, analyzers } = parse(`Rules = [ IsComplete "colA" ] Analyzers = [ ${text} ]`);
      assert.equal(rules.length, 1);
      assert.deepEqual(analyzers.map(String), [text]);
    }
  });

  test('have parameters', () => {
    const { analyzers } = parse(
      'Rules = [ IsComplete "colA" ] Analyzers = [ Completeness "colA" ]',
    );
    assert.equal(analyzers[0].ruleType, 'Completeness');
    assert.deepEqual(analyzers[0].parameters, { TargetColumn: 'colA' });
  });
});

describe('parameters', () => {
  test('have the names of the rule type', () => {
    for (const [text, parameters] of [
      ['RowCount = 100', {}],
      ['ColumnCount >= 100', {}],
      ['IsPrimaryKey "colA"', { TargetColumn1: 'colA' }],
      ['(Completeness "col_1" between 0.5 and 0.8)', { TargetColumn: 'col_1' }],
      ['(ColumnDataType "col_1" = "String")', { TargetColumn: 'col_1' }],
      ['(ColumnDataType "col_1" in [ "String", "Boolean" ])', { TargetColumn: 'col_1' }],
      [
        '(ColumnNamesMatchPattern "aws_.*_[a-zA-Z0-9]+")',
        { PatternToMatch: 'aws_.*_[a-zA-Z0-9]+' },
      ],
      ['(ColumnExists "load_dt")', { TargetColumn: 'load_dt' }],
      [
        'ColumnCorrelation "col_1" "col_2" between 0.4 and 0.8',
        { TargetColumn1: 'col_1', TargetColumn2: 'col_2' },
      ],
      ['(Uniqueness "col_1" between 0.1 and 0.2)', { TargetColumn: 'col_1' }],
      [
        '(Uniqueness "col_1" "col_2" between 0.1 and 0.2)',
        { TargetColumn1: 'col_1', TargetColumn2: 'col_2' },
      ],
      ['(IsUnique "col_1")', { TargetColumn: 'col_1' }],
      ['(IsUnique "col_1" "col_2")', { TargetColumn1: 'col_1', TargetColumn2: 'col_2' }],
      ['ColumnValues "col_1" between "2022-06-01" and "2022-06-30"', { TargetColumn: 'col_1' }],
      ['ColumnValues "load_dt" > (now() - 2 days)', { TargetColumn: 'load_dt' }],
      ['DuplicateRowCount "id" "name" > 0', { TargetColumn1: 'id', TargetColumn2: 'name' }],
      ['FileFreshness "S3://path" > (now() - 3 days)', { DataPath: 'S3://path' }],
      ['FileFreshness > (now() - 3 days)', {}],
      [
        'FileMatch "s3://bucket1/" "s3://bucket2/"',
        { DataPath: 's3://bucket1/', CompareDataPath: 's3://bucket2/' },
      ],
      [
        'FileMatch "s3://bucket1/file1.json" "s3://bucket2/file2.json"',
        { DataPath: 's3://bucket1/file1.json', CompareDataPath: 's3://bucket2/file2.json' },
      ],
    ] as const) {
      const rule = parseRule(text);
      assert.equal(rule.ruleType, text.match(/\w+/)![0]);
      assert.deepEqual(rule.parameters, parameters, text);
    }
  });

  test('need no quotes', () => {
    const { rules, analyzers } = parse(
      'Rules = [ IsPrimaryKey colA "col\\"B" "col C", ColumnValues colA between 1 and 10 ] ' +
        'Analyzers = [ Completeness "col C", AllStatistics AllColumns ]',
    );
    assert.deepEqual(
      [...rules, ...analyzers].map(({ parameters }) => Object.values(parameters)),
      [['colA', 'col\\"B', 'col C'], ['colA'], ['col C'], ['AllColumns']],
    );
    const { TargetColumn1, TargetColumn2 } = rules[0].parameterValues;
    assert.deepEqual([TargetColumn1.isQuoted, TargetColumn2.isQuoted], [false, true]);
  });

  test('can be words that mean something elsewhere', () => {
    for (const name of ['days', 'B', 'NULL', 'Rules', 'now', 'threshold', '"2022-01-01"']) {
      assert.equal(String(parseRule(`IsComplete ${name}`)), `IsComplete ${name}`);
    }
  });

  test('are printed with their quotes and the word in front', () => {
    for (const [options, text] of [
      [{}, '"col-A"'],
      [{ isQuoted: true }, '"col-A"'],
      [{ isQuoted: false }, 'col-A'],
      [{ isQuoted: false, connectorWord: 'of' }, 'of col-A'],
      [{ isQuoted: true, connectorWord: 'of' }, 'of "col-A"'],
      [{ connectorWord: 'of', variable: 'variableName' }, 'of $variableName'],
    ] as const) {
      const parameter = new DQRuleParameterValue('col-A', options);
      assert.equal(String(parameter), text);
      assert.equal(parameter.value, 'col-A');
      assert.deepEqual(parameter, new DQRuleParameterValue('col-A', options));
    }
    assert.equal(new DQRuleParameterValue('col-A').isQuoted, true);
    assert.equal(new DQRuleParameterValue('col-A').connectorWord, undefined);
  });
});

describe('rules that are built by hand', () => {
  const parameters = { TargetColumn: 'colA' };
  const whereClause = 'colB is NOT NULL';

  test('have quoted parameters and nothing else by default', () => {
    const rule = new DQRule('IsComplete', { parameters });
    assert.equal(rule.ruleType, 'IsComplete');
    assert.deepEqual(rule.parameters, parameters);
    assert.deepEqual(rule.parameterValues, { TargetColumn: new DQRuleParameterValue('colA') });
    assert.equal(rule.condition, undefined);
    assert.equal(rule.thresholdCondition, undefined);
    assert.equal(rule.whereClause, undefined);
    assert.equal(rule.operator, 'and');
    assert.deepEqual([rule.nestedRules, rule.tags, rule.labels], [[], {}, {}]);
    assert.equal(String(rule), 'IsComplete "colA"');
  });

  test('can have conditions', () => {
    const rule = new DQRule('IsComplete', { parameters, whereClause });
    assert.equal(rule.whereClause, whereClause);
    assert.equal(String(rule), 'IsComplete "colA" where "colB is NOT NULL"');
    const withAll = new DQRule('ColumnValues', {
      parameters,
      condition: numbers('in', 10, 20),
      thresholdCondition: numbers('>', 0.5),
      whereClause,
    });
    const text = 'ColumnValues "colA" in [10,20] where "colB is NOT NULL" with threshold > 0.5';
    assert.equal(String(withAll), text);
    assert.equal(String(parseRule(text)), text);
    assert.equal(parseRule(text).whereClause, whereClause);
  });

  test('withCondition changes a copy', () => {
    const [simple, dynamic] = parseRules('RowCount > 20', 'RowCount > 10 + 10');
    assert.equal(String(simple.condition), '> 20');
    assert.equal(String(dynamic.withCondition(simple.condition)), 'RowCount > 20');
    assert.equal(String(dynamic), 'RowCount > 10 + 10');
  });

  test('withNestedRules changes a copy', () => {
    const [composite, isPrimaryKey] = parseRules(
      '(IsComplete "name") AND (IsUnique "name")',
      'IsPrimaryKey "name"',
    );
    const modified = composite.withNestedRules([...composite.nestedRules, isPrimaryKey]);
    assert.equal(String(composite), '(IsComplete "name") AND (IsUnique "name")');
    assert.equal(
      String(modified),
      '(IsComplete "name") AND (IsUnique "name") AND (IsPrimaryKey "name")',
    );
    assert.equal(modified.nestedRules.length, 3);
  });
});

test('DuplicateRowCount takes any number of columns', () => {
  const texts = [
    'DuplicateRowCount = 0',
    'DuplicateRowCount < 10',
    'DuplicateRowCount between 0 and 10',
    'DuplicateRowCount = 0 where "col-A > 100"',
    'DuplicateRowCount "id" = 0',
    'DuplicateRowCount "id" "name" > 0',
    `DuplicateRowCount "id" "name" = 0 where "status = 'active'"`,
  ];
  const rules = parseRules(...texts.map((text, i) => (i < 6 ? `(${text})` : text)));
  assert.deepEqual(rules.map(String), texts);
});

describe('composite rules', () => {
  test('can be read again', () => {
    const ruleset = parse('Rules = [ (IsComplete "colA") and (IsUnique "colA")]');
    const [{ ruleType, operator, nestedRules }] = ruleset.rules;
    assert.deepEqual([ruleType, operator], ['Composite', 'and']);
    assert.deepEqual(nestedRules.map(String), ['IsComplete "colA"', 'IsUnique "colA"']);
    const again = parse(String(ruleset));
    assert.deepEqual(again, ruleset);
    assert.equal(String(again), String(ruleset));
  });

  test('AND binds tighter than OR, and parentheses go first', () => {
    const [a, b, c] = ['RowCount > 1', 'RowCount > 2', 'RowCount > 3'];
    for (const [text, printed] of [
      [`${a} and ${b} or ${c}`, `((${a}) AND (${b})) OR (${c})`],
      [`${a} or ${b} and ${c}`, `(${a}) OR ((${b}) AND (${c}))`],
      [`(${a} or ${b}) and ${c}`, `((${a}) OR (${b})) AND (${c})`],
      [`((${a}) and (${b})) and ${c}`, `(${a}) AND (${b}) AND (${c})`],
      [`(((${a}) or (${b})))`, `(${a}) OR (${b})`],
      [`((${a}))`, a],
    ]) {
      assert.equal(String(parseRule(text)), printed, text);
      assert.equal(String(parseRule(printed)), printed);
    }
  });

  test('list the rules inside of them', () => {
    const rule = parseRule('(RowCount > 1) OR ((IsComplete "a") AND (IsUnique "a"))');
    assert.deepEqual(rule.nestedRules.map(({ ruleType }) => ruleType), ['RowCount', 'Composite']);
    assert.deepEqual(
      rule.getNestedRulesAsFlattenedList().map(String),
      ['RowCount > 1', 'IsComplete "a"', 'IsUnique "a"'],
    );
  });
});
