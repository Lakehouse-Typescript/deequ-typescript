import { runQuery } from '../sql/query.ts';
import { type AnyRow, Dataset, zoneOf } from './dataset.ts';

/** The datasets that a statement reads, by the names it uses. */
export type Tables = Readonly<Record<string, Dataset<any> | Iterable<object>>>;

/** Turns arrays of rows among the tables into datasets. */
export function asDatasets(tables: Tables): Record<string, Dataset> {
  return Object.fromEntries(
    Object.entries(tables).map(([name, data]) => [name, Dataset.from(data) as Dataset]),
  );
}

/** Runs a SELECT statement, as in `runSql('SELECT max(price) FROM orders', { orders })`. */
export async function runSql<Row extends object = AnyRow>(
  statement: string,
  tables: Tables,
  options: { readonly timeZone?: string } = {},
): Promise<Dataset<Row>> {
  const datasets = asDatasets(tables);
  const timeZone = options.timeZone ?? Object.values(datasets)[0]?.timeZone.id;
  const { schema, batch } = await runQuery(statement, {
    tables: datasets,
    timeZone: zoneOf(timeZone),
  });
  return Dataset.fromBatches<Row>(schema, () => [batch], { timeZone });
}
