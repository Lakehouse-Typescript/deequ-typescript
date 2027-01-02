import type { ProjectedFields } from './projection.ts';
import { DeequError, require, SqlError } from '../errors.ts';
import type { Expr } from '../sql/ast.ts';
import { Binder, logical, schemaNames } from '../sql/bind.ts';
import { widerTypeForTwo } from '../sql/coercion.ts';
import { compareCells } from '../sql/compare.ts';
import { findTimeZone, type TimeZone, UTC } from '../sql/datetime.ts';
import {
  castTo,
  ColumnReference,
  columnsOf,
  type Expression,
  Scope,
  selectedRows,
  selection,
} from '../sql/expression.ts';
import { parseExpression, parseSelectItem } from '../sql/parser.ts';
import { type DataType, NULL, sqlTypeName } from '../types/data-type.ts';
import { type RowOf, Schema, type SchemaColumns, type SchemaInput } from '../types/schema.ts';
import { withSimilarName } from '../types/similar.ts';
import {
  allOf,
  joinBatches,
  type Needed,
  sliceBatch,
  splitBatch,
  takeBatch,
  union,
} from '../vector/batch.ts';
import { type Batch, type Cell, cellAt, takeRows, type Vector } from '../vector/vector.ts';
import { CsvColumns, csvSchema, CsvTable } from './csv-table.ts';
import type { CsvOptions, CsvReader } from './csv.ts';
import { XorShiftRandom } from './random.ts';
import {
  appendRows,
  BATCH_SIZE,
  batchSizeOf,
  isIterable,
  nameOf,
  readColumns,
  readRows,
  RowStream,
} from './rows.ts';
import { inferType, mergeTypes, withoutNullType } from './values.ts';

/** The names of the columns of a row type; any string when the row type is not known. */
export type ColumnName<Row> = Extract<keyof Row, string>;

/** A row whose columns are not known at compile time. */
export type AnyRow = Record<string, any>;

// Safe BIGINTs become numbers. Values outside signed 64-bit range infer DECIMAL.
type MaterializedValue<V> = V extends bigint ? number | bigint | string
  : V extends undefined ? null
  : V extends Date ? Date
  : V extends Uint8Array ? Uint8Array
  : V extends ReadonlyMap<infer K, infer W> ? Map<MaterializedValue<K>, MaterializedValue<W>>
  : V extends readonly unknown[] ? { -readonly [I in keyof V]: MaterializedValue<V[I]> }
  : V extends object ? MaterializedRow<V>
  : V;
type MaterializedRow<R> = { [K in keyof R]: MaterializedValue<R[K]> };
// Schema.indexOf matches a replacement regardless of the previous spelling.
type Replaced<R, Name extends string> = Name extends unknown
  ? { [K in keyof R as K extends string ? Lowercase<K> extends Lowercase<Name> ? never : K : K]: R[K] }
    & Record<Name, unknown>
  : never;

/** How values become a dataset. */
export interface DatasetOptions {
  /** The types of the columns; without it they are found by looking at every value. */
  readonly schema?: SchemaInput;
  /** The zone in which SQL reads and shows timestamps. Default: UTC. */
  readonly timeZone?: string;
  /** The number of rows that are processed together. Default: 8192. */
  readonly batchSize?: number;
}

/** Opens one pass over the data. Batches may leave out the columns that are not needed. */
type Source = (needed: Needed) => Iterable<Batch> | AsyncIterable<Batch>;

/** How a dataset gets its batches from those of another. */
interface Step {
  /** The columns it reads. */
  readonly reads: Needed;
  readonly compute: (scope: Scope) => Batch;
}

/**
 * A table of typed columns that is read in batches. Datasets never change; methods like
 * {@link Dataset.where} return new ones and read their source only when results are needed.
 */
export class Dataset<Row extends object = AnyRow> {
  /** The names and types of the columns. */
  readonly schema: Schema;
  /** The zone in which SQL reads and shows timestamps. */
  readonly timeZone: TimeZone;
  readonly #source: Source;
  /** The columns that were looked up, if somebody wants to know. */
  readonly #used: Set<number> | undefined;
  #count: Promise<number> | undefined;

  private constructor(
    schema: Schema,
    source: Source,
    timeZone: TimeZone,
    used?: Set<number>,
  ) {
    this.schema = schema;
    this.timeZone = timeZone;
    this.#source = source;
    this.#used = used;
  }

  /**
   * Creates a dataset from an array, or any other iterable, of objects. Without a `schema`, whole
   * numbers become BIGINT, other numbers DOUBLE, `Date` TIMESTAMP, arrays ARRAY, `Map` MAP and
   * objects STRUCT; `undefined` and missing properties are NULL.
   */
  static fromRows<Row extends object>(
    rows: Iterable<Row>,
    options: DatasetOptions = {},
  ): Dataset<Row> {
    require(isIterable(rows), `Rows have to be an array or another iterable, not ${nameOf(rows)}`);
    const timeZone = zoneOf(options.timeZone);
    const { schema, batches } = readRows(
      rows,
      options.schema ? Schema.from(options.schema) : undefined,
      batchSizeOf(options.batchSize),
      timeZone,
    );
    return new Dataset<Row>(schema, () => batches, timeZone);
  }

  /**
   * Creates a dataset that reads its rows anew for every pass over the data, so that only one
   * batch of them is in memory at a time.
   * @param read opens the rows, for example a generator function or a database cursor; it is
   *   called for every pass and has to open the same rows each time
   */
  static fromStream<Row extends object>(
    read: () => Iterable<Row> | AsyncIterable<Row>,
    options: DatasetOptions & { readonly schema: SchemaInput },
  ): Dataset<Row> {
    const schema = Schema.from(options.schema);
    const timeZone = zoneOf(options.timeZone);
    const stream = new RowStream(read, schema, batchSizeOf(options.batchSize), timeZone);
    return new Dataset<Row>(schema, (needed) => stream.batches(needed), timeZone);
  }

  /** Creates a dataset from one array of values per column. */
  static fromColumns<Columns extends Record<string, ArrayLike<unknown>>>(
    columns: Columns,
    options: DatasetOptions = {},
  ): Dataset<{ [K in keyof Columns]: Columns[K][number] }> {
    const names = Object.keys(columns);
    const length = names.length === 0 ? 0 : columns[names[0]].length;
    for (const name of names) {
      require(
        columns[name].length === length,
        `Column ${name} has ${columns[name].length} values where ${names[0]} has ${length}`,
      );
    }
    const schema = options.schema
      ? Schema.from(options.schema)
      : new Schema(
          names.map((name) => {
            const values = columns[name];
            let type: DataType = NULL;
            for (let i = 0; i < values.length; i++) {
              type = mergeTypes(type, inferType(values[i]));
            }
            return { name, type: withoutNullType(type), nullable: true };
          }),
        );
    const timeZone = zoneOf(options.timeZone);
    const readers = schema.names.map((name) => {
      require(Object.hasOwn(columns, name), `There are no values for column ${name}`);
      const values = columns[name];
      return (row: number) => values[row];
    });
    const batches = readColumns(schema, length, options.batchSize, timeZone, readers);
    return new Dataset(schema, () => batches, timeZone);
  }

  /**
   * Creates a dataset from CSV text. An object as `schema`, such as `{ id: 'long' }`, also gives
   * the row type.
   */
  static fromCsv<const Columns extends SchemaColumns>(
    text: string,
    options: CsvOptions & { readonly schema: Columns },
  ): Dataset<RowOf<Columns>>;
  /** Creates a dataset from CSV text. */
  static fromCsv<Row extends object = AnyRow>(text: string, options?: CsvOptions): Dataset<Row>;
  static fromCsv(text: string, options: CsvOptions = {}): Dataset {
    const file = 'the CSV text';
    const timeZone = zoneOf(options.timeZone);
    let schema: Schema;
    if (options.schema === undefined) {
      const columns = new CsvColumns(options);
      readCsv(text, columns.open(file));
      schema = columns.schema;
    } else {
      schema = csvSchema(options.schema);
    }
    const size = batchSizeOf(options.batchSize);
    const table = new CsvTable(schema, allOf(schema.fields), options, size, timeZone);
    readCsv(text, table.open(file));
    table.flush();
    return new Dataset(schema, () => table.ready, timeZone);
  }

  /**
   * Creates a dataset that asks a function for its batches. The function is called for every pass
   * over the data and has to give the same rows each time. It is told which columns are needed;
   * the vectors of all others can be missing.
   * @internal
   */
  static fromBatches<Row extends object = AnyRow>(
    schema: SchemaInput,
    source: (needed: Needed) => Iterable<Batch> | AsyncIterable<Batch>,
    options: { readonly timeZone?: string } = {},
  ): Dataset<Row> {
    return new Dataset<Row>(Schema.from(schema), source, zoneOf(options.timeZone));
  }

  /** Accepts a dataset as it is and turns an array of rows into one, like {@link fromRows}. */
  static from<Row extends object>(data: Dataset<Row> | Iterable<Row>): Dataset<Row> {
    return data instanceof Dataset ? data : Dataset.fromRows(data);
  }

  /** The names of the columns. */
  get columns(): string[] {
    return this.schema.names;
  }

  /**
   * The same data, of which every pass reads just the columns that were looked up before by
   * {@link column}, {@link bind} and the like.
   * @internal
   */
  readingUsedColumns(): Dataset<Row> {
    return new Dataset<Row>(this.schema, this.#source, this.timeZone, new Set());
  }

  /**
   * One pass over the data. Its batches may lack the vectors of columns that are not needed.
   * @internal
   */
  async *batches(
    needed: Needed = this.#used ?? this.#all(),
  ): AsyncGenerator<Batch, void, undefined> {
    for await (const batch of this.#source(needed)) {
      if (batch.length > 0) {
        yield batch;
      }
    }
  }

  /** The number of rows. */
  async count(): Promise<number> {
    this.#count ??= this.#countRows();
    try {
      return await this.#count;
    } catch (error) {
      this.#count = undefined;
      throw error;
    }
  }

  async #countRows(): Promise<number> {
    let count = 0;
    for await (const batch of this.#source(new Set())) {
      count += batch.length;
    }
    return count;
  }

  /**
   * Reads everything into objects. NULL becomes `null`, a BIGINT a number or, beyond 2^53, a
   * bigint, a DECIMAL and a DATE a string, a TIMESTAMP a `Date` and a MAP a `Map`.
   */
  async toRows(): Promise<MaterializedRow<Row>[]> {
    const rows: MaterializedRow<Row>[] = [];
    for await (const batch of this.batches(this.#all())) {
      appendRows(rows, batch, this.schema.fields);
    }
    return rows;
  }

  /** Reads one row after the other, with the values of {@link toRows}. */
  async *[Symbol.asyncIterator](): AsyncGenerator<MaterializedRow<Row>, void, undefined> {
    for await (const batch of this.batches(this.#all())) {
      const rows: MaterializedRow<Row>[] = [];
      appendRows(rows, batch, this.schema.fields);
      yield* rows;
    }
  }

  /**
   * Resolves an SQL expression against the columns.
   * @internal
   */
  resolve(expression: string): Expression {
    return this.bind(parseExpression(expression, this.timeZone));
  }

  /**
   * Resolves an SQL expression that has to be a condition.
   * @internal
   */
  resolveCondition(condition: string): Expression {
    const binder = new Binder(schemaNames(this.schema), this.timeZone);
    return this.#use(binder.bindCondition(parseExpression(condition, this.timeZone), condition));
  }

  /**
   * Resolves a parsed expression against the columns.
   * @internal
   */
  bind(expression: Expr): Expression {
    return this.#use(new Binder(schemaNames(this.schema), this.timeZone).bind(expression));
  }

  /**
   * The column at a position.
   * @internal
   */
  column(index: number): ColumnReference {
    const { name, type } = this.schema.fields[index];
    return this.#use(new ColumnReference(index, name, type));
  }

  #use<T extends Expression>(expression: T): T {
    if (this.#used !== undefined) {
      columnsOf([expression]).forEach((column) => this.#used!.add(column));
    }
    return expression;
  }

  #all(): Needed {
    return allOf(this.schema.fields);
  }

  /** The rows for which every given SQL condition is true. */
  where(...conditions: string[]): Dataset<Row> {
    require(conditions.length > 0, 'At least one condition needs to be specified!');
    const binder = new Binder(schemaNames(this.schema), this.timeZone);
    return this.filter(
      conditions
        .map((text) => binder.bindCondition(parseExpression(text, this.timeZone), text))
        .reduce((a, b) => logical('and', a, b)),
    );
  }

  /**
   * The rows for which a resolved condition is true.
   * @internal
   */
  filter(condition: Expression): Dataset<Row> {
    const columns = columnsOf([condition]);
    return this.#derive(this.schema, (needed) => ({
      reads: union(needed, columns),
      compute: (scope) => {
        const rows = selectedRows(selection(scope.evaluate(condition)));
        return rows.length === scope.length ? scope.batch : takeBatch(scope.batch, rows, needed);
      },
    }));
  }

  /** Keeps the named columns, in the given order. */
  select<const Names extends readonly ColumnName<Row>[]>(...names: Names): Dataset<ProjectedFields<Row, Names>> {
    const indexes = names.map((name) => this.#indexOf(name));
    return this.project(
      indexes.map((i) => ({ name: this.schema.names[i], expression: this.column(i) })),
    ) as unknown as Dataset<ProjectedFields<Row, Names>>;
  }

  /** Computes new columns from SQL such as `price * amount AS total`. */
  selectExpr(...expressions: string[]): Dataset {
    const binder = new Binder(schemaNames(this.schema), this.timeZone);
    return this.project(
      expressions.flatMap((text) => {
        const item = parseSelectItem(text, this.timeZone);
        if (item.kind === 'star') {
          return item.qualifier.length === 0 ? this.#columns() : this.#fields(item.qualifier);
        }
        const expression = binder.bind(item);
        const name =
          item.kind === 'alias'
            ? item.name
            : item.kind === 'column'
              ? item.parts[item.parts.length - 1]
              : text;
        return [{ name, expression }];
      }),
    );
  }

  /**
   * Computes the columns of a new dataset from resolved expressions.
   * @internal
   */
  project(
    columns: readonly { readonly name: string; readonly expression: Expression }[],
  ): Dataset {
    const schema = new Schema(
      columns.map(({ name, expression }) => ({ name, type: expression.type, nullable: true })),
    );
    return (this as unknown as Dataset).#derive(schema, (needed) => {
      const wanted = [...needed].map((i) => ({ i, expression: columns[i].expression }));
      return {
        reads: columnsOf(wanted.map(({ expression }) => expression)),
        compute: (scope) => {
          const vectors: Vector[] = [];
          for (const { i, expression } of wanted) {
            vectors[i] = scope.evaluate(expression);
          }
          return { length: scope.length, vectors };
        },
      };
    });
  }

  /** The fields of a struct as columns. */
  #fields(parts: readonly string[]): { name: string; expression: Expression }[] {
    const base: Expr = { kind: 'column', parts };
    const { type } = this.bind(base);
    if (type.name !== 'struct') {
      throw new SqlError(`${parts.join('.')}.* needs a struct, not ${sqlTypeName(type)}`);
    }
    return type.fields.map(({ name }) => ({
      name,
      expression: this.bind({ kind: 'field', base, name }),
    }));
  }

  /** All columns as they are. */
  #columns(): { name: string; expression: Expression }[] {
    return this.schema.names.map((name, i) => ({ name, expression: this.column(i) }));
  }

  /** Adds a column computed from SQL, or replaces the one with that name. */
  withColumn<Name extends string>(
    name: Name,
    expression: string,
  ): Dataset<Replaced<Row, Name>> {
    const column = { name, expression: this.resolve(expression) };
    return this.withColumns([column]) as unknown as Dataset<Replaced<Row, Name>>;
  }

  /**
   * Adds or replaces several columns; all of them are computed from the columns of this one.
   * @internal
   */
  withColumns(
    columns: readonly { readonly name: string; readonly expression: Expression }[],
  ): Dataset<Row> {
    const result: { readonly name: string; readonly expression: Expression }[] = this.#columns();
    for (const column of columns) {
      const index = this.schema.indexOf(column.name);
      if (index < 0) {
        result.push(column);
      } else {
        result[index] = column;
      }
    }
    return this.project(result) as unknown as Dataset<Row>;
  }

  /** Leaves out columns; names that do not exist are ignored. */
  drop<Name extends string>(...names: Name[]): Dataset<Omit<Row, Name>> {
    const dropped = new Set(names.map((name) => this.schema.indexOf(name)));
    const kept = this.#columns().filter((_, i) => !dropped.has(i));
    return this.project(kept) as unknown as Dataset<Omit<Row, Name>>;
  }

  /**
   * The rows of this dataset followed by those of another, column by column. The names are the
   * ones of this dataset; columns of different types get a type that holds the values of both.
   */
  union(other: Dataset<Row>): Dataset<Row> {
    const [left, right] = [this.schema, other.schema];
    require(
      left.length === right.length,
      `Cannot unite ${left.length} columns (${left}) with ${right.length} columns (${right})`,
    );
    const schema = new Schema(
      left.fields.map(({ name, type, nullable }, i) => {
        const field = right.fields[i];
        const common = widerTypeForTwo(type, field.type);
        require(
          common !== undefined,
          `Cannot unite column ${name} of type ${sqlTypeName(type)} with column ${field.name} ` +
            `of type ${sqlTypeName(field.type)}`,
        );
        return { name, type: common, nullable: nullable || field.nullable };
      }),
    );
    const sources = [this.#withTypes(schema).#source, other.#withTypes(schema).#source];
    return new Dataset<Row>(
      schema,
      async function* (needed) {
        for (const source of sources) {
          yield* source(needed);
        }
      },
      this.timeZone,
    );
  }

  /** The same columns cast to the types of another schema. */
  #withTypes({ fields }: Schema): Dataset<Row> {
    const columns = this.#columns().map(({ name, expression }, i) => ({
      name,
      expression: castTo(expression, fields[i].type, this.timeZone),
    }));
    const isSame = columns.every(({ expression }) => expression instanceof ColumnReference);
    return isSame ? this : (this.project(columns) as unknown as Dataset<Row>);
  }

  /** At most the first `count` rows. */
  limit(count: number): Dataset<Row> {
    require(
      Number.isInteger(count) && count >= 0,
      `The limit has to be a whole number of rows, not ${count}`,
    );
    const source = this.#source;
    return new Dataset<Row>(
      this.schema,
      async function* (needed) {
        let left = count;
        if (left === 0) {
          return;
        }
        for await (const batch of source(needed)) {
          yield sliceBatch(batch, 0, left);
          left -= batch.length;
          if (left <= 0) {
            return;
          }
        }
      },
      this.timeZone,
    );
  }

  /** Reads the source once and keeps the result in memory. */
  async cache(): Promise<Dataset<Row>> {
    const batches: Batch[] = [];
    for await (const batch of this.batches(this.#all())) {
      batches.push(batch);
    }
    return new Dataset<Row>(this.schema, () => batches, this.timeZone);
  }

  /**
   * Splits the rows at random in proportion to the weights. The same seed gives the same split,
   * and for data in one partition the one that Spark makes.
   */
  async randomSplit(
    weights: readonly number[],
    seed: number | bigint = Math.floor(Math.random() * 2 ** 53),
  ): Promise<Dataset<Row>[]> {
    require(
      weights.every((weight) => weight >= 0 && weight < Number.POSITIVE_INFINITY),
      `Weights must be nonnegative, but got [${weights.join(',')}]`,
    );
    require(
      typeof seed === 'bigint' || Number.isInteger(seed),
      `The seed has to be a whole number, not ${seed}`,
    );
    let sum = weights.reduce((a, b) => a + b, 0);
    if (!Number.isFinite(sum)) {
      // Preserve the usual seeded boundaries unless the total overflows.
      const scale = weights.reduce((a, b) => Math.max(a, b), 0);
      weights = weights.map((weight) => weight / scale);
      sum = weights.reduce((a, b) => a + b, 0);
    }
    require(sum > 0, `Sum of weights must be positive, but got [${weights.join(',')}]`);
    const all = await this.collect();
    const order = sortRows(all.vectors, all.length);
    const random = new XorShiftRandom(seed);
    const boundaries = new Float64Array(weights.length);
    let cumulative = 0;
    for (let i = 0; i < weights.length; i++) {
      cumulative += weights[i] / sum;
      boundaries[i] = cumulative;
    }
    // Assign any rounding remainder to the last positive weight.
    for (let i = weights.length - 1; i >= 0; i--) {
      boundaries[i] = 1;
      if (weights[i] > 0) break;
    }

    // Find the first upper bound above each draw, preserving sorted order within splits.
    const groups: number[][] = weights.map(() => []);
    for (const row of order) {
      const draw = random.nextDouble();
      let low = 0;
      let high = boundaries.length - 1;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (draw < boundaries[mid]) {
          high = mid;
        } else {
          low = mid + 1;
        }
      }
      groups[low].push(row);
    }
    return groups.map((group) => {
      const rows = Int32Array.from(group);
      const part = all.vectors.map((vector) => takeRows(vector, rows));
      const batches = splitBatch({ length: rows.length, vectors: part }, BATCH_SIZE);
      return new Dataset<Row>(this.schema, () => batches, this.timeZone);
    });
  }

  /**
   * Reads everything into one batch.
   * @internal
   */
  async collect(): Promise<Batch> {
    const batches: Batch[] = [];
    for await (const batch of this.batches(this.#all())) {
      batches.push(batch);
    }
    return joinBatches(
      batches,
      this.schema.fields.map(({ type }) => type),
      this.#all(),
    );
  }

  /** A dataset whose batches are computed from those of this one. */
  #derive(schema: Schema, prepare: (needed: Needed) => Step): Dataset<Row> {
    const source = this.#source;
    return new Dataset<Row>(
      schema,
      async function* (needed) {
        const { reads, compute } = prepare(needed);
        const pass = {};
        for await (const batch of source(reads)) {
          if (batch.length > 0) {
            yield compute(new Scope(batch, pass));
          }
        }
      },
      this.timeZone,
    );
  }

  #indexOf(name: string): number {
    const index = this.schema.indexOf(name);
    if (index < 0) {
      const message = `Input data does not include column ${name}!`;
      throw new DeequError('NO_SUCH_COLUMN', withSimilarName(message, name, this.schema.names));
    }
    return index;
  }
}

/** The time zone with an id; UTC when none is given. */
export function zoneOf(id: string | undefined): TimeZone {
  if (id === undefined) {
    return UTC;
  }
  const zone = findTimeZone(id);
  require(zone !== undefined, `Unknown time zone '${id}'`);
  return zone;
}

function readCsv(text: string, reader: CsvReader): void {
  reader.push(text);
  reader.end();
}

/** The positions of the rows in ascending order of all columns but maps. */
function sortRows(vectors: readonly Vector[], length: number): Int32Array {
  const keys = vectors
    .filter((vector) => !containsMap(vector.type))
    .map((vector) => {
      const cells = new Array<Cell>(length);
      for (let i = 0; i < length; i++) {
        cells[i] = cellAt(vector, i);
      }
      return { cells, type: vector.type };
    });
  return Int32Array.from({ length }, (_, i) => i).sort((a, b) => {
    for (const { cells, type } of keys) {
      const order = compareCells(cells[a], cells[b], type);
      if (order !== 0) {
        return order;
      }
    }
    return a - b;
  });
}

function containsMap(type: DataType): boolean {
  switch (type.name) {
    case 'map':
      return true;
    case 'array':
      return containsMap(type.element);
    case 'struct':
      return type.fields.some((field) => containsMap(field.type));
    default:
      return false;
  }
}
