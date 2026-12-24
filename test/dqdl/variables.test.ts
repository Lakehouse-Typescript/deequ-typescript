import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { conditionOf } from '../../src/dqdl/model/rule.ts';
import {
  QuotedStringOperand,
  VariableReferenceOperand,
} from '../../src/dqdl/model/string-condition.ts';
import { parse, rejects } from './parse.ts';

const sorted = (dqdl: string): string =>
  conditionOf(parse(dqdl).rules[0], 'string').toSortedString();

describe('variables', () => {
  test('are printed and can be read again', () => {
    const ruleset = parse(
      'names=["John","Jane", "Doe"]\nname = "John" Rules = [ ColumnValues "x" in $names ]',
    );
    assert.deepEqual(ruleset.variables, { names: ['John', 'Jane', 'Doe'], name: 'John' });
    assert.equal(
      String(ruleset),
      'names = ["John", "Jane", "Doe"]\nname = "John"\n\n' +
        'Rules = [\n    ColumnValues "x" in $names\n]',
    );
    assert.deepEqual(parse(String(ruleset)), ruleset);
  });

  test('are defined once, and without others inside', () => {
    rejects(
      'var = "first value"\nvar = "second value"\nRules = [ CustomSql $var ]',
      "Variable 'var' is already defined",
    );
    const statuses = 'allowed_statuses = ["Active", "Pending", "Closed"]';
    rejects(
      `${statuses}\n${statuses}\nRules = [ ColumnValues "colA" in $allowed_statuses ]`,
      "Variable 'allowed_statuses' is already defined",
    );
    rejects(
      'inner_var = "inner"\nouter_var = "outer $inner_var"\nRules = [ CustomSql $outer_var ]',
      "Nested variables are not supported in variable 'outer_var'",
    );
    rejects('_x = "a" Rules = [ RowCount > 1 ]', "Variable name '_x' cannot start with '.' or '_'");
    rejects('.x = "a" Rules = [ RowCount > 1 ]', "Variable name '.x' cannot start with '.' or '_'");
  });

  test('need not be used, but have to exist', () => {
    const codes = 'invalid_codes = ["X1", "Y2", "Z3"]';
    const more = 'invalid_codes1 = ["X1", "Y2", "Z3"]';
    for (const variables of [codes, `${codes}\n${more}`]) {
      const [rule] = parse(
        `${variables}\nRules = [ ColumnValues "product_code" not in ["A1", "B2", "C3"] ]`,
      ).rules;
      assert.equal(String(rule), 'ColumnValues "product_code" not in ["A1","B2","C3"]');
    }
    rejects(
      `${codes}\n${more}\nRules = [ ColumnValues "product_code" not in $invalid_codes2 ]`,
      'Error resolving condition: Variable not found: invalid_codes2',
    );
    rejects(
      'Rules = [ CustomSql $sqlString ]',
      'Error resolving parameters: Variable not found: sqlString',
    );
  });
});

describe('in conditions', () => {
  test('lists stand for their values', () => {
    for (const [variable, list, rule, condition] of [
      [
        'locationVariable',
        '["YYZ14", "b", "c"]',
        'ColumnValues "Location-id" in',
        'in ["YYZ14","b","c"]',
      ],
      ['str_arr', '["a", "b", "c"]', 'ColumnValues "order-id" in', 'in ["a","b","c"]'],
      [
        'invalid_codes',
        '["X1", "Y2", "Z3"]',
        'ColumnValues "product_code" not in',
        'not in ["X1","Y2","Z3"]',
      ],
    ]) {
      const [withVariable] = parse(`${variable} = ${list}\nRules = [ ${rule} $${variable} ]`).rules;
      const [without] = parse(`Rules = [ ${rule} ${list} ]`).rules;
      assert.equal(String(withVariable), `${rule} $${variable}`);
      assert.equal(String(without), `${rule.replace(/(not )?in$/, '')}${condition}`);
      assert.equal(conditionOf(withVariable, 'string').toSortedString(), condition);
      assert.equal(conditionOf(without, 'string').toSortedString(), condition);
      assert.deepEqual(withVariable.condition?.operands, without.condition?.operands);
    }
  });

  test('every rule has its own', () => {
    const { rules } = parse(
      'codes = ["A1", "B2", "C3"]\nstatuses = ["active", "pending", "inactive"]\nRules = [\n' +
        '    ColumnValues "product_code" in $codes,\n    ColumnValues "status" in $statuses\n]',
    );
    assert.deepEqual(rules.map(String), [
      'ColumnValues "product_code" in $codes',
      'ColumnValues "status" in $statuses',
    ]);
    assert.deepEqual(
      rules.map((rule) => conditionOf(rule, 'string').toSortedString()),
      ['in ["A1","B2","C3"]', 'in ["active","inactive","pending"]'],
    );
  });

  test('quotes and backslashes in lists are read as in conditions', () => {
    const special = 'hello!@#$%^&*()';
    for (const [list, operands, text] of [
      [
        `["don't", "won't", "can't"]`,
        [String.raw`don\'t`, String.raw`won\'t`, String.raw`can\'t`],
        String.raw`in ["can\'t","don\'t","won\'t"]`,
      ],
      [
        String.raw`["don\'t", "won\'t", "can\'t"]`,
        [String.raw`don\'t`, String.raw`won\'t`, String.raw`can\'t`],
        String.raw`in ["can\'t","don\'t","won\'t"]`,
      ],
      [
        String.raw`["something\'s vs another's"]`,
        [String.raw`something\'s vs another\'s`],
        String.raw`in ["something\'s vs another\'s"]`,
      ],
      ['[""]', [''], 'in [""]'],
      [String.raw`["\\"]`, ['\\'], 'in ["\\"]'],
      [String.raw`["\\\\'"]`, [String.raw`\\'`], String.raw`in ["\\'"]`],
      [`["${special}"]`, [special], `in ["${special}"]`],
      [
        `["${special}'s world"]`,
        [String.raw`${special}\'s world`],
        String.raw`in ["${special}\'s world"]`,
      ],
    ] as const) {
      const direct = `Rules = [ ColumnValues "order-id" in ${list} ]`;
      const variable = `str_arr = ${list}\nRules = [ ColumnValues "order-id" in $str_arr ]`;
      for (const dqdl of [direct, variable]) {
        const condition = conditionOf(parse(dqdl).rules[0], 'string');
        assert.deepEqual(
          condition.operands.map((part) => part instanceof QuotedStringOperand && part.operand),
          operands,
        );
        assert.equal(condition.toSortedString(), text);
      }
    }
  });

  test('can stand for one value', () => {
    const variable = `name = "it's"`;
    for (const [condition, text] of [
      ['= $name', String.raw`= "it\'s"`],
      ['!= $name', String.raw`!= "it\'s"`],
      ['in $name', String.raw`in ["it\'s"]`],
      ['in [$name,"a",NULL]', String.raw`in ["a","it\'s",NULL]`],
    ]) {
      const dqdl = `${variable} Rules = [ ColumnValues "x" ${condition} ]`;
      assert.equal(sorted(dqdl), text);
      assert.equal(String(parse(dqdl).rules[0]), `ColumnValues "x" ${condition}`);
    }
  });

  test('the rule still knows the variable', () => {
    const [rule] = parse('codes = ["a"] Rules = [ ColumnValues "x" in $codes ]').rules;
    const { operands, unresolvedOperands } = conditionOf(rule, 'string');
    assert.deepEqual(operands, [new QuotedStringOperand('a')]);
    assert.deepEqual(unresolvedOperands, [new VariableReferenceOperand('codes')]);
  });

  test('patterns have none', () => {
    rejects(
      'name = "a" Rules = [ ColumnValues "x" matches $name ]',
      "line 1:46 Expected a text in quotes but found '$'",
    );
  });

  test('lists do not fit where one value is needed', () => {
    for (const operator of ['=', '!=']) {
      rejects(
        `codes = ["a", "b"] Rules = [ ColumnValues "x" ${operator} $codes ]`,
        "Error resolving condition: Invalid variable type for 'codes': " +
          'expected STRING, but got STRING_ARRAY',
      );
    }
  });
});

describe('in parameters', () => {
  test('texts stand for their value', () => {
    const sql = 'select id from primary where age < 100';
    const adults = 'select Name from primary where Age > 18';
    for (const [variable, rule, name, printed = rule] of [
      [`sqlString = "${sql}"`, 'CustomSql $sqlString', 'CustomSqlStatement'],
      [`sqlString = "${sql}"`, 'CustomSql $sqlString between 10 and 20', 'CustomSqlStatement'],
      [
        `sqlString = "${adults}"`,
        'CustomSql $sqlString with threshold  > 3',
        'CustomSqlStatement',
        'CustomSql $sqlString with threshold > 3',
      ],
      ['empty_var = ""', 'CustomSql $empty_var', 'CustomSqlStatement'],
      ['column_name = "age"', 'Mean $column_name > 3', 'TargetColumn'],
      ['column_name = "age"', 'Mean of $column_name > 3', 'TargetColumn'],
    ]) {
      const { rules } = parse(`${variable}\nRules = [ ${rule} ]`);
      assert.equal(rules.length, 1);
      assert.deepEqual(rules[0].parameters, { [name]: variable.match(/"(.*)"/)![1] });
      assert.equal(String(rules[0]), printed);
    }
  });

  test('can be used again', () => {
    const { rules, analyzers } = parse(
      'name = "age" Rules = [ Mean $name > 3, Sum $name > 5 ] Analyzers = [ Entropy $name ]',
    );
    for (const { parameters } of [...rules, ...analyzers]) {
      assert.deepEqual(parameters, { TargetColumn: 'age' });
    }
    assert.deepEqual([...rules, ...analyzers].map(String), [
      'Mean $name > 3',
      'Sum $name > 5',
      'Entropy $name',
    ]);
    const twice = parse(
      'sqlString = "select 1"\nRules = [ \n    CustomSql $sqlString,     CustomSql $sqlString]',
    );
    assert.deepEqual(
      twice.rules.map((rule) => [String(rule), rule.parameters.CustomSqlStatement]),
      [['CustomSql $sqlString', 'select 1'], ['CustomSql $sqlString', 'select 1']],
    );
  });

  test('lists do not fit', () => {
    const message =
      "Error resolving parameters: Invalid variable type for 'invalidSqlString': " +
      'expected STRING, but got STRING_ARRAY';
    const variable = 'invalidSqlString = ["X1", "Y2", "Z3"]';
    rejects(`${variable}\nRules = [ CustomSql $invalidSqlString ]`, message);
    rejects(`${variable}\nAnalyzers = [ CustomSql $invalidSqlString ]`, message);
  });

  test('stay as they are inside of quotes', () => {
    for (const [variable, rule, parameters] of [
      [
        'id = "ZZZ"',
        'CustomSql "select $id from primary where age < 100"',
        { CustomSqlStatement: 'select $id from primary where age < 100' },
      ],
      [
        'column_name = "product_rating"',
        'Mean "xy$column_name" < 20',
        { TargetColumn: 'xy$column_name' },
      ],
    ] as const) {
      const [parsed] = parse(`${variable}\nRules = [ ${rule} ]`).rules;
      assert.deepEqual(parsed.parameters, parameters);
      assert.equal(String(parsed), rule);
    }
  });
});

describe('in tags', () => {
  test('texts stand for their value', () => {
    const [rule] = parse(
      'zone = "Asia/Dubai" Rules = [ FileFreshness > "19:30" with timeZone = $zone ]',
    ).rules;
    assert.deepEqual(rule.tags, { timeZone: 'Asia/Dubai' });
    assert.equal(String(rule), 'FileFreshness > "19:30" with timeZone = $zone');
    const [date] = conditionOf(rule, 'date').operands;
    assert.equal(date.evaluate()?.toISOString().slice(11, 16), '15:30');
  });

  test('have to be a text that exists', () => {
    const rules = 'Rules = [ FileFreshness > "19:30" with timeZone = $zone ]';
    rejects(rules, 'Error resolving tags: Variable not found: zone');
    rejects(
      `zone = ["UTC"] ${rules}`,
      "Error resolving tags: Invalid variable type for 'zone': " +
        'expected STRING, but got STRING_ARRAY',
    );
  });
});
