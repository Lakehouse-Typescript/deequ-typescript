import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { parseRule, rejects, rejectsRule } from './parse.ts';

const typeOf = (rule: string): string => rule.split(' ')[0];

test('syntax errors name the place and what is missing there', () => {
  for (const [text, message] of [
    ['', "line 1:0 Expected 'Rules' or 'Analyzers' but found the end"],
    ['Metadata = {}', "line 1:13 Expected 'Rules' or 'Analyzers' but found the end"],
    ['DataSources = {}', "line 1:16 Expected 'Rules' or 'Analyzers' but found the end"],
    [
      'Metadata = { "Version": "1.0" }',
      "line 1:31 Expected 'Rules' or 'Analyzers' but found the end",
    ],
    [
      'Metadata = { "Version": "1.0" } DataSources = {}',
      "line 1:48 Expected 'Rules' or 'Analyzers' but found the end",
    ],
    [
      'Metadata = { "Version": "1.0" } DataSources = { "Primary": "Foo" }',
      "line 1:66 Expected 'Rules' or 'Analyzers' but found the end",
    ],
    ['Rules = {', "line 1:8 Expected '[' but found '{'"],
    ['Rules = }', "line 1:8 Expected '[' but found '}'"],
    ['Rules = { }', "line 1:8 Expected '[' but found '{'"],
    ['Rules = [', 'line 1:9 Expected the name of a rule type but found the end'],
    ['Rules = ]', "line 1:8 Expected '[' but found ']'"],
    ['Rules = Abcdefg123', "line 1:8 Expected '[' but found 'Abcdefg123'"],
    [
      'Rules11 = [ ColumnValues "load_dt" > (now() - 1) ]',
      "line 1:12 Expected a text in quotes but found 'ColumnValues'",
    ],
    [
      'Rules = [ 11ColumnValues "load_dt" > (now() - 1) ]',
      "line 1:47 Expected 'days', 'hours' or 'minutes' but found ')'",
    ],
    [
      'Rules = [ ColumnValues "load_dt" "load_dt_2" > (now() - 1) ]',
      "line 1:57 Expected 'days', 'hours' or 'minutes' but found ')'",
    ],
    ['Rules = { Completeness "col-A" }', "line 1:8 Expected '[' but found '{'"],
    ['Rules = [ ColumnNamesMatchPattern aws_* ]', "line 1:38 Expected ',' or ']' but found '*'"],
    [
      'Rules = [ ColumnValues "col-A" matches ]',
      "line 1:39 Expected a text in quotes but found ']'",
    ],
    ['Rules = [ ColumnValues "col-A" now() ]', "line 1:31 Expected ',' or ']' but found 'now()'"],
    [
      'Rules = [ ColumnValues "col-A" > now() + 1 hours ]',
      "line 1:39 Expected ',' or ']' but found '+'",
    ],
    [
      'Rules = [ ColumnValues "col-A" = (now() - 3 weeks) ]',
      "line 1:44 Expected 'days', 'hours' or 'minutes' but found 'weeks'",
    ],
    [
      'Rules = [ ColumnValues "col-A" > 0.4 with]',
      "line 1:41 Expected the name of a tag but found ']'",
    ],
    [
      'Rules = [ ColumnValues "col-A" > 0.4 threshold]',
      "line 1:37 Expected ',' or ']' but found 'threshold'",
    ],
    [
      'Rules = [ ColumnValues "col-A" > 0.4 with threshold]',
      "line 1:51 Expected a condition but found ']'",
    ],
    ['Rules = [ DataFreshness "col-A" > 9:30 ]', "line 1:35 Expected ',' or ']' but found ':'"],
    ['Rules = [ DataFreshness "col-A" > 9:30 SM ]', "line 1:35 Expected ',' or ']' but found ':'"],
    ['Rules = [ DataFreshness "col-A" > 25:30 ]', "line 1:36 Expected ',' or ']' but found ':'"],
    ['Rules = [ FileMatch in [] ]', "line 1:24 Expected a value but found ']'"],
    ['Rules = [ FileMatch SHA SHA SHA in [] ]', "line 1:36 Expected a value but found ']'"],
    [
      'Rules = [ FileMatch s3Path with noHashAlgorithm ]',
      "line 1:48 Expected a condition but found ']'",
    ],
    [
      'FileMatch "S3://PATH" "S3://PATH" in ["hashList","hashList"] with hashAlgorithm = "MD5"',
      `line 1:10 Expected '=' but found "S3://PATH"`,
    ],
    ['Rules = [ FileMatch S3://PATH1 ]', "line 1:22 Expected ',' or ']' but found ':'"],
    [
      'Rules = [ FileUniqueness S3://PATH1 S3://PATH1 ]',
      "line 1:27 Expected ',' or ']' but found ':'",
    ],
    ['Rules = [ FileFreshness between "2024-07-15" ]', "line 1:45 Expected 'and' but found ']'"],
    [
      'Rules = [ FileFreshness "S3://PATH" between and "2024-07-15" ]',
      "line 1:44 Expected a value but found 'and'",
    ],
    ['Rules = [ FileFreshness > (now() 3 days) ]', "line 1:33 Expected '+' or '-' but found '3'"],
    ['Rules = [ FileSize > 1 SAM]', "line 1:23 Expected ',' or ']' but found 'SAM'"],
    ['Rules = [ FileSize 1 GB]', "line 1:19 Expected ',' or ']' but found '1'"],
    ['Rules = [ FileSize <= 1 ZB ]', "line 1:24 Expected ',' or ']' but found 'ZB'"],
    ['Rules = [ FileFreshness > 13:50 AM ]', "line 1:28 Expected ',' or ']' but found ':'"],
    ['Rules = [ FileFreshness > 13:50 PM ]', "line 1:28 Expected ',' or ']' but found ':'"],
    ['Rules = [ FileFreshness > 25:00 ]', "line 1:28 Expected ',' or ']' but found ':'"],
    ['Rules = [ FileFreshness > 9:30 ]', "line 1:27 Expected ',' or ']' but found ':'"],
    ['Rules = [ FileFreshness > 9:30 SM ]', "line 1:27 Expected ',' or ']' but found ':'"],
    ['Rules = [ FileFreshness > 22:1s ]', "line 1:28 Expected ',' or ']' but found ':'"],
    [
      'FileFreshness > "9:30 AM" with timeZone = "America/New_Chicago"',
      "line 1:14 Expected '=' but found '>'",
    ],
    [
      'FileFreshness "S3://PATH" > "21:45" with "timeZone" = "America/Dubai"',
      `line 1:14 Expected '=' but found "S3://PATH"`,
    ],
    [
      '(RowCount > 0) OR (IsComplete "colA") AND (IsUnique "colA"))',
      "line 1:0 Expected 'Rules' or 'Analyzers' but found '('",
    ],
    ['((RowCount > 0) AND IsComplete', "line 1:0 Expected 'Rules' or 'Analyzers' but found '('"],
    ['variable > 1', "line 1:9 Expected '=' but found '>'"],
    [
      'max_size = 1 ZB\nRules = [ FileSize <= $max_size ]',
      "line 1:11 Expected a text in quotes but found '1'",
    ],
    [
      'min_count = 100\nRules = [ RowCount > $min_count ]',
      "line 1:12 Expected a text in quotes but found '100'",
    ],
    ['min count = 100\nRules = [ RowCount > 100 ]', "line 1:4 Expected '=' but found 'count'"],
    ['min count = \nRules = [ RowCount > 100 ]', "line 1:4 Expected '=' but found 'count'"],
    [
      'Rules = ["Active", "Pending", "Closed"]\nRules = [ RowCount > 100 ]',
      'line 1:9 Expected the name of a rule type but found "Active"',
    ],
    [
      'allowed_counts = [5, 10, 15, 20]\n' +
        'Rules = [ ColumnValues "product_code" not in $allowed_counts ]',
      "line 1:18 Expected a text in quotes but found '5'",
    ],
    [
      '.allowed_counts = [5, 10, 15, 20]\n' +
        'Rules = [ ColumnValues "product_code" not in $.allowed_counts ]',
      "line 1:19 Expected a text in quotes but found '5'",
    ],
    [
      'allowed_counts = [5, 10, 15, 20]\n' +
        'Rules = [ ColumnValues "product_code" not in random$allowed_counts ]',
      "line 1:18 Expected a text in quotes but found '5'",
    ],
    [
      "phone_pattern = '^\\\\d{3}-\\\\d{3}-\\\\d{4}$'\n" +
        'Rules = [ ColumnValues "colA" matches $phone_pattern ]',
      "line 1:16 Unexpected character '''",
    ],
    [
      'allowed_statuses = ["Active", "Pending", "Closed"]\n' +
        'Rules = [ ColumnValues "colA" in allowed_statuses ]',
      "line 2:33 Expected '[' but found 'allowed_statuses'",
    ],
    ['max$value = 1000\nRules = [ RowCount > 1000 ]', "line 1:3 Expected '=' but found '$'"],
    [
      'base = 10\nfactor = 5\nRules = [ RowCount > $base * $factor ]',
      "line 1:7 Expected a text in quotes but found '10'",
    ],
    [
      'invalidSqlString = ["X1", "Y2", "Z3"]\n" +\nRules = [ CustomSql $sqlString ]',
      'line 2:0 A quoted text is not closed',
    ],
    [
      'Rules = [ IsPrimaryKey "col-A"] Analyzers = [ Completeness "colA", ]',
      "line 1:67 Expected the name of an analyzer type but found ']'",
    ],
    [
      'Rules = [ IsPrimaryKey "col-A"] Analyzers = [ Completeness "colA" > 1.0 ]',
      "line 1:66 Expected ',' or ']' but found '>'",
    ],
    [
      'Rules = [ IsPrimaryKey "col-A"] Analyzers = [ Completeness "colA", Uniqueness ' +
        '"colB" = 1.0 ]',
      "line 1:85 Expected ',' or ']' but found '='",
    ],
    ['invalid', "line 1:7 Expected '=' but found the end"],
  ]) {
    rejects(text, message);
  }
});

const ORDER =
  'The parts of a ruleset stand in this order: ' +
  'Metadata, DataSources, variables, DefaultLabels, Rules, Analyzers';

test('nothing can follow the document', () => {
  for (const [text, message] of [
    ['Rules = [ RowCount > 1 ] ]', "line 1:25 Expected the end of the ruleset but found ']'"],
    [
      'Rules = [ RowCount > 1 ]\nRules = [ RowCount > 2 ]',
      `line 2:0 Expected the end of the ruleset but found 'Rules'. ${ORDER}`,
    ],
  ]) {
    rejects(text, message);
  }
});

test('the parts of a document have an order', () => {
  const rules = 'Rules = [ RowCount > 1 ]';
  for (const [text, message] of [
    [
      `DefaultLabels = ["a"="b"]\nlimit = "5"\n${rules}`,
      "line 2:0 Expected 'Rules' or 'Analyzers' but found 'limit'",
    ],
    [
      `limit = "5" Metadata = { "Version": "1.0" } ${rules}`,
      "line 1:12 Expected 'Rules' or 'Analyzers' but found 'Metadata'",
    ],
    [
      `Analyzers = [ RowCount ] ${rules}`,
      "line 1:25 Expected the end of the ruleset but found 'Rules'",
    ],
  ]) {
    rejects(text, `${message}. ${ORDER}`);
  }
});

test('what is nested too deeply is refused', () => {
  const tooDeep = 'Parentheses and expressions can only be nested 500 levels deep';
  const nested = (levels: number) => `${'('.repeat(levels)}RowCount > 0${')'.repeat(levels)}`;
  const expression = (levels: number) => `RowCount > ${'('.repeat(levels)}1${')'.repeat(levels)}`;
  assert.equal(String(parseRule(nested(500))), 'RowCount > 0');
  assert.equal(String(parseRule(expression(500))), 'RowCount > 1');
  rejectsRule(nested(5000), `line 1:511 ${tooDeep}`);
  rejectsRule(expression(5000), `line 1:522 ${tooDeep}`);
  rejectsRule(`RowCount > ${'f('.repeat(5000)}`, `line 1:1023 ${tooDeep}`);
  rejectsRule(`RowCount > 1${' + 1'.repeat(5000)}`, `line 1:2023 ${tooDeep}`);
});

describe('rules', () => {
  test('need a type that exists', () => {
    for (const [rule, name, advice] of [
      ['Foo "col-A"', 'Foo', ''],
      ['IsCompleet "a"', 'IsCompleet', ". Did you mean 'IsComplete'?"],
      ['columnvalues "a" > 1', 'columnvalues', ". Did you mean 'ColumnValues'?"],
      ['RowCont > 1', 'RowCont', ". Did you mean 'RowCount'?"],
      ['Average "a" > 1', 'Average', ''],
    ]) {
      rejectsRule(rule, `line 1:10 There is no rule type '${name}'${advice}`);
    }
    rejects(
      'Rules = [\n  RowCount > 1,\n  (IsUnique "a") and (IsUniqe "b")\n]',
      "line 3:22 There is no rule type 'IsUniqe'. Did you mean 'IsUnique'?",
    );
  });

  test('need the number of parameters that their type has', () => {
    for (const [rule, takes] of [
      ['RowCount "a" > 1', 'no parameters, but has 1'],
      ['ColumnDataType "col-A" "col-B"', '1 parameter (TargetColumn), but has 2'],
      [
        'ReferentialIntegrity "col-A" "reference" "col-A1"',
        '2 parameters (PrimaryDatasetColumns, ReferenceDatasetColumns), but has 3',
      ],
      [
        'DatasetMatch "reference" = 0.99',
        '2 or 3 parameters (ReferenceDatasetAlias, KeyColumnMappings, MatchColumnMappings), ' +
          'but has 1',
      ],
      [
        'SchemaMatch with threshold between 0.2 and 0.4',
        '1 parameter (ReferenceDatasetAlias), but has 0',
      ],
      ['RowCountMatch > 0.1', '1 parameter (ReferenceDatasetAlias), but has 0'],
      [
        'AggregateMatch "sum(col-A)" > 0.1',
        '2 parameters (AggregateExpression1, AggregateExpression2), but has 1',
      ],
      ['IsUnique', 'at least 1 parameter (TargetColumn), but has 0'],
      ['DetectAnomalies', 'at least 1 parameter (MetricParameter), but has 0'],
      ['FileMatch SHA SHA SHA', '0 or 1 or 2 parameters (DataPath, CompareDataPath), but has 3'],
      ['FileFreshness "S3://PATH" "S3://PATH"', '0 or 1 parameter (DataPath), but has 2'],
    ]) {
      rejectsRule(rule, `line 1:10 ${typeOf(rule)} takes ${takes}`);
    }
  });

  test('need parentheses before they are combined after a parameter', () => {
    for (const [rule, first, second] of [
      ['IsUnique "a" and IsUnique "b"', 'IsUnique', 'IsUnique'],
      ['IsComplete "a" and RowCount > 1', 'IsComplete', 'RowCount'],
      ['RowCount and IsComplete "a"', 'RowCount', 'IsComplete'],
    ]) {
      rejectsRule(
        rule,
        "line 1:10 Rules that are combined with 'and' have to stand in parentheses: " +
          `(${first} ...) and (${second} ...)`,
      );
    }
    const combined = '(IsPrimaryKey "a") AND (RowCount > 1)';
    assert.equal(String(parseRule('IsPrimaryKey "a" AND (RowCount > 1)')), combined);
    // Two columns are what the type takes, whatever their names are.
    const correlation = 'ColumnCorrelation of Sum and Mean > 0.5';
    assert.equal(String(parseRule(correlation)), correlation);
    assert.equal(String(parseRule('IsUnique a and "Sum"')), 'IsUnique a and "Sum"');
  });

  test('need a condition on what their type returns', () => {
    for (const [advice, ...rules] of [
      [
        'needs a condition on a number, such as > 0.9',
        'Completeness "col-A"',
        'Completeness "col-A" = "x"',
        'DatasetMatch "reference" "ID"',
        'DatasetMatch "reference" "ID" "colA"',
        'AggregateMatch "sum(col-A)" "sum(reference.colA)"',
        'FileUniqueness "PATH"',
        'FileUniqueness',
        'RowCount > $min_count',
      ],
      [
        'needs a condition on a text, such as in ["a","b"]',
        'ColumnDataType "col-A"',
        'ColumnDataType "col-A" with threshold > 0.7',
        'FileMatch',
        'FileMatch s3Path',
      ],
      [
        'needs a condition on a text, a number or a date, such as in ["a","b"]',
        'ColumnValues "col-A"',
        'ColumnValues "col-A" in [1,"2"]',
      ],
      [
        'takes no condition',
        'IsComplete "col-A" > 0.05',
        'IsUnique "col-A" <= 1.5',
        'IsPrimaryKey "col-A" between 1 and 2',
      ],
      ['can only have a condition on a number, such as > 0.9', 'CustomSql "select 1" = "x"'],
      [
        'needs a condition on a length of time, such as <= 24 hours',
        'DataFreshness "col-A" <= 3',
        'DataFreshness "col-A" > 30',
        'DataFreshness "col-A" between 2 and 4 days',
      ],
      [
        'needs a condition on the size of files, such as < 10 MB',
        'FileSize',
        'FileSize > "a"',
        'FileSize > NULL',
      ],
      [
        'needs a condition on a date, such as > (now() - 3 days)',
        'FileFreshness',
        'FileFreshness > 5',
      ],
    ]) {
      for (const rule of rules) {
        rejectsRule(rule, `line 1:10 ${typeOf(rule)} ${advice}`);
      }
    }
  });

  test('do not all have a where clause', () => {
    for (const rule of [
      'ColumnNamesMatchPattern "aws_*" where "aws_id > 100"',
      'ReferentialIntegrity "col-A" "reference.col-A" = 0.99 where "col-A > 100"',
      'DatasetMatch "reference" "ID" "colA" > 0.9 where "ID > 100"',
      'RowCountMatch "reference-1" > 0.1 where "id > 100"',
      'AggregateMatch "sum(col-A)" "sum(reference.colA)" > 0.8 where "col-A > 100"',
      'DetectAnomalies "col-A"  where "col-A > 100"',
    ]) {
      rejectsRule(rule, `line 1:10 Where clause is not supported for rule type: ${typeOf(rule)}`);
    }
    rejectsRule(
      'IsComplete "colA" where ""',
      'line 1:10 Empty where condition provided for rule type: IsComplete',
    );
  });

  test('do not all have a threshold', () => {
    for (const rule of [
      'Completeness "col-A" > 0.4 with threshold > 0.4',
      'DatasetMatch "reference" "ID" "colA" > 0.9 with threshold > 0.9',
      'SchemaMatch "ref-1" between 0.2 and 0.4 with threshold > 0.5',
      'RowCountMatch "reference-1" > 0.1 with threshold > 0.1',
    ]) {
      rejectsRule(
        rule,
        `line 1:10 Threshold condition not supported for rule type: ${typeOf(rule)}`,
      );
    }
    for (const rule of [
      'ColumnDataType "col_1" in ["Date","String"] with threshold > 0.9 with threshold > 0.7',
      'FileFreshness "S3://PATH" > "9:30 PM" with threshold > 1 with threshold = 2',
    ]) {
      rejectsRule(rule, 'line 1:10 Only one threshold condition at a time is supported.');
    }
  });

  test('have tags with a single value', () => {
    for (const [tag, kind] of [
      ['in ["SAM"]', 'String'],
      ['!= "SAM"', 'String'],
      ['> 1', 'Number'],
    ]) {
      rejectsRule(
        `FileSize > 1 KB with exampleTag ${tag}`,
        `line 1:10 ${kind} tags only support the equality operator.`,
      );
    }
  });

  test('and analyzers differ in their types', () => {
    rejectsRule(
      'AllStatistics "id" > 0',
      'line 1:10 AllStatistics is for analyzers only, not for rules',
    );
    const rules = 'Rules = [ IsPrimaryKey "col-A"]';
    for (const [analyzers, message] of [
      ['IsComplete "colA"', '1:46 IsComplete measures nothing, so it is no analyzer'],
      ['Completeness "colA", Foo', "1:67 There is no rule type 'Foo'"],
      ['Completeness', '1:46 Completeness takes 1 parameter (TargetColumn), but has 0'],
    ]) {
      rejects(`${rules} Analyzers = [ ${analyzers} ]`, `line ${message}`);
    }
  });
});

test('a document needs rules or analyzers', () => {
  for (const text of ['Rules = [ ]', 'Rules = [ ] Analyzers = [ ]']) {
    rejects(text, 'No rules or analyzers provided.');
  }
});
