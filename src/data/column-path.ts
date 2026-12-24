import { unquoted } from '../analyzers/preconditions.ts';
import type { Schema } from '../types/schema.ts';
import type { ColumnName } from './dataset.ts';

/** A column, a field inside a struct such as `address.city`, or a name in backticks. */
export type ColumnPath<Row> =
  | ColumnName<Row>
  | `${ColumnName<Row>}.${string}`
  | `\`${string}\``;

const PART = '(?:`(?:[^`]|``)*`|[^`.]+)';
const PATH = new RegExp(`^${PART}(?:\\.${PART})*$`);
const PARTS = new RegExp(PART, 'g');

/**
 * The names along the path to a column or field: one for `city`, two for `address.city`. A column
 * whose own name has dots in it is found without backticks too.
 */
export function pathParts(schema: Schema, path: string): readonly string[] {
  const name = unquoted(path);
  return schema.has(name) || !PATH.test(path) ? [name] : path.match(PARTS)!.map(unquoted);
}
