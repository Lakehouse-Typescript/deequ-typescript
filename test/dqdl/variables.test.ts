import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { EvaluateDataQuality, ruleOutcomesAsRows } from '../../src/dqdl/evaluate.ts';
import { DQRuleParameterValue } from '../../src/dqdl/model/parameter.ts';
import { conditionOf, DQRule } from '../../src/dqdl/model/rule.ts';
import { DQRuleset } from '../../src/dqdl/model/ruleset.ts';
import {
  QuotedStringOperand,
  StringBasedCondition,
  VariableReferenceOperand,
} from '../../src/dqdl/model/string-condition.ts';
import { column } from '../helpers.ts';
import { parse, rejects } from './parse.ts';

/** The texts that the only rule compares with. */
const textsOf = (dqdl: string): string[] =>
  conditionOf(parse(dqdl).rules[0], 'string').operands.map((operand) =>
    operand.kind === 'text' ? operand.value : String(operand),
  );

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
      "line 2:0 Variable 'var' is already defined",
    );
    const statuses = 'allowed_statuses = ["Active", "Pending", "Closed"]';
    rejects(
      `${statuses}\n${statuses}\nRules = [ ColumnValues "colA" in $allowed_statuses ]`,
      "line 2:0 Variable 'allowed_statuses' is already defined",
    );
    rejects(
      'inner_var = "inner"\nouter_var = "outer $inner_var"\nRules = [ CustomSql $outer_var ]',
      "line 2:0 Nested variables are not supported in variable 'outer_var'",
    );
    for (const name of ['_x', '.x']) {
      const message = `line 1:0 Variable name '${name}' cannot start with '.' or '_'`;
      rejects(`${name} = "a" Rules = [ RowCount > 1 ]`, message);
    }
  });

  test('of rulesets that are built by hand have the same limits', () => {
    for (const [variables, message] of [
      [{ _x: 'a' }, "Variable name '_x' cannot start with '.' or '_'"],
      [{ 'a b': 'a' }, "Variable name 'a b' is not a word that can be a name"],
      [{ Rules: 'a' }, "Variable name 'Rules' is not a word that can be a name"],
      [{ x: [] }, "Variable 'x' is an empty list"],
      [{ x: ['$y'] }, "Nested variables are not supported in variable 'x'"],
    ] as [Record<string, string | string[]>, string][]) {
      assert.throws(() => new DQRuleset([], { variables }), { code: 'INVALID_RULESET', message });
    }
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
      "line 3:10 There is no variable 'invalid_codes2'",
    );
    rejects('Rules = [ CustomSql $sqlString ]', "line 1:10 There is no variable 'sqlString'");
    rejects('Rules = [ CustomSql $toString ]', "line 1:10 There is no variable 'toString'");
  });
});

describe('in conditions', () => {
  test('lists stand for their values', () => {
    for (const [variable, list, rule] of [
      ['locationVariable', '["YYZ14","b","c"]', 'ColumnValues "Location-id" in'],
      ['str_arr', '["a","b","c"]', 'ColumnValues "order-id" in'],
      ['invalid_codes', '["X1","Y2","Z3"]', 'ColumnValues "product_code" not in'],
    ]) {
      const [withVariable] = parse(`${variable} = ${list}\nRules = [ ${rule} $${variable} ]`).rules;
      const [without] = parse(`Rules = [ ${rule} ${list} ]`).rules;
      assert.equal(String(withVariable), `${rule} $${variable}`);
      assert.equal(String(without), `${rule} ${list}`);
      assert.deepEqual(withVariable.condition?.operands, without.condition?.operands);
    }
  });

  test('every rule has its own', () => {
    const { rules } = parse(
      'codes = ["A1", "B2", "C3"]\nstatuses = ["active", "pending"]\nRules = [\n' +
        '    ColumnValues "product_code" in $codes,\n    ColumnValues "status" in $statuses\n]',
    );
    assert.deepEqual(rules.map(String), [
      'ColumnValues "product_code" in $codes',
      'ColumnValues "status" in $statuses',
    ]);
    assert.deepEqual(
      rules.map((rule) => conditionOf(rule, 'string').operands.map(String)),
      [['"A1"', '"B2"', '"C3"'], ['"active"', '"pending"']],
    );
  });

  test('quotes and backslashes in lists are read as in conditions', () => {
    for (const [list, values] of [
      [`["don't", "won't"]`, ["don't", "won't"]],
      [String.raw`["don\'t", "won\'t"]`, ["don't", "won't"]],
      [String.raw`["say \"hi\""]`, ['say "hi"']],
      ['[""]', ['']],
      [String.raw`["\\"]`, ['\\']],
      [String.raw`["\\\\'"]`, [String.raw`\\'`]],
    ] as const) {
      const direct = `Rules = [ ColumnValues "order-id" in ${list} ]`;
      const variable = `str_arr = ${list}\nRules = [ ColumnValues "order-id" in $str_arr ]`;
      assert.deepEqual(textsOf(direct), values);
      assert.deepEqual(textsOf(variable), values);
      assert.deepEqual(parse(String(parse(variable))), parse(variable));
    }
  });

  test('can stand for one value', () => {
    for (const [condition, texts] of [
      ['= $name', ["it's"]],
      ['!= $name', ["it's"]],
      ['in $name', ["it's"]],
      ['in [$name,"a",NULL]', ["it's", 'a', 'NULL']],
    ] as const) {
      const dqdl = `name = "it's" Rules = [ ColumnValues "x" ${condition} ]`;
      assert.deepEqual(textsOf(dqdl), texts);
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
        "line 1:29 Variable 'codes' is a list, but a single text is needed",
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
    const variable = 'codes = ["X1", "Y2", "Z3"]';
    const message = "Variable 'codes' is a list, but a single text is needed";
    rejects(`${variable}\nRules = [ CustomSql $codes ]`, `line 2:10 ${message}`);
    rejects(`${variable}\nAnalyzers = [ CustomSql $codes ]`, `line 2:14 ${message}`);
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
    const time = date.evaluate(new Date('2024-07-15T02:30Z'), rule.tags.timeZone);
    assert.deepEqual(time, new Date('2024-07-15T15:30Z'));
  });

  test('have to be a text that exists', () => {
    const rules = 'Rules = [ FileFreshness > "19:30" with timeZone = $zone ]';
    rejects(rules, "line 1:10 There is no variable 'zone'");
    rejects(
      `zone = ["UTC"] ${rules}`,
      "line 1:25 Variable 'zone' is a list, but a single text is needed",
    );
  });
});

describe('in rulesets that are built by hand', () => {
  const inList = new DQRule('ColumnValues', {
    parameters: { TargetColumn: 'x' },
    condition: new StringBasedCondition('in', [new VariableReferenceOperand('allowed')]),
  });
  const ofColumn = new DQRule('IsComplete', {
    parameters: { TargetColumn: new DQRuleParameterValue('', { variable: 'name' }) },
  });
  const outcomesFor = async (variables: Readonly<Record<string, string | readonly string[]>>) =>
    ruleOutcomesAsRows(
      await EvaluateDataQuality.process(
        column('x STRING', ['a', 'b', 'c']),
        new DQRuleset([inList, ofColumn], { variables }),
      ),
    ).map(({ Rule, Outcome, FailureReason }) => [Rule, Outcome, FailureReason]);

  test('variables get their values when the rules are evaluated', async () => {
    assert.deepEqual(await outcomesFor({ allowed: ['a', 'b', 'c'], name: 'x' }), [
      ['ColumnValues "x" in $allowed', 'Passed', null],
      ['IsComplete $name', 'Passed', null],
    ]);
    assert.deepEqual((await outcomesFor({ allowed: 'a', name: 'x' }))[0], [
      'ColumnValues "x" in $allowed',
      'Failed',
      'Value: 0.3333333333333333 does not meet the constraint requirement!',
    ]);
  });

  test('a rule fails when its variable does not exist or does not fit', async () => {
    const reason = 'Rule (or nested rule) not supported due to: ';
    assert.deepEqual(await outcomesFor({ name: ['x'] }), [
      ['ColumnValues "x" in $allowed', 'Failed', `${reason}There is no variable 'allowed'`],
      [
        'IsComplete $name',
        'Failed',
        `${reason}Variable 'name' is a list, but a single text is needed`,
      ],
    ]);
  });
});
