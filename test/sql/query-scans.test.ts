import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Dataset } from '../../src/data/dataset.ts';
import { runQuery } from '../../src/sql/query.ts';
import { table } from '../helpers.ts';

const points = table('id INT, x INT, y INT, label STRING', [
  [1, 10, 3, 'a'],
  [2, 20, 2, 'b'],
  [3, 30, 1, 'c'],
]);

/** The columns that a query asks for, with one entry per pass over the table. */
async function scansOf(sql: string): Promise<string[]> {
  const scans: string[] = [];
  const data = Dataset.fromBatches(points.schema, (needed) => {
    scans.push([...needed].sort().map((column) => points.schema.names[column]).join());
    return points.batches(needed);
  });
  await runQuery(sql, { tables: { points: data } });
  return scans;
}

function reads(sql: string, expected: readonly string[]): void {
  test(sql.replace(/\s+/g, ' ').trim(), async () => {
    assert.deepEqual(await scansOf(sql), expected);
  });
}

reads('SELECT count(*) FROM points', ['']);
reads('SELECT max(x) FROM points WHERE id > 1', ['id,x']);
reads('WITH p AS (SELECT * FROM points) SELECT x FROM p', ['x']);
reads('WITH p AS (SELECT * FROM points) SELECT a.x FROM p AS a JOIN p AS b ON a.id = b.y', [
  'id,x,y',
]);
reads(
  `
    WITH p AS (SELECT * FROM points), q AS (SELECT id, x + 1 AS x, label FROM p)
    SELECT x, (SELECT max(id) FROM p) FROM q WHERE id IN (SELECT y FROM p)
  `,
  ['id,x,y'],
);
reads('WITH p AS (SELECT * FROM points) SELECT 1 AS one', []);
