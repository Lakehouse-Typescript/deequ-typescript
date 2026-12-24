import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Dataset } from '../../src/data/dataset.ts';
import { DeequError } from '../../src/errors.ts';
import {
  RowLevelSchema,
  RowLevelSchemaValidator,
} from '../../src/schema/row-level-schema-validator.ts';

const { validate } = RowLevelSchemaValidator;
const MASK = 'yyyy-MM-dd HH:mm:ss';

/** A table with one column of texts. */
function texts<Name extends string>(name: Name, values: (string | null)[]) {
  const rows = values.map((value) => ({ [name]: value }) as Record<Name, string | null>);
  return Dataset.fromRows(rows, { schema: [{ name, type: { name: 'string' }, nullable: true }] });
}

/** Validates a column and returns the values of the valid and of the invalid rows. */
async function split(
  schema: RowLevelSchema<any>,
  values: (string | null)[],
): Promise<[unknown[], unknown[]]> {
  const result = await validate<{ column: string | null }, any>(texts('column', values), schema);
  const [valid, invalid] = [await result.validRows.toRows(), await result.invalidRows.toRows()];
  assert.deepEqual(
    [result.numValidRows, result.numInvalidRows],
    [valid.length, invalid.length],
  );
  return [valid.flatMap(Object.values), invalid.flatMap(Object.values)];
}

test('null constraints', async () => {
  const data = Dataset.fromRows([
    { id: '123', name: 'Product A', event_time: '2012-07-22 22:59:59' },
    { id: 'N/A', name: 'Product B', event_time: null },
    { id: '456', name: null, event_time: '2012-07-22 22:59:59' },
    { id: null, name: 'Product C', event_time: '2012-07-22 22:59:59' },
  ]);
  const schema = new RowLevelSchema()
    .withIntColumn('id', { isNullable: false })
    .withStringColumn('name', { maxLength: 10 })
    .withTimestampColumn('event_time', { mask: MASK, isNullable: false });
  const result = await validate(data, schema);
  assert.equal(result.numValidRows, 2);
  assert.deepEqual((await result.validRows.toRows()).map((row) => row.id), [123, 456]);
  assert.equal(result.numInvalidRows, 2);
  assert.deepEqual((await result.invalidRows.toRows()).map((row) => row.id), ['N/A', null]);
});

test('string constraints', async () => {
  const long = `Sp${'a'.repeat(52)}m`;
  const schema = new RowLevelSchema().withStringColumn('column', {
    isNullable: false,
    minLength: 3,
    maxLength: 11,
  });
  assert.deepEqual(await split(schema, ['Hello', 'H.', 'Hello World', long, null]), [
    ['Hello', 'Hello World'],
    ['H.', long, null],
  ]);
});

test('string columns that have to match a regular expression', async () => {
  const schema = new RowLevelSchema().withStringColumn('column', {
    matches: '^[a-z0-9_\\-\\s]+$',
  });
  const fine = ['hello', 'hello123', 'hello world', null];
  const wrong = ['Hello', 'Spaaam', '&&%%%/&/&/&asdaf'];
  assert.deepEqual(await split(schema, [...fine, ...wrong]), [fine, wrong]);
  // An empty match counts as none, as in Deequ.
  const empty = new RowLevelSchema().withStringColumn('column', { matches: "a*|it's" });
  assert.deepEqual(await split(empty, ['a', 'baa', '', "it's"]), [['a'], ['baa', '', "it's"]]);
});

test('patterns as regular expressions of JavaScript', async () => {
  const matching = (matches: RegExp) => new RowLevelSchema().withStringColumn('column', { matches });
  assert.deepEqual(await split(matching(/^h\w+$/i), ['hello', 'Hi', 'oh', null]), [
    ['hello', 'Hi', null],
    ['oh'],
  ]);
  // A global expression starts at the beginning of every value.
  assert.deepEqual(await split(matching(/a/g), ['a', 'a', 'ba', '']), [['a', 'a', 'ba'], ['']]);
  const both = matching(/^a/).withStringColumn('column', { matches: 'b$' });
  assert.deepEqual(await split(both, ['ab', 'a', 'b']), [['ab'], ['a', 'b']]);
});

test('integer constraints', async () => {
  const schema = new RowLevelSchema().withIntColumn('column', {
    isNullable: false,
    minValue: -10,
    maxValue: 1000,
  });
  assert.deepEqual(
    await split(schema, ['123', 'N/A', '456', '999999', '-9', '-100000', null]),
    [[123, 456, -9], ['N/A', '999999', '-100000', null]],
  );
  const large = ['2147483647', '2147483648', ' 7 ', '1.9', '1e3', ''];
  assert.deepEqual(await split(new RowLevelSchema().withIntColumn('column'), large), [
    [2147483647, 7, 1],
    ['2147483648', '1e3', ''],
  ]);
});

test('NULL in a nullable column is valid with either limit', async () => {
  const [least, most] = [{ minValue: 0 }, { maxValue: 0 }].map((options) =>
    new RowLevelSchema().withIntColumn('column', options),
  );
  assert.deepEqual(await split(least, [null, '5', '-5', 'x']), [[null, 5], ['-5', 'x']]);
  assert.deepEqual(await split(most, [null, '5', '-5', 'x']), [[null, -5], ['5', 'x']]);
});

test('decimal constraints', async () => {
  const schema = new RowLevelSchema().withDecimalColumn('column', {
    precision: 10,
    scale: 2,
    isNullable: false,
  });
  assert.deepEqual(
    await split(schema, ['299.000', '1295', '###', '-19.99', '-99.99', 'n/a', null]),
    [['299.00', '1295.00', '-19.99', '-99.99'], ['###', 'n/a', null]],
  );
});

test('timestamp constraints', async () => {
  const schema = new RowLevelSchema().withTimestampColumn('column', {
    mask: MASK,
    isNullable: false,
  });
  const values = ['2012-07-22 22:59:59', 'N/A', '2012-07-22 22:21:59', 'yesterday night', null];
  assert.deepEqual(await split(schema, values), [
    [new Date('2012-07-22T22:59:59Z'), new Date('2012-07-22T22:21:59Z')],
    ['N/A', 'yesterday night', null],
  ]);
});

test('timestamps keep the fractions of their seconds', async () => {
  const mask = 'yyyy-MM-dd HH:mm:ss.SSS';
  const schema = new RowLevelSchema().withTimestampColumn('column', { mask });
  assert.deepEqual(await split(schema, ['2024-01-02 03:04:05.678', '2024-01-02 03:04:05']), [
    [new Date('2024-01-02T03:04:05.678Z')],
    ['2024-01-02 03:04:05'],
  ]);
});

test('several columns', async () => {
  const data = Dataset.fromRows([
    { id: '123', name: 'Product A', event_time: '2012-07-22 22:59:59' },
    { id: 'N/A', name: 'Product B', event_time: null },
    { id: null, name: 'Product C', event_time: null },
    { id: '456', name: 'Product D, a must buy', event_time: '2012-07-22 22:59:59' },
    { id: '789', name: 'Product D, another must buy', event_time: '2012-07-22 22:59:59' },
    { id: '101', name: 'Product E', event_time: '2012-07-22 22:59:59' },
    { id: '103', name: 'Product F', event_time: 'yesterday morning' },
  ]);
  const schema = new RowLevelSchema()
    .withIntColumn('id', { isNullable: false })
    .withStringColumn('name', { maxLength: 10 })
    .withTimestampColumn('event_time', { mask: MASK });
  const result = await validate(data, schema);
  assert.equal(`${result.validRows.schema}`, 'id INT, name STRING, event_time TIMESTAMP');
  assert.equal(`${result.invalidRows.schema}`, 'id STRING, name STRING, event_time STRING');
  assert.equal(result.numValidRows, 2);
  assert.equal(result.numInvalidRows, 5);
  const rows: { id: number | null; name: string; event_time: Date | null }[] =
    await result.validRows.toRows();
  assert.deepEqual(rows.map((row) => row.name), ['Product A', 'Product E']);
  assert.deepEqual((await result.invalidRows.toRows()).map((row) => row.name), [
    'Product B',
    'Product C',
    'Product D, a must buy',
    'Product D, another must buy',
    'Product F',
  ]);
});

test('names of columns', async () => {
  const data = Dataset.fromRows([{ 'a.b': '1', 'c d': '2', s: { x: '3' }, id: '4' }]);
  const schema = new RowLevelSchema().withIntColumn('a.b').withIntColumn('`c d`');
  const { validRows } = await validate(data, schema);
  const rows: { 'a.b': number | null; 'c d': number | null; id: string }[] =
    await validRows.toRows();
  assert.deepEqual(rows, [{ 'a.b': 1, 'c d': 2, s: { x: '3' }, id: '4' }]);

  const upperCase = new RowLevelSchema<any>().withIntColumn('ID');
  assert.deepEqual(await (await validate<any, any>(data, upperCase)).validRows.toRows(), [
    { 'a.b': '1', 'c d': '2', s: { x: '3' }, id: 4 },
  ]);
  const noColumn = (name: string, advice = '') => ({
    code: 'NO_SUCH_COLUMN',
    message: `Input data does not include column ${name}!${advice}`,
  });
  const wrong = new RowLevelSchema().withIntColumn('ids');
  // @ts-expect-error there is no column `ids`
  await assert.rejects(validate(data, wrong), noColumn('ids', ' Did you mean id?'));
  // @ts-expect-error only whole columns can be declared
  await assert.rejects(validate(data, new RowLevelSchema().withIntColumn('s.x')), noColumn('s.x'));
});

test('an array of rows', async () => {
  const result = await validate([{ id: '1' }, { id: 'x' }], new RowLevelSchema().withIntColumn('id'));
  assert.deepEqual(await result.validRows.toRows(), [{ id: 1 }]);
  assert.deepEqual(await result.invalidRows.toRows(), [{ id: 'x' }]);
});

test('several definitions of one column: all have to hold, the last one is cast to', async () => {
  const int = new RowLevelSchema().withIntColumn('column', { minValue: 2 });
  const values = ['1', '2', '30'];
  const texts = int.withStringColumn('column', { maxLength: 1 });
  assert.deepEqual(await split(texts, values), [['2'], ['1', '30']]);
  const decimals = int.withDecimalColumn('column', { precision: 2, scale: 1 });
  assert.deepEqual(await split(decimals, values), [['2.0'], ['1', '30']]);
});

test('a schema without columns, and wrong options', async () => {
  assert.deepEqual(await split(new RowLevelSchema(), ['a', null]), [['a', null], []]);
  const empty = new RowLevelSchema();
  assert.throws(() => empty.withIntColumn('a', { minValue: 1.5 }), DeequError);
  assert.throws(() => empty.withStringColumn('a', { maxLength: Infinity }), {
    code: 'INVALID_ARGUMENT',
    message: 'Infinity is not an integer',
  });
  assert.throws(() => empty.withStringColumn('a', { minLength: Number.NaN }), DeequError);
});
