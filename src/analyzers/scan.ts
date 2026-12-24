import type { Dataset } from '../data/dataset.ts';
import { fieldAt, pathParts } from '../data/column-path.ts';
import { castTo, type Expression, type Scope, selection } from '../sql/expression.ts';
import { DOUBLE, STRING } from '../types/data-type.ts';
import type { NumberVector, Vector } from '../vector/vector.ts';
import { noSuchColumn, quoted, unquoted } from './preconditions.ts';

/** A column by its name, which may be quoted with backticks, or a field such as `address.city`. */
export function columnOf(data: Dataset<any>, column: string): Expression {
  if (fieldAt(data.schema, column) === undefined) {
    throw noSuchColumn(column, data.schema);
  }
  const [name, ...rest] = pathParts(data.schema, column);
  return rest.length === 0
    ? data.column(data.schema.indexOf(name))
    : data.resolve([name, ...rest].map(quoted).join('.'));
}

/** What a column or field is called in the data, whatever its case in the given name. */
export function nameOf(data: Dataset<any>, column: string): string {
  return data.schema.field(unquoted(column))?.name ?? unquoted(column);
}

/** The rows an analyzer looks at. */
export class RowFilter {
  readonly condition: Expression | undefined;

  constructor(data: Dataset<any>, where: string | undefined) {
    this.condition = where === undefined ? undefined : data.resolveCondition(where);
  }

  /** One byte per row, 1 where the condition is true; undefined when there is no condition. */
  selected(scope: Scope): Uint8Array | undefined {
    const { condition } = this;
    if (condition === undefined) {
      return undefined;
    }
    return scope.memo(`selected ${condition.key}`, () => selection(scope.evaluate(condition)));
  }
}

/** Counts the rows for which a condition holds, as Spark's `sum(cast(condition as long))`. */
export class RowCounter {
  readonly #filter: RowFilter;
  #count = 0;
  #hasValue = false;

  constructor(filter: RowFilter) {
    this.#filter = filter;
    this.#hasValue = filter.condition === undefined;
  }

  update(scope: Scope): void {
    const { condition } = this.#filter;
    if (condition === undefined) {
      this.#count += scope.length;
      return;
    }
    const counts = scope.memo(`count ${condition.key}`, () =>
      countTrue(scope.evaluate(condition), undefined),
    );
    this.#count += counts.trues;
    this.#hasValue ||= counts.known > 0;
  }

  /** The count; undefined when the condition was NULL for every row, or there were no rows. */
  result(): number | undefined {
    return this.#hasValue ? this.#count : undefined;
  }
}

/** How many selected rows have a value, and for how many of them it is true. */
export function countTrue(
  vector: Vector,
  selected: Uint8Array | undefined,
): { trues: number; known: number } {
  const values = vector.values as Uint8Array;
  const { nulls, length } = vector;
  let trues = 0;
  let known = 0;
  for (let i = 0; i < length; i++) {
    const counts =
      (selected === undefined ? 1 : selected[i]) & (nulls === null ? 1 : nulls[i] ^ 1);
    known += counts;
    trues += counts & values[i];
  }
  return { trues, known };
}

/** A numeric column as doubles; `throughText` reads floats by their decimal text: 0.1 stays 0.1. */
export function doublesOf(data: Dataset<any>, column: string, throughText = false): Expression {
  const reference = columnOf(data, column);
  const source =
    throughText && reference.type.name === 'float'
      ? castTo(reference, STRING, data.timeZone)
      : reference;
  return castTo(source, DOUBLE, data.timeZone);
}

/** The values of a numeric expression in the rows an analyzer looks at, without NULLs. */
export class NumberSource {
  readonly key: string;
  readonly #value: Expression;
  readonly #filter: RowFilter;

  constructor(value: Expression, filter: RowFilter) {
    this.#value = value;
    this.#filter = filter;
    this.key = `numbers ${value.key} ${filter.condition?.key ?? ''}`;
  }

  static of(data: Dataset<any>, column: string, where: string | undefined): NumberSource {
    return new NumberSource(doublesOf(data, column), new RowFilter(data, where));
  }

  read(scope: Scope): Float64Array {
    return scope.memo(this.key, () =>
      compact(scope.evaluate(this.#value) as NumberVector, this.#filter.selected(scope)),
    );
  }
}

function compact(vector: NumberVector, selected: Uint8Array | undefined): Float64Array {
  const { values, nulls, length } = vector;
  if (nulls === null && selected === undefined) {
    return values.length === length ? values : values.subarray(0, length);
  }
  const result = new Float64Array(length);
  let count = 0;
  for (let i = 0; i < length; i++) {
    result[count] = values[i];
    count += (selected === undefined ? 1 : selected[i]) & (nulls === null ? 1 : nulls[i] ^ 1);
  }
  return result.subarray(0, count);
}

/** Collects numbers without copying them again for every batch. */
export class NumberList {
  #values = new Float64Array(1024);
  #length = 0;

  add(values: Float64Array): void {
    const needed = this.#length + values.length;
    if (needed > this.#values.length) {
      const next = new Float64Array(Math.max(needed, this.#values.length * 2));
      next.set(this.#values.subarray(0, this.#length));
      this.#values = next;
    }
    this.#values.set(values, this.#length);
    this.#length = needed;
  }

  /** All numbers in ascending order. */
  sorted(): Float64Array {
    return this.#values.subarray(0, this.#length).sort();
  }
}
