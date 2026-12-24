import type { Dataset } from '../data/dataset.ts';
import { Grouper } from '../data/grouping.ts';
import type { DataType } from '../types/data-type.ts';
import { allOf, joinBatches, type Needed, sliceBatch, takeBatch, union } from '../vector/batch.ts';
import {
  type Batch,
  type Cell,
  cellAt,
  NumberVector,
  type Vector,
  vectorOf,
} from '../vector/vector.ts';
import {
  columnsOf,
  countSelected,
  Expression,
  Literal,
  Scope,
  selectedRows,
  selection,
  visit,
} from './expression.ts';
import { evaluateFor } from './lazy.ts';
import { sortRows } from './sorting.ts';

/**
 * One step of a query. Its batches have a vector for every needed column; the places of all other
 * columns may be empty.
 */
export abstract class Plan {
  /** The steps this one reads from. */
  readonly inputs: Plan[];
  /** What this step evaluates for the rows of its inputs. */
  readonly expressions: readonly Expression[];
  /** The type of every column that a batch can have. */
  readonly types: readonly DataType[];

  constructor(
    inputs: readonly Plan[],
    expressions: readonly Expression[],
    types: readonly DataType[],
  ) {
    this.inputs = [...inputs];
    this.expressions = expressions;
    this.types = types;
  }

  /** The columns that this step asks every input for. */
  abstract needs(needed: Needed): readonly Needed[];

  /** Runs the step from the start; it can run any number of times. */
  abstract run(needed: Needed): AsyncGenerator<Batch, void, undefined>;

  /**
   * Tells all steps below, before anything runs, for which columns they will be asked and by how
   * many readers.
   */
  announce(needed: Needed, readers = 1): void {
    for (const [i, columns] of this.needs(needed).entries()) {
      this.inputs[i].announce(columns, readers);
    }
    for (const query of queriesOf(this.expressions)) {
      query.announce(readers);
    }
  }
}

/** An expression whose values come from a query that has to run before. */
export abstract class QueryExpression extends Expression {
  /** Finds the values for a batch and gives them to its scope. */
  abstract prepare(scope: Scope): Promise<void>;

  /** Does for the steps of the query what the same method of a step does for its inputs. */
  abstract announce(readers: number): void;

  override get foldable(): boolean {
    return false;
  }
}

function queriesOf(expressions: readonly Expression[]): Set<QueryExpression> {
  const queries = new Set<QueryExpression>();
  for (const expression of expressions) {
    visit(expression, (part) => {
      if (part instanceof QueryExpression) {
        queries.add(part);
      }
    });
  }
  return queries;
}

/** Expressions that are evaluated together, with what they read. */
export class Evaluation {
  readonly columns: Needed;
  readonly #queries: ReadonlySet<QueryExpression>;

  constructor(expressions: readonly Expression[]) {
    this.columns = columnsOf(expressions);
    this.#queries = queriesOf(expressions);
  }

  /** Starts the evaluation of a batch. */
  open(batch: Batch): Promise<Scope> {
    return this.prepare(new Scope(batch, this));
  }

  /** Runs the queries inside the expressions, so that they can be evaluated in a scope. */
  async prepare(scope: Scope): Promise<Scope> {
    for (const query of this.#queries) {
      await query.prepare(scope);
    }
    return scope;
  }
}

/** Runs a step and puts its rows into one batch. */
export async function materialize(plan: Plan, needed: Needed): Promise<Batch> {
  return joinBatches(await collect(plan, needed), plan.types, needed);
}

/** The rows of a table. */
export class ScanPlan extends Plan {
  readonly #dataset: Dataset<any>;

  constructor(dataset: Dataset<any>, types: readonly DataType[]) {
    super([], [], types);
    this.#dataset = dataset;
  }

  needs(): readonly Needed[] {
    return [];
  }

  run(needed: Needed): AsyncGenerator<Batch, void, undefined> {
    return this.#dataset.batches(needed);
  }
}

function place(batch: Batch, start: number): Batch {
  if (start === 0) {
    return batch;
  }
  const vectors: Vector[] = [];
  batch.vectors.forEach((vector, i) => {
    vectors[start + i] = vector;
  });
  return { length: batch.length, vectors };
}

/** Moves the columns of another step so that they are from `start` on. */
export class PlacePlan extends Plan {
  readonly #start: number;

  constructor(input: Plan, start: number, types: readonly DataType[]) {
    super([input], [], types);
    this.#start = start;
  }

  needs(needed: Needed): readonly Needed[] {
    const inner = new Set<number>();
    for (const column of needed) {
      if (column >= this.#start && column - this.#start < this.inputs[0].types.length) {
        inner.add(column - this.#start);
      }
    }
    return [inner];
  }

  async *run(needed: Needed): AsyncGenerator<Batch, void, undefined> {
    const [columns] = this.needs(needed);
    for await (const batch of this.inputs[0].run(columns)) {
      yield place(batch, this.#start);
    }
  }
}

/** Rows that are written out, as in `VALUES`. One row without columns stands for no table. */
export class ValuesPlan extends Plan {
  readonly #rows: readonly (readonly Expression[])[];

  constructor(rows: readonly (readonly Expression[])[], types: readonly DataType[]) {
    super([], rows.flat(), types);
    this.#rows = rows;
  }

  needs(): readonly Needed[] {
    return [];
  }

  async *run(): AsyncGenerator<Batch, void, undefined> {
    const scope = await new Evaluation(this.expressions).open({ length: 1, vectors: [] });
    const columns = this.types.map((): Cell[] => []);
    for (const row of this.#rows) {
      for (const [c, value] of row.entries()) {
        columns[c].push(value instanceof Literal ? value.value : cellAt(scope.evaluate(value), 0));
      }
    }
    const vectors = columns.map((cells, c) => vectorOf(this.types[c], cells));
    yield { length: this.#rows.length, vectors };
  }
}

/** Splits a list into the items that pass a test and all others. */
export function partition<T>(items: readonly T[], test: (item: T) => boolean): [T[], T[]] {
  const [yes, no]: [T[], T[]] = [[], []];
  for (const item of items) {
    (test(item) ? yes : no).push(item);
  }
  return [yes, no];
}

/** Keeps the rows for which all conditions are true. */
export class FilterPlan extends Plan {
  constructor(input: Plan, conditions: readonly Expression[]) {
    super([input], conditions, input.types);
  }

  needs(needed: Needed): readonly Needed[] {
    return [union(needed, columnsOf(this.expressions))];
  }

  async *run(needed: Needed): AsyncGenerator<Batch, void, undefined> {
    const conditions = new Evaluation(this.expressions);
    const [columns] = this.needs(needed);
    for await (const batch of this.inputs[0].run(columns)) {
      const scope = await conditions.open(batch);
      const kept = filterRows(scope, this.expressions);
      if (kept === undefined) {
        yield batch;
      } else if (kept.length > 0) {
        yield takeBatch(batch, kept, needed);
      }
    }
  }
}

/**
 * The rows for which all conditions are true; undefined for all rows. A condition may fail for
 * rows that do not meet those before it.
 */
export function filterRows(
  scope: Scope,
  conditions: readonly Expression[],
): Int32Array | undefined {
  let selected: Uint8Array | undefined;
  const failed = new Set<Expression>();
  for (const condition of conditions) {
    const needed = () => selected ?? new Uint8Array(scope.length).fill(1);
    const next = selection(evaluateFor(scope, condition, needed, failed));
    selected = selected === undefined ? next : intersect(selected, next);
  }
  if (selected === undefined || countSelected(selected) === scope.length) {
    return undefined;
  }
  return selectedRows(selected);
}

function intersect(a: Uint8Array, b: Uint8Array): Uint8Array {
  const both = new Uint8Array(a.length);
  for (let i = 0; i < a.length; i++) {
    both[i] = a[i] & b[i];
  }
  return both;
}

/** Computes one column per expression. */
export class ProjectPlan extends Plan {
  constructor(input: Plan, expressions: readonly Expression[]) {
    super(
      [input],
      expressions,
      expressions.map((expression) => expression.type),
    );
  }

  needs(needed: Needed): readonly Needed[] {
    return [columnsOf(this.expressions.filter((_, column) => needed.has(column)))];
  }

  async *run(needed: Needed): AsyncGenerator<Batch, void, undefined> {
    const columns = [...needed].filter((column) => column < this.expressions.length);
    const evaluation = new Evaluation(columns.map((column) => this.expressions[column]));
    for await (const batch of this.inputs[0].run(evaluation.columns)) {
      const scope = await evaluation.open(batch);
      const vectors: Vector[] = [];
      for (const column of columns) {
        vectors[column] = scope.evaluate(this.expressions[column]);
      }
      yield { length: batch.length, vectors };
    }
  }
}

/** Leaves out rows that are equal to an earlier one. */
export class DistinctPlan extends Plan {
  constructor(input: Plan) {
    super([input], [], input.types);
  }

  needs(): readonly Needed[] {
    return [allOf(this.types)];
  }

  async *run(needed: Needed): AsyncGenerator<Batch, void, undefined> {
    const grouper = new Grouper(this.types);
    for await (const batch of this.inputs[0].run(allOf(this.types))) {
      const rows = newRows(grouper, batch.vectors, batch.length);
      if (rows.length > 0) {
        const { length, vectors } =
          rows.length === batch.length ? batch : takeBatch(batch, rows, needed);
        yield { length, vectors: vectors.map(withoutNegativeZeros) };
      }
    }
  }
}

/** The first row of every group that is new to a grouper. */
function newRows(grouper: Grouper, vectors: readonly Vector[], length: number): Int32Array {
  let known = grouper.size;
  const groups = grouper.add(vectors, length);
  const rows = new Int32Array(grouper.size - known);
  for (let i = 0, at = 0; at < rows.length; i++) {
    if (groups[i] === known) {
      rows[at++] = i;
      known++;
    }
  }
  return rows;
}

/** Leaves out rows that are the same as others in the given columns, which are all that is left. */
export function distinctRows(batch: Batch, types: readonly DataType[], columns: Needed): Batch {
  const read = [...columns];
  if (read.length === 0 || !read.every((column) => isExact(types[column]))) {
    return batch;
  }
  const grouper = new Grouper(read.map((column) => types[column]));
  const rows = newRows(grouper, read.map((column) => batch.vectors[column]), batch.length);
  return rows.length === batch.length ? batch : takeBatch(batch, rows, columns);
}

/** Whether equal values cannot be told apart, as is possible for 0 and -0. */
function isExact(type: DataType): boolean {
  switch (type.name) {
    case 'float':
    case 'double':
    case 'map':
      return false;
    case 'array':
      return isExact(type.element);
    case 'struct':
      return type.fields.every((field) => isExact(field.type));
    default:
      return true;
  }
}

/** Equal values become the same value, as in the keys of a GROUP BY. */
function withoutNegativeZeros(vector: Vector): Vector {
  const { type } = vector;
  if (vector.kind !== 'number' || (type.name !== 'double' && type.name !== 'float')) {
    return vector;
  }
  const values = vector.values.map((value) => value + 0);
  return new NumberVector(type, values, vector.nulls, vector.length);
}

export interface ColumnOrder {
  readonly column: number;
  readonly descending: boolean;
  readonly nullsFirst: boolean;
}

/** Sorts all rows and keeps the first ones. */
export class SortPlan extends Plan {
  readonly #order: readonly ColumnOrder[];
  readonly #limit: number;

  constructor(input: Plan, order: readonly ColumnOrder[], limit = Number.POSITIVE_INFINITY) {
    super([input], [], input.types);
    this.#order = order;
    this.#limit = limit;
  }

  needs(needed: Needed): readonly Needed[] {
    return [union(needed, new Set(this.#order.map(({ column }) => column)))];
  }

  async *run(needed: Needed): AsyncGenerator<Batch, void, undefined> {
    const [columns] = this.needs(needed);
    const batch = await materialize(this.inputs[0], columns);
    const order = this.#order.map(({ column, ...rest }) => ({
      ...rest,
      vector: batch.vectors[column],
    }));
    const rows = sortRows(order, batch.length);
    yield takeBatch(batch, rows.length > this.#limit ? rows.slice(0, this.#limit) : rows, needed);
  }
}

/** Skips some rows and stops after some more. */
export class LimitPlan extends Plan {
  readonly #offset: number;
  readonly #end: number;

  constructor(input: Plan, limit: number, offset: number) {
    super([input], [], input.types);
    this.#offset = offset;
    this.#end = offset + limit;
  }

  needs(needed: Needed): readonly Needed[] {
    return [needed];
  }

  async *run(needed: Needed): AsyncGenerator<Batch, void, undefined> {
    let start = 0;
    if (this.#end <= this.#offset) {
      return;
    }
    for await (const batch of this.inputs[0].run(needed)) {
      const [from, to] = [this.#offset - start, this.#end - start];
      if (from < batch.length) {
        yield sliceBatch(batch, Math.max(from, 0), to);
      }
      start += batch.length;
      if (start >= this.#end) {
        return;
      }
    }
  }
}

/** The rows of several steps with the same columns. */
export class UnionPlan extends Plan {
  constructor(inputs: readonly Plan[]) {
    super(inputs, [], inputs[0].types);
  }

  needs(needed: Needed): readonly Needed[] {
    return this.inputs.map(() => needed);
  }

  async *run(needed: Needed): AsyncGenerator<Batch, void, undefined> {
    for (const input of this.inputs) {
      yield* input.run(needed);
    }
  }
}

/** `EXCEPT` and `INTERSECT`, which compare whole rows. */
export class SetPlan extends Plan {
  readonly #op: 'except' | 'intersect';
  readonly #isAll: boolean;

  constructor(op: 'except' | 'intersect', isAll: boolean, left: Plan, right: Plan) {
    super([left, right], [], left.types);
    this.#op = op;
    this.#isAll = isAll;
  }

  needs(): readonly Needed[] {
    return this.inputs.map(() => allOf(this.types));
  }

  async *run(): AsyncGenerator<Batch, void, undefined> {
    const grouper = new Grouper(this.types);
    const left = await this.#count(this.inputs[0], grouper);
    const right = await this.#count(this.inputs[1], grouper);
    const rows: number[] = [];
    for (let group = 0; group < left.length; group++) {
      for (let n = this.#times(left[group], right[group]); n > 0; n--) {
        rows.push(group);
      }
    }
    const batch = { length: grouper.size, vectors: grouper.keys() };
    yield takeBatch(batch, Int32Array.from(rows), allOf(this.types));
  }

  async #count(input: Plan, grouper: Grouper): Promise<Float64Array> {
    const parts: Int32Array[] = [];
    for await (const batch of input.run(allOf(this.types))) {
      parts.push(grouper.add(batch.vectors, batch.length));
    }
    const counts = new Float64Array(grouper.size);
    for (const groups of parts) {
      for (const group of groups) {
        counts[group]++;
      }
    }
    return counts;
  }

  #times(left: number, right: number): number {
    if (this.#op === 'intersect') {
      return this.#isAll ? Math.min(left, right) : Math.min(left, right, 1);
    }
    if (this.#isAll) {
      return left - right;
    }
    return left > 0 && right === 0 ? 1 : 0;
  }
}

/** Runs a step once and keeps its rows, for a reader that always asks for the same columns. */
export class CachedPlan extends Plan {
  #batches: Promise<Batch[]> | undefined;

  constructor(input: Plan) {
    super([input], [], input.types);
  }

  needs(needed: Needed): readonly Needed[] {
    return [needed];
  }

  async *run(needed: Needed): AsyncGenerator<Batch, void, undefined> {
    this.#batches ??= collect(this.inputs[0], needed);
    yield* await this.#batches;
  }
}

/** Runs a step once for everybody who reads it. */
export class SharedPlan extends Plan {
  #batches: Promise<Batch[]> | undefined;
  /** How many readers there are; for a single one there is no need to keep the rows. */
  #readers = 0;
  /** What all readers together ask for. */
  #columns: Needed = new Set();

  constructor(input: Plan) {
    super([input], [], input.types);
  }

  needs(needed: Needed): readonly Needed[] {
    return [union(this.#columns, needed)];
  }

  override announce(needed: Needed, readers = 1): void {
    const isKnown = this.#readers > 0;
    const [columns] = this.needs(needed);
    if (!isKnown || columns.size > this.#columns.size) {
      this.#columns = columns;
      this.inputs[0].announce(columns, isKnown ? 0 : 1);
    }
    this.#readers += readers;
  }

  async *run(needed: Needed): AsyncGenerator<Batch, void, undefined> {
    if (this.#readers === 1) {
      yield* this.inputs[0].run(needed);
      return;
    }
    this.#batches ??= collect(this.inputs[0], this.#columns);
    yield* await this.#batches;
  }
}

async function collect(plan: Plan, needed: Needed): Promise<Batch[]> {
  const batches: Batch[] = [];
  for await (const batch of plan.run(needed)) {
    batches.push(batch);
  }
  return batches;
}

/** A step without rows. */
export class EmptyPlan extends Plan {
  constructor(types: readonly DataType[]) {
    super([], [], types);
  }

  needs(): readonly Needed[] {
    return [];
  }

  async *run(): AsyncGenerator<Batch, void, undefined> {}
}
