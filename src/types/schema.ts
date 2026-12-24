import { DeequError, require } from '../errors.ts';
import { type DataType, type Field, fieldName, sameType, sqlTypeName } from './data-type.ts';
import { parseFields, parseType } from './parse-type.ts';

/** The types of columns by their names, like `{ id: 'long', name: 'string' }`. */
export type SchemaColumns = { readonly [column: string]: DataType | string };

/**
 * Ways to describe the columns of a dataset: a list like `'id long, name string'`, an object like
 * `{ id: 'long', name: 'string' }`, a list of fields, or a finished {@link Schema}.
 */
export type SchemaInput =
  | Schema
  | string
  | readonly (Omit<Field, 'type' | 'nullable'> & {
      readonly type: DataType | string;
      /** Default: true. */
      readonly nullable?: boolean;
    })[]
  | SchemaColumns;

/** The JavaScript types of the values of the simple SQL types. */
interface SimpleValues {
  bigint: number | bigint;
  binary: Uint8Array;
  bool: boolean;
  boolean: boolean;
  byte: number;
  date: string;
  double: number;
  float: number;
  int: number;
  integer: number;
  long: number | bigint;
  real: number;
  short: number;
  smallint: number;
  string: string;
  timestamp: Date;
  timestamp_ltz: Date;
  timestamp_ntz: string;
  tinyint: number;
}

type ValueOf<Type extends string> = Type extends keyof SimpleValues
  ? SimpleValues[Type]
  : Type extends `${'char' | 'dec' | 'numeric' | 'varchar'}${string}`
    ? string
    : any;

/** The type of the rows with these columns; `{ id: 'int' }` gives `{ id: number | null }`. */
export type RowOf<Columns extends SchemaColumns> = {
  -readonly [Name in keyof Columns]: Columns[Name] extends string
    ? ValueOf<Lowercase<Columns[Name]>> | null
    : any;
};

/** The ordered columns of a dataset. Names are looked up regardless of case, as Spark does. */
export class Schema {
  /** The columns in their order. */
  readonly fields: readonly Field[];
  readonly #exact = new Map<string, number>();
  readonly #folded = new Map<string, number[]>();

  constructor(fields: readonly Field[]) {
    this.fields = Object.freeze(fields.map((field) => Object.freeze({ ...field })));
    this.fields.forEach((field, index) => {
      if (!this.#exact.has(field.name)) {
        this.#exact.set(field.name, index);
      }
      const key = field.name.toLowerCase();
      const same = this.#folded.get(key);
      if (same) {
        same.push(index);
      } else {
        this.#folded.set(key, [index]);
      }
    });
  }

  /** Reads any description of columns. */
  static from(input: SchemaInput): Schema {
    if (input instanceof Schema) {
      return input;
    }
    const fields = fieldsOf(input);
    const names = new Set<string>();
    for (const { name } of fields) {
      require(!names.has(name), `The schema has two columns named ${name}`);
      names.add(name);
    }
    return new Schema(fields);
  }

  /** The names of the columns. */
  get names(): string[] {
    return this.fields.map((field) => field.name);
  }

  /** The number of columns. */
  get length(): number {
    return this.fields.length;
  }

  /** The position of a column, or -1. A name that fits several columns is an error. */
  indexOf(name: string): number {
    const matches = this.#folded.get(name.toLowerCase());
    if (!matches) {
      return -1;
    }
    if (matches.length > 1) {
      throw new DeequError(
        'NO_SUCH_COLUMN',
        `Column name '${name}' is ambiguous: ${matches.map((i) => this.fields[i].name).join(', ')}`,
      );
    }
    return matches[0];
  }

  /** The position of the column with exactly this name, or -1. */
  exactIndexOf(name: string): number {
    return this.#exact.get(name) ?? -1;
  }

  /** Like {@link indexOf}, but a column with exactly this name goes before the others. */
  find(name: string): number {
    return this.#exact.get(name) ?? this.indexOf(name);
  }

  /** Whether there is a column with this name, regardless of case. */
  has(name: string): boolean {
    return this.#folded.has(name.toLowerCase());
  }

  /** The column with this name, regardless of case, if there is one. */
  field(name: string): Field | undefined {
    const index = this.indexOf(name);
    return index < 0 ? undefined : this.fields[index];
  }

  /** Whether both have the same names and types; NOT NULL does not matter. */
  equals(other: Schema): boolean {
    return (
      this.length === other.length &&
      this.fields.every(
        (field, i) =>
          field.name === other.fields[i].name && sameType(field.type, other.fields[i].type),
      )
    );
  }

  /** The columns as in `CREATE TABLE`: `id BIGINT, name STRING`. */
  toString(): string {
    return this.fields
      .map((f) => `${fieldName(f.name)} ${sqlTypeName(f.type)}${f.nullable ? '' : ' NOT NULL'}`)
      .join(', ');
  }
}

function fieldsOf(input: Exclude<SchemaInput, Schema>): Field[] {
  if (typeof input === 'string') {
    return parseFields(input);
  }
  const typeOf = (type: DataType | string) => (typeof type === 'string' ? parseType(type) : type);
  if (Array.isArray(input)) {
    return (input as Extract<SchemaInput, readonly unknown[]>).map(
      ({ name, type, nullable = true }) => ({ name, type: typeOf(type), nullable }),
    );
  }
  return Object.entries(input as SchemaColumns).map(([name, type]) => ({
    name,
    type: typeOf(type),
    nullable: true,
  }));
}
