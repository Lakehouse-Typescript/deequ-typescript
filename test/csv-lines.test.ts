import assert from 'node:assert/strict';
import test from 'node:test';
import { CsvReader } from '../src/data/csv.ts';

test('quoted line breaks count once across chunk boundaries', () => {
  const csv = '"a\rb\r\nc\nd"\r\nnext\r';
  for (let split = 0; split <= csv.length; split++) {
    const rows: unknown[] = [];
    const reader = new CsvReader({}, 'input', (row, line) => rows.push([row, line]));
    reader.push(csv.slice(0, split));
    reader.push(csv.slice(split));
    reader.end();
    assert.deepEqual(rows, [[['a\rb\r\nc\nd'], 1], [['next'], 5]]);
  }
});

test('long fields stop at the first custom delimiter or record boundary', () => {
  const value = 'a'.repeat(4096);
  const rows: unknown[] = [];
  const reader = new CsvReader({ delimiter: '|' }, 'input', row => rows.push(row));
  reader.push(value + '|' + value + '\r' + value + '\n' + value);
  reader.end();
  assert.deepEqual(rows, [[value, value], [value], [value]]);
});
