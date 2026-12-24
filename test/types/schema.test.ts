import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { INTEGER, STRING } from '../../src/types/data-type.ts';
import { Schema, type SchemaInput } from '../../src/types/schema.ts';

describe('Schema.from', () => {
  const shown = 'id INT, name STRING';
  for (const [kind, input] of [
    ['a text', 'id int, name string'],
    ['an object', { id: 'int', name: STRING }],
    [
      'a list',
      [
        { name: 'id', type: 'int' },
        { name: 'name', type: STRING, nullable: true },
      ],
    ],
    ['a schema', new Schema([{ name: 'id', type: INTEGER, nullable: true }])],
  ] as readonly (readonly [string, SchemaInput])[]) {
    it(`takes ${kind}`, () => {
      assert.equal(String(Schema.from(input)), kind === 'a schema' ? 'id INT' : shown);
    });
  }

  it('reads quoted names, nested types and NOT NULL', () => {
    const text =
      '`a``b.c` INT NOT NULL, d STRUCT<`x y`: ARRAY<INT>, z: MAP<STRING, DECIMAL(5,2)>>, ' +
      '`é` VARCHAR(10)';
    assert.equal(String(Schema.from(text)), text.replace('VARCHAR(10)', 'STRING'));
    assert.deepEqual(Schema.from(text).names, ['a`b.c', 'd', 'é']);
  });

  it('reads intervals with their units', () => {
    const text = 'a INTERVAL DAY TO SECOND, b ARRAY<INTERVAL HOUR TO MINUTE>, c INTERVAL';
    assert.equal(String(Schema.from(text)), text);
    for (const type of ['interval second to day', 'interval month to day', 'interval week']) {
      assert.throws(() => Schema.from(`a ${type}`), { code: 'INVALID_SQL' });
    }
  });

  it('explains what is wrong', () => {
    for (const [input, message] of [
      ['id', "Expected a name at position 2 of type 'id'"],
      ['id number', "Unknown data type 'number'"],
      ['id decimal(x)', "Expected a whole number at position 11 of type 'id decimal(x)'"],
      ['id decimal(40)', 'decimal(40,0) needs a precision from 1 to 38 and a scale from 0 to it'],
      ['id array<int', "Expected '>' at position 12 of type 'id array<int'"],
      ['id int) x', "Unexpected ') x' at the end of type 'id int) x'"],
    ] as const) {
      assert.throws(() => Schema.from(input), { code: 'INVALID_SQL', message });
    }
    const id = { name: 'id', type: 'int' };
    for (const input of ['id int, id string', [id, id]]) {
      assert.throws(() => Schema.from(input), {
        code: 'INVALID_ARGUMENT',
        message: 'The schema has two columns named id',
      });
    }
  });
});

describe('a name', () => {
  const schema = Schema.from('id int, ID int, Name string');

  it('is found regardless of case', () => {
    assert.equal(schema.indexOf('name'), 2);
    assert.equal(schema.indexOf('other'), -1);
    assert.throws(() => schema.indexOf('id'), {
      code: 'NO_SUCH_COLUMN',
      message: "Column name 'id' is ambiguous: id, ID",
    });
  });

  it('can prefer its own spelling', () => {
    assert.deepEqual([schema.find('ID'), schema.find('NAME')], [1, 2]);
    assert.throws(() => schema.find('Id'), { code: 'NO_SUCH_COLUMN' });
  });
});
