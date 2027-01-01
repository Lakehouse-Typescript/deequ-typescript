import assert from 'node:assert/strict';
import { it } from 'node:test';
import { CsvReader, type CsvRecord } from '../../src/data/csv.ts';

it('keeps trailing spaces only when the quoted field continues as plain text', () => {
  const rows: CsvRecord[] = [];
  const reader = new CsvReader({}, 'csv', (row) => rows.push(row));
  const spaces = ' '.repeat(64);
  for (const suffix of [',b\n', 'x,b\n', '']) {
    reader.push('""');
    for (let i = 0; i < 2000; i++) {
      reader.push(spaces);
    }
    reader.push(suffix);
  }
  reader.end();
  assert.deepEqual(rows, [['', 'b'], ['""' + spaces.repeat(2000) + 'x', 'b'], ['']]);
});
