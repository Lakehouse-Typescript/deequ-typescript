import { DeequError } from '../errors.ts';
import { type DataType, type Field, fieldName, sameType, sqlTypeName } from './data-type.ts';
import { parseFields, parseType } from './parse-type.ts';

/**
 * Ways to describe the columns of a dataset: a list like `'id long, name string'`, an object like
 * `{ id: 'long', name: 'string' }`, a list of fields, or a finished {@link Schema}.
 */
export type SchemaInput =
  | Schema
  | string
  | readonly Field[]
  | { readonly [column: string]: DataType | string };

/** The ordered columns of a dataset. Names are looked up regardless of case, as Spark does. */
export class Schema {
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

  static from(input: SchemaInput): Schema {
    if (input instanceof Schema) {
      return input;
    }
    if (typeof input === 'string') {
      return new Schema(parseFields(input));
    }
    if (Array.isArray(input)) {
      return new Schema(input as readonly Field[]);
    }
    return new Schema(
      Object.entries(input as { readonly [column: string]: DataType | string }).map(
        ([name, type]) => ({
          name,
          type: typeof type === 'string' ? parseType(type) : type,
          nullable: true,
        }),
      ),
    );
  }

  get names(): string[] {
    return this.fields.map((field) => field.name);
  }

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

  has(name: string): boolean {
    return this.#folded.has(name.toLowerCase());
  }

  field(name: string): Field | undefined {
    const index = this.indexOf(name);
    return index < 0 ? undefined : this.fields[index];
  }

  equals(other: Schema): boolean {
    return (
      this.length === other.length &&
      this.fields.every(
        (field, i) =>
          field.name === other.fields[i].name && sameType(field.type, other.fields[i].type),
      )
    );
  }

  toString(): string {
    return this.fields
      .map((f) => `${fieldName(f.name)} ${sqlTypeName(f.type)}${f.nullable ? '' : ' NOT NULL'}`)
      .join(', ');
  }
}
