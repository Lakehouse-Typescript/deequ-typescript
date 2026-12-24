import assert from 'node:assert/strict';
import type { Analyzer } from '../src/analyzers/analyzer.ts';
import { Dataset, type DatasetOptions } from '../src/data/dataset.ts';
import type { DeequErrorCode } from '../src/errors.ts';
import type { Metric } from '../src/metrics/metric.ts';
import type { RowLevelColumn } from '../src/metrics/row-level.ts';
import { Schema, type SchemaInput } from '../src/types/schema.ts';

/** A dataset from rows that are written as arrays of cells. */
export function table(
  schema: SchemaInput,
  rows: readonly (readonly unknown[])[],
  options: Omit<DatasetOptions, 'schema'> = {},
): Dataset {
  const { names } = Schema.from(schema);
  const objects = rows.map((cells) =>
    Object.fromEntries(names.map((name, i) => [name, cells[i]])),
  );
  return Dataset.fromRows(objects, { ...options, schema });
}

/** A dataset with a single column, described like `'value DOUBLE'`. */
export function column(field: string, values: readonly unknown[]): Dataset {
  return table(field, values.map((value) => [value]));
}

/** The same data, with the number of times it was read. */
export function counted(data: Dataset): { data: Dataset; passes: () => number } {
  let passes = 0;
  const source = async function* () {
    passes += 1;
    yield* data.batches();
  };
  return { data: Dataset.fromBatches(data.schema, source), passes: () => passes };
}

/**
 * What a metric says about every row: true, false or null for outcomes, and the numbers that an
 * assertion would get to see for values.
 */
export async function rowLevelValues(
  rowLevelColumn: RowLevelColumn | undefined,
  data: Dataset<any>,
): Promise<unknown[]> {
  assert.ok(rowLevelColumn, 'The metric has no row-level column');
  const expression = await rowLevelColumn.resolve(data);
  const rows = await data.project([{ name: 'result', expression }]).toRows();
  return rows.map(({ result }) => result);
}

/** The value that an analyzer computes; throws when it fails. */
export async function valueOf<T>(
  analyzer: Analyzer<any, Metric<T>>,
  data: Dataset<any>,
): Promise<T> {
  return (await analyzer.calculate(data)).get();
}

/** What a metric says, in the order of Deequ's metric classes. */
export function parts(metric: Metric): [string, string, string, unknown] {
  return [metric.entity, metric.name, metric.instance, metric.get()];
}

/** Checks that a metric has no value, and why. */
export function assertFailed(
  metric: Metric | undefined,
  code: DeequErrorCode,
  message?: string | RegExp,
): void {
  assert.ok(metric);
  assert.equal(metric.success, false);
  assert.equal(metric.error?.code, code);
  if (message instanceof RegExp) {
    assert.match(metric.error.message, message);
  } else if (message !== undefined) {
    assert.equal(metric.error.message, message);
  }
}

export function assertClose(actual: number, expected: number, tolerance = 1e-10): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not close to ${expected}`);
}
