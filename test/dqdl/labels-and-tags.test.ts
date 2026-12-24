import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { conditionOf, DQRule, Tag } from '../../src/dqdl/model/rule.ts';
import { parse, parseRule, parseRules, rejects, rejectsRule } from './parse.ts';

const manyLabels = (count: number): string =>
  Array.from({ length: count }, (_, i) => `"k${i}"="v"`).join(', ');

describe('labels', () => {
  test('are printed as they were read', () => {
    for (const [labels, expected] of [
      ['"key"="value"', { key: 'value' }],
      ['"key"="value", "Key"="value2"', { key: 'value', Key: 'value2' }],
      ['"key"="value", "k"="value"', { key: 'value', k: 'value' }],
      ['"z"="1", "a"="2", "m"="2022-01-01"', { z: '1', a: '2', m: '2022-01-01' }],
    ] as const) {
      const rule = parseRule(`IsPrimaryKey "colZ" labels=[${labels}]`);
      assert.deepEqual(rule.labels, expected);
      assert.equal(String(rule), `IsPrimaryKey "colZ" labels=[${labels}]`);
    }
  });

  test('stand before the threshold and the tags, as DQDL wants it', () => {
    const labels = 'labels=["k"="v"]';
    const text = `ColumnValues "a" > 1 where "b > 1" ${labels} with threshold > 0.5 with x = "1"`;
    const rule = parseRule(
      `ColumnValues "a" > 1 with threshold > 0.5 where "b > 1" with x = "1" ${labels}`,
    );
    assert.equal(String(rule), text);
    assert.deepEqual(parseRule(text), rule);
  });

  test('can have quotes', () => {
    const text = String.raw`IsComplete "a" labels=["say \"k\""="\"v\""]`;
    const rule = parseRule(text);
    assert.deepEqual(rule.labels, { 'say "k"': '"v"' });
    assert.equal(String(rule), text);
  });

  test('of rules that are built by hand have the same limits', () => {
    const parameters = { TargetColumn: 'a' };
    const ten = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`k${i}`, 'v']));
    for (const [labels, message] of [
      [{ key: '' }, 'Label key or value cannot be empty'],
      [
        { key: 'v'.repeat(257) },
        'Label value has length 257 exceeding the maximum length of 256 characters',
      ],
      [ten, 'Number of labels exceed maximum allowed (MAX: 10)'],
    ] as const) {
      assert.throws(
        () => new DQRule('IsComplete', { parameters, labels, defaultLabels: { env: 'prod' } }),
        { code: 'INVALID_RULESET', message },
      );
    }
  });

  test('belong to their rule', () => {
    const [first, second] = [
      'IsComplete "name" labels=["key"="value"]',
      'IsUnique "name" labels=["key2"="value2"]',
    ];
    const ruleset = parse(`Rules = [${first},${second} ]`);
    assert.deepEqual(ruleset.rules.map(String), [first, second]);
    assert.equal(String(ruleset), `Rules = [\n    ${first},\n    ${second}\n]`);
  });

  test('have limits', () => {
    const longKey = 'k'.repeat(129);
    const longValue = 'v'.repeat(257);
    for (const [labels, message] of [
      ['"key"="value", "key"="value2"', 'Duplicate label key. Key must be unique.'],
      [
        `"${longKey}"="value"`,
        'Label key has length 129 exceeding the maximum length of 128 characters',
      ],
      [
        `"key"="${longValue}"`,
        'Label value has length 257 exceeding the maximum length of 256 characters',
      ],
      [manyLabels(11), 'Number of labels exceed maximum allowed (MAX: 10)'],
      ['', 'Labels must have at least one label'],
      ['"key"=""', 'Label key or value cannot be empty'],
      ['""="value"', 'Label key or value cannot be empty'],
    ]) {
      rejectsRule(`IsPrimaryKey "colZ" labels=[${labels}]`, `line 1:30 ${message}`);
    }
    rejectsRule(
      'IsPrimaryKey "colZ" labels=[key=value]',
      "line 1:38 Expected a text in quotes but found 'key'",
    );
    const allowed = `IsPrimaryKey "colZ" labels=[${manyLabels(9)}, "${longKey.slice(1)}"="v"]`;
    assert.equal(String(parseRule(allowed)), allowed);
  });
});

describe('labels of composite rules', () => {
  test('follow the parentheses', () => {
    const rules = parseRules(
      '(ColumnValues "trade_currency" != NULL AND ColumnLength "trade_currency" > 0) ' +
        'labels = ["rule_id" = "123"]',
      '(ColumnValues "depository_receipt" != "Yes" OR IsComplete "adr_per_share") ' +
        'labels = ["rule_id" = "456"]',
      '(ColumnValues "country_iso" != NULL AND ColumnLength "country_iso" > 0) ' +
        'labels = ["rule_id" = "789"]',
    );
    assert.deepEqual(
      rules.map(({ ruleType, operator, labels, nestedRules }) => [
        ruleType,
        operator,
        labels.rule_id,
        ...nestedRules.map(String),
      ]),
      [
        [
          'Composite',
          'and',
          '123',
          'ColumnValues "trade_currency" != NULL',
          'ColumnLength "trade_currency" > 0',
        ],
        [
          'Composite',
          'or',
          '456',
          'ColumnValues "depository_receipt" != "Yes"',
          'IsComplete "adr_per_share"',
        ],
        [
          'Composite',
          'and',
          '789',
          'ColumnValues "country_iso" != NULL',
          'ColumnLength "country_iso" > 0',
        ],
      ],
    );
  });

  test('do not mix with those of the nested rules', () => {
    for (const [first, second, outer] of [
      [{ nested1: 'value1' }, { nested2: 'value2' }, { outer: 'value3' }],
      [{ key: 'value1' }, { key: 'value2' }, { key: 'value3' }],
      [{ nested1: 'value1' }, { nested2: 'value2' }, {}],
      [{}, { rule_id: '123' }, {}],
    ] as const) {
      const text = (labels: Readonly<Record<string, string>>) => {
        const [entry] = Object.entries(labels);
        return entry === undefined ? '' : ` labels=["${entry[0]}"="${entry[1]}"]`;
      };
      const nested = [
        `ColumnValues "x" != NULL${text(first)}`,
        `ColumnLength "x" > 0${text(second)}`,
      ];
      const rule = parseRule(`(${nested.join(' AND ')})${text(outer)}`);
      assert.deepEqual(rule.labels, outer);
      assert.deepEqual(rule.nestedRules.map(({ labels }) => labels), [first, second]);
      assert.deepEqual(rule.nestedRules.map(String), nested);
      assert.deepEqual(parseRule(String(rule)), rule);
    }
  });

  test('go to the last rule without parentheses', () => {
    const rule = parseRule(
      'ColumnValues "trade_currency" != NULL AND ColumnLength "trade_currency" > 0 ' +
        'labels = ["rule_id" = "123"]',
    );
    assert.equal(rule.ruleType, 'Composite');
    assert.deepEqual(rule.labels, {});
    assert.deepEqual(rule.nestedRules.map(({ labels }) => labels), [{}, { rule_id: '123' }]);
  });

  test('are printed', () => {
    const text = '((RowCount > 1) AND (ColumnCount > 2)) labels=["c"="d"]';
    assert.equal(String(parseRule('(RowCount > 1 and ColumnCount > 2) labels=["c"="d"]')), text);
    assert.equal(String(parseRule(text)), text);
    assert.equal(
      String(parseRule('(RowCount > 1) labels=["c"="d"]')),
      'RowCount > 1 labels=["c"="d"]',
    );
    const inner = '(((RowCount > 1) AND (ColumnCount > 2)) labels=["c"="d"]) AND (IsUnique "a")';
    assert.equal(String(parseRule(inner)), inner);
  });
});

describe('default labels', () => {
  const labelsOf = (dqdl: string) => parse(dqdl).rules.map(({ labels }) => labels);

  test('apply to all rules, which can have more and other ones', () => {
    for (const [defaults, own, expected] of [
      ['"key"="value"', '', { key: 'value' }],
      ['"key"="value"', 'labels=["k"="v"]', { key: 'value', k: 'v' }],
      ['"key"="value"', 'labels=["key"="v"]', { key: 'v' }],
      ['"key"="value", "Key"="value2"', '', { key: 'value', Key: 'value2' }],
      ['"key"="value", "key2"="value"', '', { key: 'value', key2: 'value' }],
    ] as const) {
      assert.deepEqual(
        labelsOf(`DefaultLabels=[${defaults}]\nRules = [ IsPrimaryKey "id" ${own} ]`),
        [expected],
      );
    }
    assert.deepEqual(
      labelsOf(
        'DefaultLabels=["env"="prod", "team"="dataQuality"]\n' +
          'Rules = [IsComplete "colA", IsComplete "colB" labels=["priority"="high"]]',
      ),
      [
        { env: 'prod', team: 'dataQuality' },
        { env: 'prod', team: 'dataQuality', priority: 'high' },
      ],
    );
  });

  test('apply to composite rules and those inside', () => {
    const [rule] = parse(
      'DefaultLabels=["env"="prod"] Rules = [ (RowCount > 1 or IsUnique "a") labels=["k"="v"] ]',
    ).rules;
    assert.deepEqual(rule.labels, { env: 'prod', k: 'v' });
    assert.deepEqual(rule.nestedRules.map(({ labels }) => labels), [
      { env: 'prod' },
      { env: 'prod' },
    ]);
  });

  test('count as labels of a rule', () => {
    const rules = 'Rules = [ IsPrimaryKey "id" ]';
    const tooMany = 'Number of labels exceed maximum allowed (MAX: 10)';
    rejects(`DefaultLabels=[${manyLabels(11)}]\n${rules}`, `line 1:0 ${tooMany}`);
    rejects(
      `DefaultLabels=[${manyLabels(10)}]\nRules = [ IsPrimaryKey "id" labels=["key"="val"] ]`,
      `line 2:28 ${tooMany}`,
    );
    assert.equal(parse(`DefaultLabels=[${manyLabels(10)}] ${rules}`).rules.length, 1);
    rejects(
      `DefaultLabels=["key"="value", "key"="value2"]\n${rules}`,
      'line 1:0 Duplicate label key. Key must be unique.',
    );
  });

  test('are printed once, before the rules', () => {
    const ruleset = parse(
      'DefaultLabels = [ "env" = "prod" ] Rules = [ RowCount > 1, IsUnique "a" labels=["k"="v"] ]',
    );
    assert.deepEqual(ruleset.defaultLabels, { env: 'prod' });
    assert.equal(
      String(ruleset),
      'DefaultLabels=["env"="prod"]\n\n' +
        'Rules = [\n    RowCount > 1,\n    IsUnique "a" labels=["k"="v"]\n]',
    );
    assert.deepEqual(parse(String(ruleset)), ruleset);
  });
});

describe('tags', () => {
  test('are printed as they were read', () => {
    for (const [tag, expected] of [
      ['recentFiles = 1', { recentFiles: '1' }],
      ['recentFiles = "1"', { recentFiles: '1' }],
      ['matchFileName = "True"', { matchFileName: 'True' }],
      ['timeZone = "America/New_York"', { timeZone: 'America/New_York' }],
      ['a = "x" with b = NULL', { a: 'x', b: 'NULL' }],
    ] as const) {
      const text = `FileFreshness > "9:30 AM" with ${tag}`;
      const rule = parseRule(text);
      assert.deepEqual(rule.tags, expected);
      assert.equal(String(rule), text);
    }
  });

  test('stand next to other parts of a rule', () => {
    const rules = parseRules(
      'FileMatch in ["exampleHash"] with hashAlgorithm = "MD5" with dataFrame = "true" ',
      'FileMatch "s3://bucket2/" in ["exampleHash2"] with hashAlgorithm = "SHA-256" ',
      'FileMatch "s3://bucket3/" in ["exampleHash3"] ',
      'FileMatch in ["exampleHash4"] with dataFrame = "true"',
    );
    assert.deepEqual(
      rules.map((rule) => [
        rule.ruleType,
        rule.parameters.DataPath,
        String(conditionOf(rule, 'string')),
        rule.tags,
      ]),
      [
        [undefined, 'in ["exampleHash"]', { hashAlgorithm: 'MD5', dataFrame: 'true' }],
        ['s3://bucket2/', 'in ["exampleHash2"]', { hashAlgorithm: 'SHA-256' }],
        ['s3://bucket3/', 'in ["exampleHash3"]', {}],
        [undefined, 'in ["exampleHash4"]', { dataFrame: 'true' }],
      ].map((expected) => ['FileMatch', ...expected]),
    );
  });

  test('the last one of a name counts', () => {
    const rule = parseRule('IsComplete "a" with x = 1 with x = 2');
    assert.deepEqual(rule.tags, { x: '2' });
    assert.equal(String(rule), 'IsComplete "a" with x = 2');
  });

  test('a threshold is one only when it compares numbers', () => {
    const [threshold, tag] = parseRules(
      'CustomSql "select a" with THRESHOLD > 0.5',
      'CustomSql "select a" with threshold = "x"',
    );
    assert.equal(String(threshold), 'CustomSql "select a" with threshold > 0.5');
    assert.deepEqual([String(threshold.thresholdCondition), threshold.tags], ['> 0.5', {}]);
    assert.deepEqual([tag.thresholdCondition, tag.tags], [undefined, { threshold: 'x' }]);
  });

  test('can be built by hand', () => {
    const tags = [new Tag('format', 'yyyy-MM-dd'), new Tag('a', 'say "x"'), new Tag('b', '5', '5')];
    assert.deepEqual(tags.map(String), [
      'with format = "yyyy-MM-dd"',
      String.raw`with a = "say \"x\""`,
      'with b = 5',
    ]);
    const rule = new DQRule('IsComplete', { parameters: { TargetColumn: 'a' }, tags });
    assert.deepEqual(rule.tags, { format: 'yyyy-MM-dd', a: 'say "x"', b: '5' });
    assert.deepEqual(parseRule(String(rule)).tags, rule.tags);
    assert.throws(() => new Tag('time zone', 'UTC'), {
      code: 'INVALID_ARGUMENT',
      message: "'time zone' is not a word that can be the name of a tag",
    });
  });
});
