import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CsvReader, type CsvRecord } from '../src/data/csv.ts';

test('CSV rejects ambiguous quotes and allows disabling quotes', () => {
  for (const quote of [',', '\r', '\n']) {
    assert.throws(() => new CsvReader({ quote }, 'input', () => {}), {
      code: 'INVALID_ARGUMENT',
    });
  }
  const rows: CsvRecord[] = [];
  const reader = new CsvReader({ delimiter: '"', quote: '' }, 'input', (row) => rows.push(row));
  reader.push('a""b"\n');
  reader.end();
  assert.deepEqual(rows, [['a', null, 'b', null]]);
});

test('CSV preserves quoted line numbers across short and long chunks', () => {
  const value = 'x'.repeat(17) + '\r\ny\rz\n"';
  const text = '"' + value.replaceAll('"', '""') + '",1\r\nnext,2';
  for (let size = 1; size <= text.length; size++) {
    const rows: [CsvRecord, number][] = [];
    const reader = new CsvReader({}, 'input', (row, line) => rows.push([row, line]));
    for (let at = 0; at < text.length; at += size) {
      reader.push(text.slice(at, at + size));
    }
    reader.end();
    assert.deepEqual(rows, [
      [[value, '1'], 1],
      [['next', '2'], 5],
    ]);
  }
});
