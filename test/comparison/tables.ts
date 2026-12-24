import { type AnyRow, Dataset } from '../../src/data/dataset.ts';
import type { SchemaInput } from '../../src/types/schema.ts';

/** A dataset from rows of values, like `toDF` in Spark. */
export function table(columns: string, rows: unknown[][], schema?: SchemaInput): Dataset<AnyRow> {
  const names = columns.split('|');
  return Dataset.fromRows<AnyRow>(
    rows.map((row) => Object.fromEntries(names.map((name, i) => [name, row[i]]))),
    { schema: schema ?? names.map((name, i) => ({ name, type: typeOf(rows, i), nullable: true })) },
  );
}

function typeOf(rows: unknown[][], column: number) {
  const value = rows.map((row) => row[column]).find((item) => item !== null);
  return { name: typeof value === 'number' ? 'integer' : 'string' } as const;
}

/** The values of one column. */
export async function valuesOf(data: Dataset<any>, column: string): Promise<unknown[]> {
  return (await data.toRows()).map((row) => row[column]);
}
