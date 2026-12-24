import { unquoted } from '../sql/quote.ts';
import type { Field } from '../types/data-type.ts';
import type { Schema } from '../types/schema.ts';
import type { ColumnName } from './dataset.ts';

type Quotable<Name extends string> = Name | `\`${Name}\``;

/** The columns that may be structs. */
type StructName<Row> = {
  [Name in ColumnName<Row>]: NonNullable<Row[Name]> extends
    | Scalar
    | readonly unknown[]
    | ReadonlyMap<unknown, unknown>
    ? never
    : Name;
}[ColumnName<Row>];

type Scalar = string | number | bigint | boolean | Date | Uint8Array;

/** A column, or a field inside a struct such as `address.city`; names may be in backticks. */
export type ColumnPath<Row> =
  | Quotable<ColumnName<Row>>
  | `${Quotable<StructName<Row>>}.${string}`;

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

/** The column or field at a path; undefined when there is none. */
export function fieldAt(schema: Schema, path: string): Field | undefined {
  const [column, ...rest] = pathParts(schema, path);
  let field = schema.field(column);
  for (const name of rest) {
    const fields = field?.type.name === 'struct' ? field.type.fields : [];
    field = fields.find((inner) => inner.name.toLowerCase() === name.toLowerCase());
  }
  return field;
}
