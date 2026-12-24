import { DeequError, messageOf, require } from '../errors.ts';
import { Binder, logical, schemaNames } from '../sql/bind.ts';
import { compareCells } from '../sql/compare.ts';
import { findTimeZone, type TimeZone, UTC } from '../sql/datetime.ts';
import {
  ColumnReference,
  columnsOf,
  type Expression,
  Scope,
  selectedRows,
  selection,
} from '../sql/expression.ts';
import { parseExpression, parseSelectItem } from '../sql/parser.ts';
import type { Expr } from '../sql/ast.ts';
import { type DataType, NULL } from '../types/data-type.ts';
import { Schema, type SchemaInput } from '../types/schema.ts';
import {
  allOf,
  joinBatches,
  type Needed,
  sliceBatch,
  splitBatch,
  takeBatch,
  union,
} from '../vector/batch.ts';
import {
  type Batch,
  type Cell,
  cellAt,
  takeRows,
  type Vector,
  VectorBuilder,
} from '../vector/vector.ts';
import { type CsvOptions, csvNames, CsvReader, CsvTable, csvType } from './csv.ts';
import { XorShiftRandom } from './random.ts';
import {
  cellConverter,
  fromCell,
  inferType,
  mergeTypes,
  type ToCell,
  withoutNullType,
} from './values.ts';

/** The names of the columns of a row type; any string when the row type is not known. */
export type ColumnName<Row> = Extract<keyof Row, string>;

/** A row whose columns are not known at compile time. */
export type AnyRow = Record<string, unknown>;

export interface DatasetOptions {
  /** The types of the columns; without it they are found by looking at every value. */
  readonly schema?: SchemaInput;
  /** The zone in which SQL reads and shows timestamps. Default: UTC. */
  readonly timeZone?: string;
  /** The number of rows that are processed together. Default: 8192. */
  readonly batchSize?: number;
}

export const BATCH_SIZE = 8192;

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
  readonly schema: Schema;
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

  /** Creates a dataset from an array, or any other iterable, of objects. */
  static fromRows<Row extends object>(
    rows: Iterable<Row>,
    options: DatasetOptions = {},
  ): Dataset<Row> {
    const list = Array.isArray(rows) ? (rows as readonly Row[]) : [...rows];
    const schema = options.schema ? Schema.from(options.schema) : inferSchema(list);
    const timeZone = zoneOf(options.timeZone);
    const batches = buildBatches(schema, list.length, options.batchSize, timeZone, (column) =>
      rowReader(list, schema.fields[column].name),
    );
    return new Dataset<Row>(schema, () => batches, timeZone);
  }

  /**
   * Creates a dataset that reads its rows anew for every pass over the data, so that only one
   * batch of them is in memory at a time.
   * @param read opens the rows, for example a generator function or a database cursor; it is
   *   called for every pass and has to give the same rows each time
   */
  static fromStream<Row extends object>(
    read: () => Iterable<Row> | AsyncIterable<Row>,
    options: DatasetOptions & { readonly schema: SchemaInput },
  ): Dataset<Row> {
    const schema = Schema.from(options.schema);
    const timeZone = zoneOf(options.timeZone);
    const size = batchSizeOf(options.batchSize);
    return new Dataset<Row>(
      schema,
      (needed) => streamBatches(schema, needed, read(), size, timeZone),
      timeZone,
    );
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
    const batches = buildBatches(schema, length, options.batchSize, timeZone, (column) => {
      const { name } = schema.fields[column];
      const values = columns[name];
      require(values !== undefined, `There are no values for column ${name}`);
      return (row) => values[row];
    });
    return new Dataset(schema, () => batches, timeZone);
  }

  /** Creates a dataset from CSV text. */
  static fromCsv(text: string, options: CsvOptions & DatasetOptions = {}): Dataset {
    const records: (string | null)[][] = [];
    const reader = new CsvReader(options, (record) => records.push(record));
    reader.push(text);
    reader.end();
    const hasHeader = options.header ?? true;
    const names = csvNames(records[0] ?? [], hasHeader);
    const first = hasHeader ? 1 : 0;
    const timeZone = zoneOf(options.timeZone);
    let schema: Schema;
    if (options.schema) {
      schema = Schema.from(options.schema);
    } else {
      const types = names.map((): DataType => NULL);
      if (options.inferSchema ?? true) {
        for (let r = first; r < records.length; r++) {
          for (let c = 0; c < names.length; c++) {
            const value = records[r][c] ?? null;
            types[c] = csvType(types[c], value === options.nullValue ? null : value);
          }
        }
      }
      schema = new Schema(
        names.map((name, i) => ({ name, type: withoutNullType(types[i]), nullable: true })),
      );
    }
    const table = new CsvTable(schema, options, options.batchSize ?? BATCH_SIZE, timeZone);
    for (let r = first; r < records.length; r++) {
      table.add(records[r]);
    }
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

  /** Accepts a dataset as it is and turns an array of rows into one. */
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
  count(): Promise<number> {
    this.#count ??= (async () => {
      let count = 0;
      for await (const batch of this.#source(new Set())) {
        count += batch.length;
      }
      return count;
    })();
    return this.#count;
  }

  /** Reads everything into objects. */
  async toRows(): Promise<Row[]> {
    const rows: Row[] = [];
    const { fields } = this.schema;
    for await (const batch of this.batches(this.#all())) {
      for (let r = 0; r < batch.length; r++) {
        const row: Record<string, unknown> = {};
        for (let c = 0; c < fields.length; c++) {
          row[fields[c].name] = fromCell(cellAt(batch.vectors[c], r), fields[c].type);
        }
        rows.push(row as Row);
      }
    }
    return rows;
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
  select<Name extends ColumnName<Row>>(...names: Name[]): Dataset<Pick<Row, Name>> {
    const indexes = names.map((name) => this.#indexOf(name));
    return this.project(
      indexes.map((i) => ({ name: this.schema.names[i], expression: this.column(i) })),
    ) as unknown as Dataset<Pick<Row, Name>>;
  }

  /** Computes new columns from SQL such as `price * amount AS total`. */
  selectExpr(...expressions: string[]): Dataset {
    const binder = new Binder(schemaNames(this.schema), this.timeZone);
    return this.project(
      expressions.flatMap((text) => {
        const item = parseSelectItem(text, this.timeZone);
        if (item.kind === 'star' && item.qualifier.length === 0) {
          return this.#columns();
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

  /** All columns as they are. */
  #columns(): { name: string; expression: Expression }[] {
    return this.schema.names.map((name, i) => ({ name, expression: this.column(i) }));
  }

  /** Adds a column computed from SQL, or replaces the one with that name. */
  withColumn<Name extends string>(
    name: Name,
    expression: string,
  ): Dataset<Row & Record<Name, unknown>> {
    const column = { name, expression: this.resolve(expression) };
    return this.withColumns([column]) as Dataset<Row & Record<Name, unknown>>;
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
    const kept = this.schema.names.filter((_, i) => !dropped.has(i));
    return this.select(...(kept as ColumnName<Row>[])) as unknown as Dataset<Omit<Row, Name>>;
  }

  /** The rows of this dataset followed by those of another with the same columns. */
  union(other: Dataset<Row>): Dataset<Row> {
    const fits =
      this.schema.length === other.schema.length &&
      this.schema.fields.every((f, i) => f.type.name === other.schema.fields[i].type.name);
    require(fits, `Cannot unite columns (${this.schema}) with columns (${other.schema})`);
    const sources = [this.#source, other.#source];
    return new Dataset<Row>(
      this.schema,
      async function* (needed) {
        for (const source of sources) {
          yield* source(needed);
        }
      },
      this.timeZone,
    );
  }

  /** At most the first `count` rows. */
  limit(count: number): Dataset<Row> {
    const source = this.#source;
    return new Dataset<Row>(
      this.schema,
      async function* (needed) {
        let left = count;
        for await (const batch of source(needed)) {
          if (left <= 0) {
            return;
          }
          yield batch.length <= left ? batch : sliceBatch(batch, 0, left);
          left -= batch.length;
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
      weights.every((weight) => weight >= 0),
      `Weights must be nonnegative, but got [${weights.join(',')}]`,
    );
    const sum = weights.reduce((a, b) => a + b, 0);
    require(sum > 0, `Sum of weights must be positive, but got [${weights.join(',')}]`);
    const all = await this.collect();
    const order = sortRows(all.vectors, all.length);
    const random = new XorShiftRandom(seed);
    const draws = Float64Array.from(order, () => random.nextDouble());
    let from = 0;
    return weights.map((weight) => {
      const to = from + weight / sum;
      const rows = order.filter((_, i) => draws[i] >= from && draws[i] < to);
      from = to;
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
        for await (const batch of source(reads)) {
          if (batch.length > 0) {
            yield compute(new Scope(batch));
          }
        }
      },
      this.timeZone,
    );
  }

  #indexOf(name: string): number {
    const index = this.schema.indexOf(name);
    if (index < 0) {
      throw new DeequError('NO_SUCH_COLUMN', `Input data does not include column ${name}!`);
    }
    return index;
  }
}

export function zoneOf(id: string | undefined): TimeZone {
  if (id === undefined) {
    return UTC;
  }
  const zone = findTimeZone(id);
  require(zone !== undefined, `Unknown time zone '${id}'`);
  return zone;
}

function inferSchema(rows: readonly object[]): Schema {
  const types = new Map<string, DataType>();
  for (const row of rows) {
    for (const name in row) {
      const found = inferType((row as Record<string, unknown>)[name]);
      const known = types.get(name);
      if (known === undefined || known !== found) {
        types.set(name, known === undefined ? found : mergeTypes(known, found));
      }
    }
  }
  return new Schema(
    [...types].map(([name, type]) => ({ name, type: withoutNullType(type), nullable: true })),
  );
}

/** Reads a column from objects, whose keys the schema may spell in another case. */
function rowReader(rows: readonly object[], name: string): Reader {
  const first = rows[0] ?? {};
  const folded = name.toLowerCase();
  const key =
    name in first
      ? name
      : (Object.keys(first).find((other) => other.toLowerCase() === folded) ?? name);
  return (row) => (rows[row] as Record<string, unknown>)[key];
}

/** Reads the value of a row, for one column. */
type Reader = (row: number) => unknown;

function buildBatches(
  schema: Schema,
  length: number,
  batchSize: number | undefined,
  timeZone: TimeZone,
  reader: (column: number) => Reader,
): Batch[] {
  const size = batchSizeOf(batchSize);
  const converters = schema.fields.map(({ type }) => cellConverter(type, timeZone));
  const readers = schema.fields.map((_, column) => reader(column));
  const all = allOf(schema.fields);
  const batches: Batch[] = [];
  for (let start = 0; start < length; start += size) {
    const end = Math.min(length, start + size);
    batches.push(buildBatch(schema, all, converters, readers, start, end));
  }
  return batches;
}

function batchSizeOf(batchSize = BATCH_SIZE): number {
  require(Number.isInteger(batchSize) && batchSize > 0, 'batchSize must be a positive integer');
  return batchSize;
}

/** Converts the rows from `start` up to `end`; `offset` only shows in messages. */
function buildBatch(
  schema: Schema,
  needed: Needed,
  converters: readonly ToCell[],
  readers: readonly Reader[],
  start: number,
  end: number,
  offset = 0,
): Batch {
  const vectors: Vector[] = [];
  for (const column of needed) {
    const { name, type } = schema.fields[column];
    const [read, convert] = [readers[column], converters[column]];
    const builder = new VectorBuilder(type, end - start);
    let row = start;
    try {
      for (; row < end; row++) {
        builder.append(convert(read(row)));
      }
    } catch (error) {
      const message = `Column ${name}, row ${offset + row}: ${messageOf(error)}`;
      throw new DeequError('INVALID_DATA', message, { cause: error });
    }
    vectors[column] = builder.build();
  }
  return { length: end - start, vectors };
}

async function* streamBatches<Row extends object>(
  schema: Schema,
  needed: Needed,
  rows: Iterable<Row> | AsyncIterable<Row>,
  size: number,
  timeZone: TimeZone,
): AsyncGenerator<Batch, void, undefined> {
  const converters = schema.fields.map(({ type }) => cellConverter(type, timeZone));
  let part: Row[] = [];
  let offset = 0;
  const flush = (): Batch => {
    const readers = schema.fields.map(({ name }) => rowReader(part, name));
    const batch = buildBatch(schema, needed, converters, readers, 0, part.length, offset);
    offset += part.length;
    part = [];
    return batch;
  };
  for await (const row of rows) {
    if (part.push(row) === size) {
      yield flush();
    }
  }
  if (part.length > 0) {
    yield flush();
  }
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
