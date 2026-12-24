import { SqlError } from '../errors.ts';
import {
  type DataType,
  DOUBLE,
  INTEGER,
  intervalKind,
  isIntegral,
  isNumeric,
  sameType,
  sqlTypeName,
} from '../types/data-type.ts';
import { type Needed, union } from '../vector/batch.ts';
import {
  type Batch,
  type Cell,
  cellAt,
  NumberVector,
  takeRows,
  type Vector,
  VectorBuilder,
  vectorOf,
  wideCell,
} from '../vector/vector.ts';
import { type Aggregate, bindArguments, checkComparable } from './aggregates.ts';
import type { CallExpr, Expr, FrameBound, SortItem, WindowSpec } from './ast.ts';
import type { Binder } from './bind.ts';
import { canCast } from './cast.ts';
import { compareCells } from './compare.ts';
import {
  castTo,
  columnsOf,
  constantValue,
  type Expression,
  Literal,
  type Scope,
} from './expression.ts';
import { implicitCast } from './functions/library.ts';
import { Evaluation, materialize, Plan } from './plan.ts';
import { keyStarts, sortRows } from './sorting.ts';

/** The most rows that are gathered at once for frames that move at both ends. */
const CHUNK = 262_144;

export interface OrderKey {
  readonly expression: Expression;
  readonly descending: boolean;
  readonly nullsFirst: boolean;
}

/** One call of a function with an OVER clause and the column its results go to. */
export interface WindowColumn {
  readonly partition: readonly Expression[];
  readonly order: readonly OrderKey[];
  readonly compute: WindowKernel;
  /** Everything that `compute` reads. */
  readonly args: readonly Expression[];
  readonly type: DataType;
  /** Equal for calls with the same results. */
  readonly key: string;
  readonly column: number;
}

/** Computes the results for all rows, which are sorted by partition and order. */
type WindowKernel = (rows: SortedRows) => Vector;

/** Rows sorted by partition and order, with the limits of partitions and of equal rows. */
class SortedRows {
  readonly length: number;
  /** Where the partition of each row starts, and the row behind its end. */
  readonly start: Int32Array;
  readonly end: Int32Array;
  /** The same for the rows with equal order values. */
  readonly peerStart: Int32Array;
  readonly peerEnd: Int32Array;
  readonly #scope: Scope;
  readonly #rows: Int32Array;
  readonly #vectors = new Map<string, Vector>();

  constructor(scope: Scope, partition: readonly Expression[], order: readonly OrderKey[]) {
    this.#scope = scope;
    this.length = scope.length;
    const partitions = partition.map((expression) => scope.evaluate(expression));
    const orders = order.map(({ expression }) => scope.evaluate(expression));
    const keys = [
      ...partitions.map((vector) => ({ vector, descending: false, nullsFirst: true })),
      ...order.map((key, i) => ({ ...key, vector: orders[i] })),
    ];
    this.#rows = sortRows(keys, scope.length);
    const starts = keyStarts(partitions, this.#rows);
    const peers = keyStarts(orders, this.#rows);
    for (let i = 0; i < peers.length; i++) {
      peers[i] |= starts[i];
    }
    [this.start, this.end] = limits(starts);
    [this.peerStart, this.peerEnd] = limits(peers);
  }

  /** The values of an expression in the sorted order. */
  values(expression: Expression): Vector {
    let sorted = this.#vectors.get(expression.key);
    if (sorted === undefined) {
      sorted = takeRows(this.#scope.evaluate(expression), this.#rows);
      this.#vectors.set(expression.key, sorted);
    }
    return sorted;
  }

  /** Brings results back into the order of the input. */
  restore(results: Vector): Vector {
    const places = new Int32Array(this.length);
    for (let i = 0; i < this.length; i++) {
      places[this.#rows[i]] = i;
    }
    return takeRows(results, places);
  }
}

/** For every row the start of its run and the row behind it. */
function limits(starts: Uint8Array): [Int32Array, Int32Array] {
  const { length } = starts;
  const first = new Int32Array(length);
  const last = new Int32Array(length);
  for (let i = 0, start = 0; i < length; i++) {
    start = starts[i] === 1 ? i : start;
    first[i] = start;
  }
  for (let i = length - 1, end = length; i >= 0; i--) {
    last[i] = end;
    end = starts[i] === 1 ? i : end;
  }
  return [first, last];
}

/** Adds the results of window functions to the rows. */
class WindowPlan extends Plan {
  readonly #windows: readonly WindowColumn[];

  constructor(input: Plan, windows: readonly WindowColumn[], types: readonly DataType[]) {
    super([input], windows.flatMap(expressionsOf), types);
    this.#windows = windows;
  }

  needs(needed: Needed): readonly Needed[] {
    const own = new Set(this.#windows.map(({ column }) => column));
    const others = new Set([...needed].filter((column) => !own.has(column)));
    return [union(others, columnsOf(this.#windowsFor(needed).flatMap(expressionsOf)))];
  }

  #windowsFor(needed: Needed): WindowColumn[] {
    return this.#windows.filter(({ column }) => needed.has(column));
  }

  async *run(needed: Needed): AsyncGenerator<Batch, void, undefined> {
    const windows = this.#windowsFor(needed);
    const evaluation = new Evaluation(windows.flatMap(expressionsOf));
    const [columns] = this.needs(needed);
    const batch = await materialize(this.inputs[0], columns);
    if (batch.length === 0) {
      return;
    }
    const scope = await evaluation.open(batch);
    const sorted = new Map<string, SortedRows>();
    const vectors = batch.vectors.slice();
    for (const { partition, order, compute, column } of windows) {
      const key = `${partition.map((part) => part.key).join()}|${order.map(orderKey).join()}`;
      let rows = sorted.get(key);
      if (rows === undefined) {
        rows = new SortedRows(scope, partition, order);
        sorted.set(key, rows);
      }
      vectors[column] = rows.restore(compute(rows));
    }
    yield { length: batch.length, vectors };
  }
}

/** Computes window functions; those that read the results of others come in later steps. */
export function planWindows(
  input: Plan,
  windows: readonly WindowColumn[],
  types: readonly DataType[],
): Plan {
  const steps: WindowColumn[][] = [];
  const stepOf = new Map<number, number>();
  for (const window of windows) {
    const inner = [...columnsOf(expressionsOf(window))].map((column) => stepOf.get(column) ?? -1);
    const step = Math.max(-1, ...inner) + 1;
    stepOf.set(window.column, step);
    (steps[step] ??= []).push(window);
  }
  return steps.reduce((plan, step) => new WindowPlan(plan, step, types), input);
}

function expressionsOf({ partition, order, args }: WindowColumn): readonly Expression[] {
  return [...partition, ...order.map(({ expression }) => expression), ...args];
}

function orderKey({ expression, descending, nullsFirst }: OrderKey): string {
  return `${expression.key} ${descending} ${nullsFirst}`;
}

/** What a call with OVER does, before it has a column for its results. */
export type WindowCall = Omit<WindowColumn, 'column'>;

/** Resolves the aggregate of a call without its OVER clause. */
export type AggregateBinder = (call: CallExpr) => Aggregate | undefined;

/** Resolves the call of a function with an OVER clause. */
export function bindWindow(
  call: CallExpr,
  binder: Binder,
  windows: ReadonlyMap<string, WindowSpec>,
  bindAggregate: AggregateBinder,
): WindowCall {
  const spec = resolveSpec(call.over!, windows);
  if (call.distinct) {
    throw new SqlError(`DISTINCT is not possible in ${call.name} with OVER`);
  }
  if (call.filter) {
    throw new SqlError(`FILTER is not possible in ${call.name} with OVER`);
  }
  const partition = spec.partitionBy.map((expr) => binder.bind(expr));
  checkComparable('PARTITION BY', partition.map(({ type }) => type));
  const order = spec.orderBy.map((item) => bindOrder(item, binder));
  const args = bindArguments(call, binder);
  const kernel = kernelBinder(call.name)({ call, args, spec, order, binder, bindAggregate });
  const key = [
    call.name,
    call.ignoreNulls === true,
    kernel.key ?? '',
    kernel.args.map((arg) => arg.key).join(),
    partition.map((part) => part.key).join(),
    order.map(orderKey).join(),
  ].join('|');
  return { partition, order, ...kernel, key };
}

function kernelBinder(name: string): (context: CallContext) => BoundKernel {
  const ranking = RANKINGS.get(name);
  if (ranking) {
    return bindRanking(ranking);
  }
  return name === 'lead' || name === 'lag' ? bindShift : bindFramed;
}

interface CallContext {
  readonly call: CallExpr;
  readonly args: readonly Expression[];
  readonly spec: WindowSpec;
  readonly order: readonly OrderKey[];
  readonly binder: Binder;
  readonly bindAggregate: AggregateBinder;
}

interface BoundKernel {
  readonly args: readonly Expression[];
  readonly type: DataType;
  readonly compute: WindowKernel;
  /** What else tells this call from others with the same arguments, such as its frame. */
  readonly key?: string;
}

/** Fills in what a window takes over from the one that it names. */
export function resolveSpec(
  spec: WindowSpec,
  windows: ReadonlyMap<string, WindowSpec>,
  known: readonly string[] = [],
): WindowSpec {
  if (spec.name === undefined) {
    return spec;
  }
  const { name } = spec;
  if (known.includes(name)) {
    throw new SqlError(`The window ${name} is defined by itself`);
  }
  const base = windows.get(name);
  if (!base) {
    throw new SqlError(`There is no window named ${name}`);
  }
  const { partitionBy, orderBy, frame } = resolveSpec(base, windows, [...known, name]);
  return {
    partitionBy: spec.partitionBy.length > 0 ? spec.partitionBy : partitionBy,
    orderBy: spec.orderBy.length > 0 ? spec.orderBy : orderBy,
    frame: spec.frame ?? frame,
  };
}

function bindOrder({ expr, descending, nullsFirst }: SortItem, binder: Binder): OrderKey {
  const expression = binder.bind(expr);
  checkComparable('ORDER BY', [expression.type]);
  return { expression, descending, nullsFirst };
}

interface Ranking {
  readonly type: DataType;
  readonly takesBuckets?: boolean;
  /** The frame that may be given although it changes nothing. */
  readonly unit: 'rows' | 'range';
  readonly rank: (rows: SortedRows, buckets: number) => Float64Array;
}

const RANKINGS = new Map<string, Ranking>([
  ['row_number', { type: INTEGER, unit: 'rows', rank: rowNumbers }],
  ['rank', { type: INTEGER, unit: 'rows', rank: ranks }],
  ['dense_rank', { type: INTEGER, unit: 'rows', rank: denseRanks }],
  ['percent_rank', { type: DOUBLE, unit: 'rows', rank: percentRanks }],
  ['cume_dist', { type: DOUBLE, unit: 'range', rank: cumulativeShares }],
  ['ntile', { type: INTEGER, unit: 'rows', takesBuckets: true, rank: buckets }],
]);

/** The functions that only exist together with an OVER clause. */
export const WINDOW_ONLY: readonly string[] = [...RANKINGS.keys(), 'lead', 'lag', 'nth_value'];

/** Whether a function only exists together with an OVER clause; the name is in lower case. */
export function isWindowOnly(name: string): boolean {
  return WINDOW_ONLY.includes(name);
}

function bindRanking(ranking: Ranking): (context: CallContext) => BoundKernel {
  return ({ call: { name, args: given }, args, spec, order }) => {
    if (given.length > (ranking.takesBuckets ? 1 : 0)) {
      throw new SqlError(`${name} does not take ${given.length} arguments`);
    }
    checkOrder(name, order);
    checkFixedFrame(name, spec, ranking.unit);
    const count = args.length === 0 ? 1 : constantInteger(args[0], `The argument of ${name}`);
    if (count === null || count <= 0) {
      throw new SqlError(`The argument of ${name} must be above 0`);
    }
    const { type } = ranking;
    return {
      args: [],
      type,
      key: String(count),
      compute: (rows) => new NumberVector(type, ranking.rank(rows, count)),
    };
  };
}

function checkOrder(name: string, order: readonly OrderKey[]): void {
  if (order.length === 0) {
    throw new SqlError(`${name} needs a window with ORDER BY`);
  }
}

function checkFixedFrame(name: string, { frame }: WindowSpec, unit: 'rows' | 'range'): void {
  const isUsual =
    frame === undefined ||
    (frame.unit === unit &&
      frame.start.kind === 'unbounded preceding' &&
      frame.end.kind === 'current row');
  if (!isUsual) {
    throw new SqlError(`${name} does not take a window frame`);
  }
}

function constantInteger(arg: Expression, what: string): number | null {
  if (!arg.foldable || !(isIntegral(arg.type) || arg.type.name === 'null')) {
    throw new SqlError(`${what} must be a constant integer`);
  }
  const value = constantValue(arg);
  return value === null ? null : Number(value);
}

function rowNumbers({ length, start }: SortedRows): Float64Array {
  const result = new Float64Array(length);
  for (let i = 0; i < length; i++) {
    result[i] = i - start[i] + 1;
  }
  return result;
}

function ranks({ length, start, peerStart }: SortedRows): Float64Array {
  const result = new Float64Array(length);
  for (let i = 0; i < length; i++) {
    result[i] = peerStart[i] - start[i] + 1;
  }
  return result;
}

function denseRanks({ length, start, peerStart }: SortedRows): Float64Array {
  const result = new Float64Array(length);
  for (let i = 0; i < length; i++) {
    result[i] = start[i] === i ? 1 : result[i - 1] + (peerStart[i] === i ? 1 : 0);
  }
  return result;
}

function percentRanks(rows: SortedRows): Float64Array {
  const result = ranks(rows);
  for (let i = 0; i < rows.length; i++) {
    const size = rows.end[i] - rows.start[i];
    result[i] = size > 1 ? (result[i] - 1) / (size - 1) : 0;
  }
  return result;
}

function cumulativeShares({ length, start, end, peerEnd }: SortedRows): Float64Array {
  const result = new Float64Array(length);
  for (let i = 0; i < length; i++) {
    result[i] = (peerEnd[i] - start[i]) / (end[i] - start[i]);
  }
  return result;
}

/** The first buckets get one row more when the rows cannot be spread evenly. */
function buckets({ length, start, end }: SortedRows, count: number): Float64Array {
  const result = new Float64Array(length);
  for (let i = 0; i < length; i++) {
    const size = end[i] - start[i];
    const small = Math.floor(size / count);
    const larger = size % count;
    const at = i - start[i];
    const inLarger = larger * (small + 1);
    result[i] =
      at < inLarger
        ? Math.floor(at / (small + 1)) + 1
        : larger + Math.floor((at - inLarger) / small) + 1;
  }
  return result;
}

/** `lead` and `lag`: the value some rows further on or back. */
function bindShift({ call, args, spec, order, binder }: CallContext): BoundKernel {
  const { name } = call;
  if (args.length < 1 || args.length > 3) {
    throw new SqlError(`${name} does not take ${args.length} arguments`);
  }
  checkOrder(name, order);
  if (spec.frame) {
    throw new SqlError(`${name} does not take a window frame`);
  }
  const [value, distance = new Literal(INTEGER, 1), fallback] = args;
  const { type } = value;
  const integer = implicitCast(name, distance, INTEGER, 1, binder.zone);
  const offset = constantInteger(integer, `The offset of ${name}`) ?? 0;
  const steps = name === 'lead' ? offset : -offset;
  const other = fallback && implicitCast(name, fallback, type, 2, binder.zone);
  return {
    args: other ? [value, other] : [value],
    type,
    key: String(steps),
    compute: (rows) => {
      const values = rows.values(value);
      const places =
        call.ignoreNulls && steps !== 0
          ? shiftedKnown(rows, values, steps)
          : shifted(rows, steps);
      return other ? withDefault(values, places, rows.values(other)) : takeRows(values, places);
    },
  };
}

function shifted({ length, start, end }: SortedRows, steps: number): Int32Array {
  const places = new Int32Array(length);
  for (let i = 0; i < length; i++) {
    const place = i + steps;
    places[i] = place >= start[i] && place < end[i] ? place : -1;
  }
  return places;
}

/** Counts only rows whose value is not NULL. */
function shiftedKnown(rows: SortedRows, values: Vector, steps: number): Int32Array {
  const known = new KnownRows(values);
  const places = new Int32Array(rows.length);
  for (let i = 0; i < rows.length; i++) {
    const rank = steps > 0 ? known.before(i + 1) + steps - 1 : known.before(i) + steps;
    const place = known.at(rank);
    places[i] = place >= rows.start[i] && place < rows.end[i] ? place : -1;
  }
  return places;
}

function withDefault(values: Vector, places: Int32Array, defaults: Vector): Vector {
  const builder = new VectorBuilder(values.type, places.length);
  for (let i = 0; i < places.length; i++) {
    builder.append(places[i] < 0 ? cellAt(defaults, i) : cellAt(values, places[i]));
  }
  return builder.build();
}

/** The rows whose value is not NULL. */
class KnownRows {
  readonly #rows: Int32Array;
  /** The number of such rows before each row. */
  readonly #counts: Int32Array;

  constructor({ length, nulls }: Vector) {
    this.#rows = new Int32Array(length);
    this.#counts = new Int32Array(length + 1);
    let count = 0;
    for (let i = 0; i < length; i++) {
      this.#counts[i] = count;
      if (nulls === null || nulls[i] === 0) {
        this.#rows[count++] = i;
      }
    }
    this.#counts[length] = count;
  }

  before(row: number): number {
    return this.#counts[row];
  }

  /** The row at a position among the rows that are not NULL; -1 when there is none. */
  at(rank: number): number {
    return rank >= 0 && rank < this.before(this.#rows.length) ? this.#rows[rank] : -1;
  }
}

/** The rows that belong to the frame of each row: from `from` to before `to`. */
interface Frames {
  readonly from: Int32Array;
  readonly to: Int32Array;
}

/** An aggregate, or a function that picks a row, over the frame of each row. */
function bindFramed(context: CallContext): BoundKernel {
  const { call, args, bindAggregate } = context;
  const frame = bindFrame(context);
  const pick = PICKS.get(call.name);
  if (pick) {
    const { value, rank, skipsNulls } = pick(context);
    return {
      args: [value, ...frame.args],
      type: value.type,
      key: `${rank} ${skipsNulls} ${frame.key}`,
      compute: (rows) => pickRows(rows, frame.resolve(rows), value, rank, skipsNulls),
    };
  }
  const aggregate = bindAggregate({ ...call, over: undefined });
  if (!aggregate) {
    throw context.binder.unfitFunction(call.name);
  }
  if (UNORDERED.includes(call.name) && (context.order.length > 0 || context.spec.frame)) {
    throw new SqlError(`${call.name} does not take a window with ORDER BY or a frame`);
  }
  // Constant options, such as the percentage of a percentile, are not part of `aggregate.args`.
  return {
    args: [...aggregate.args, ...frame.args],
    type: aggregate.type,
    key: `${args.map((arg) => arg.key).join()} ${call.withinGroup?.descending} ${frame.key}`,
    compute: (rows) => aggregateFrames(rows, frame.resolve(rows), frame.shape, aggregate),
  };
}

/** Aggregates that sort the rows themselves. */
const UNORDERED = ['median', 'percentile_cont', 'percentile_disc'];

interface Pick {
  readonly value: Expression;
  /** The position in the frame, from 0; -1 for the last row. */
  readonly rank: number;
  readonly skipsNulls: boolean;
}

function pickEnd(rank: number): (context: CallContext) => Pick {
  return ({ call: { name, ignoreNulls }, args }) => {
    const [value, option] = args;
    if (args.length < 1 || args.length > 2) {
      throw new SqlError(`${name} does not take ${args.length} arguments`);
    }
    if (option && !(option instanceof Literal && typeof option.value === 'boolean')) {
      throw new SqlError(`The second argument of ${name} must be true or false`);
    }
    const skipsNulls = ignoreNulls === true || (option as Literal | undefined)?.value === true;
    return { value, rank, skipsNulls };
  };
}

const PICKS = new Map<string, (context: CallContext) => Pick>([
  ['first', pickEnd(0)],
  ['first_value', pickEnd(0)],
  ['any_value', pickEnd(0)],
  ['last', pickEnd(-1)],
  ['last_value', pickEnd(-1)],
  [
    'nth_value',
    ({ call, args, order, binder }) => {
      if (args.length !== 2) {
        throw new SqlError(`nth_value does not take ${args.length} arguments`);
      }
      checkOrder('nth_value', order);
      const integer = implicitCast('nth_value', args[1], INTEGER, 1, binder.zone);
      const position = constantInteger(integer, 'The position of nth_value');
      if (position === null || position <= 0) {
        throw new SqlError('The position of nth_value must be above 0');
      }
      return { value: args[0], rank: position - 1, skipsNulls: call.ignoreNulls === true };
    },
  ],
]);

function pickRows(
  rows: SortedRows,
  { from, to }: Frames,
  value: Expression,
  rank: number,
  skipsNulls: boolean,
): Vector {
  const values = rows.values(value);
  const known = skipsNulls && values.nulls !== null ? new KnownRows(values) : undefined;
  const places = new Int32Array(rows.length);
  for (let i = 0; i < rows.length; i++) {
    let place: number;
    if (known === undefined) {
      place = rank < 0 ? to[i] - 1 : from[i] + rank;
    } else {
      place = known.at(rank < 0 ? known.before(to[i]) - 1 : known.before(from[i]) + rank);
    }
    places[i] = place >= from[i] && place < to[i] ? place : -1;
  }
  return takeRows(values, places);
}

/** How the frame moves from one row of a partition to the next. */
type FrameShape = 'whole' | 'growing' | 'shrinking' | 'moving';

interface BoundFrame {
  readonly shape: FrameShape;
  /** What `resolve` reads. */
  readonly args: readonly Expression[];
  readonly key: string;
  readonly resolve: (rows: SortedRows) => Frames;
}

/** Finds one end of all frames. `stop` has the row behind the last one that each may reach. */
type RowLimit = (rows: SortedRows, stop: Int32Array) => Int32Array;

function bindFrame(context: CallContext): BoundFrame {
  const { spec, order } = context;
  const frame = spec.frame ?? {
    unit: 'range' as const,
    start: { kind: 'unbounded preceding' } as const,
    end: { kind: order.length === 0 ? 'unbounded following' : 'current row' } as const,
  };
  const { start, end, unit } = frame;
  if (start.kind === 'unbounded following' || end.kind === 'unbounded preceding') {
    throw new SqlError('The start of a window frame must be before its end');
  }
  const isWhole = start.kind === 'unbounded preceding' && end.kind === 'unbounded following';
  if (unit === 'range' && !isWhole && order.length === 0) {
    throw new SqlError('A window frame with RANGE needs ORDER BY');
  }
  const from = bindBound(start, unit, 'start', context);
  const to = bindBound(end, unit, 'end', context);
  checkBounds(from.offset, to.offset);
  return {
    shape: frameShape(start, end),
    args: [...from.args, ...to.args],
    key: `${unit} ${start.kind} ${from.offset?.key} ${end.kind} ${to.offset?.key}`,
    resolve: (rows) => {
      const last = to.limit(rows, rows.end);
      return closeFrames(from.limit(rows, last), last);
    },
  };
}

function frameShape(start: FrameBound, end: FrameBound): FrameShape {
  if (start.kind === 'unbounded preceding') {
    return end.kind === 'unbounded following' ? 'whole' : 'growing';
  }
  return end.kind === 'unbounded following' ? 'shrinking' : 'moving';
}

/** Gives frames that end before they start no rows. */
function closeFrames(from: Int32Array, to: Int32Array): Frames {
  const closed = new Int32Array(from.length);
  for (let i = 0; i < from.length; i++) {
    closed[i] = Math.max(from[i], to[i]);
  }
  return { from, to: closed };
}

interface BoundLimit {
  readonly offset?: Expression;
  readonly args: readonly Expression[];
  readonly limit: RowLimit;
}

function checkBounds(from: Expression | undefined, to: Expression | undefined): void {
  if (!from || !to) {
    return;
  }
  if (!sameType(from.type, to.type)) {
    throw new SqlError('Both ends of a window frame must have the same type');
  }
  const [low, high] = [constantValue(from), constantValue(to)];
  if (low !== null && high !== null && compareCells(low, high, from.type) > 0) {
    throw new SqlError('The start of a window frame must be before its end');
  }
}

function bindBound(
  bound: FrameBound,
  unit: 'rows' | 'range',
  side: 'start' | 'end',
  { order, binder }: CallContext,
): BoundLimit {
  switch (bound.kind) {
    case 'unbounded preceding':
      return { args: [], limit: (rows) => rows.start };
    case 'unbounded following':
      return { args: [], limit: (rows) => rows.end };
    case 'current row':
      if (unit === 'range') {
        return { args: [], limit: (rows) => (side === 'start' ? rows.peerStart : rows.peerEnd) };
      }
      return { args: [], limit: (rows) => rowLimit(rows, side === 'start' ? 0 : 1) };
  }
  const written = bound.offset!;
  const signed: Expr =
    bound.kind === 'preceding' ? { kind: 'unary', op: '-', operand: written } : written;
  const offset = binder.bind(signed);
  if (!offset.foldable) {
    throw new SqlError('The ends of a window frame must be constant');
  }
  if (unit === 'rows') {
    if (offset.type.name !== 'integer') {
      throw new SqlError(
        `The ends of a window frame with ROWS cannot be ${sqlTypeName(offset.type)}`,
      );
    }
    const rows = Number(constantValue(offset));
    const distance = side === 'start' ? rows : rows + 1;
    return { offset, args: [], limit: (sorted) => rowLimit(sorted, distance) };
  }
  return bindRangeBound(offset, side, order, binder);
}

/** The row some places away, kept within the partition. */
function rowLimit({ length, start, end }: SortedRows, distance: number): Int32Array {
  const result = new Int32Array(length);
  for (let i = 0; i < length; i++) {
    result[i] = Math.min(Math.max(i + distance, start[i]), end[i]);
  }
  return result;
}

function isRangeOffset(offset: DataType, ordered: DataType): boolean {
  switch (ordered.name) {
    case 'date':
      return (
        offset.name === 'integer' ||
        (offset.name === 'interval' && intervalKind(offset) === 'year-month')
      );
    case 'timestamp':
    case 'timestamp_ntz':
      return offset.name === 'interval';
    default:
      return (isNumeric(ordered) || ordered.name === 'interval') && sameType(offset, ordered);
  }
}

function bindRangeBound(
  given: Expression,
  side: 'start' | 'end',
  order: readonly OrderKey[],
  binder: Binder,
): BoundLimit {
  if (order.length !== 1) {
    throw new SqlError('A window frame with a RANGE offset needs exactly one ORDER BY expression');
  }
  const [key] = order;
  const { type } = key.expression;
  const isTemporal = ['date', 'timestamp', 'timestamp_ntz'].includes(type.name);
  const offset =
    !isTemporal && canCast(given.type, type) ? castTo(given, type, binder.zone) : given;
  if (!isRangeOffset(offset.type, type)) {
    throw new SqlError(
      `A window ordered by ${sqlTypeName(type)} cannot have offsets of ${sqlTypeName(given.type)}`,
    );
  }
  if (type.name === 'decimal') {
    const distance = constantValue(offset) as number | bigint | null;
    return {
      offset,
      args: [],
      limit: (rows, stop) => {
        const values = rows.values(key.expression);
        const bounds = decimalBounds(values, distance, key.descending);
        return rangeLimit(rows, values, bounds, key, side, stop);
      },
    };
  }
  const op = key.descending ? '-' : '+';
  const limit = binder.binary(op, key.expression, offset);
  return {
    offset,
    args: [limit],
    limit: (rows, stop) => {
      const bounds = rows.values(limit);
      const boundAt = (row: number) => cellAt(bounds, row);
      return rangeLimit(rows, rows.values(key.expression), boundAt, key, side, stop);
    },
  };
}

/** The limits around decimals, which may have more digits than the type of the decimals. */
function decimalBounds(
  values: Vector,
  distance: number | bigint | null,
  descending: boolean,
): (row: number) => Cell {
  if (distance === null) {
    return () => null;
  }
  const signed = descending ? -BigInt(distance) : BigInt(distance);
  return (row) => {
    const value = cellAt(values, row) as number | bigint | null;
    return value === null ? null : wideCell(BigInt(value) + signed);
  };
}

/** The first row whose value is not before the limit, or the first one behind it for an end. */
function rangeLimit(
  { length, start }: SortedRows,
  values: Vector,
  boundAt: (row: number) => Cell,
  { descending, nullsFirst }: OrderKey,
  side: 'start' | 'end',
  stop: Int32Array,
): Int32Array {
  const result = new Int32Array(length);
  const { type } = values;
  const compare = (a: Cell, b: Cell): number => {
    if (a === null || b === null) {
      return a === b ? 0 : (a === null) === nullsFirst ? -1 : 1;
    }
    return descending ? compareCells(b, a, type) : compareCells(a, b, type);
  };
  const last = side === 'start' ? -1 : 0;
  for (let i = 0, at = 0; i < length; i++) {
    at = Math.max(at, start[i]);
    const bound = boundAt(i);
    while (at < stop[i] && compare(cellAt(values, at), bound) <= last) {
      at++;
    }
    result[i] = at;
  }
  return result;
}

function aggregateFrames(
  rows: SortedRows,
  frames: Frames,
  shape: FrameShape,
  aggregate: Aggregate,
): Vector {
  const args = aggregate.args.map((arg) => rows.values(arg));
  if (shape === 'whole') {
    const [partitions, count] = partitionNumbers(rows);
    const accumulator = aggregate.create();
    accumulator.reserve(count);
    accumulator.add(args, partitions, 0, rows.length);
    return takeRows(accumulator.results(count), partitions);
  }
  if (shape === 'growing') {
    return aggregateGrowing(rows, frames, aggregate, args);
  }
  return shape === 'shrinking' && aggregate.create().isOrderFree
    ? aggregateShrinking(rows, frames, aggregate, args)
    : aggregateMoving(rows, frames, aggregate, args);
}

/** The number of the partition of every row, from 0, and the number of partitions. */
function partitionNumbers({ length, start }: SortedRows): [Int32Array, number] {
  const numbers = new Int32Array(length);
  let count = 0;
  for (let i = 0; i < length; i++) {
    count += start[i] === i ? 1 : 0;
    numbers[i] = count - 1;
  }
  return [numbers, count];
}

/** Frames that start with the partition only have to take in more rows. */
function aggregateGrowing(
  rows: SortedRows,
  { to }: Frames,
  aggregate: Aggregate,
  args: readonly Vector[],
): Vector {
  const [partitions, count] = partitionNumbers(rows);
  const accumulator = aggregate.create();
  accumulator.reserve(count);
  const builder = new VectorBuilder(aggregate.type, rows.length);
  let value: Cell = null;
  for (let i = 0, end = -1; i < rows.length; i++) {
    const isFirst = rows.start[i] === i;
    if (isFirst || to[i] > end) {
      const added = isFirst ? i : end;
      if (to[i] > added) {
        accumulator.add(args, partitions, added, to[i]);
      }
      value = accumulator.value(partitions[i]);
      end = to[i];
    }
    builder.append(value);
  }
  return builder.build();
}

/** The same from the last row to the first for frames that end with the partition. */
function aggregateShrinking(
  rows: SortedRows,
  { from }: Frames,
  aggregate: Aggregate,
  args: readonly Vector[],
): Vector {
  const [partitions, count] = partitionNumbers(rows);
  const accumulator = aggregate.create();
  accumulator.reserve(count);
  const cells = new Array<Cell>(rows.length);
  let value: Cell = null;
  for (let i = rows.length - 1, start = 0; i >= 0; i--) {
    const isLast = rows.end[i] === i + 1;
    if (isLast || from[i] < start) {
      accumulator.add(args, partitions, from[i], isLast ? rows.end[i] : start);
      value = accumulator.value(partitions[i]);
      start = from[i];
    }
    cells[i] = value;
  }
  return vectorOf(aggregate.type, cells);
}

/** Computes every frame on its own, many frames at a time. */
function aggregateMoving(
  { length }: SortedRows,
  { from, to }: Frames,
  aggregate: Aggregate,
  args: readonly Vector[],
): Vector {
  const builder = new VectorBuilder(aggregate.type, length);
  for (let start = 0; start < length; ) {
    let end = start;
    let size = 0;
    while (end < length && (end === start || size + to[end] - from[end] <= CHUNK)) {
      size += to[end] - from[end];
      end++;
    }
    const members = new Int32Array(size);
    const frames = new Int32Array(size);
    for (let i = start, at = 0; i < end; i++) {
      for (let row = from[i]; row < to[i]; row++) {
        members[at] = row;
        frames[at++] = i - start;
      }
    }
    const accumulator = aggregate.create();
    accumulator.reserve(end - start);
    accumulator.add(args.map((arg) => takeRows(arg, members)), frames, 0, size);
    for (let frame = 0; frame < end - start; frame++) {
      builder.append(accumulator.value(frame));
    }
    start = end;
  }
  return builder.build();
}
