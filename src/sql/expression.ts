import { depthError } from '../errors.ts';
import { BOOLEAN, type DataType, isIntegral, sameType, sqlTypeName } from '../types/data-type.ts';
import {
  type Batch,
  BooleanVector,
  type Cell,
  cellAt,
  constantVector,
  type Nulls,
  takeRows,
  type Vector,
  VectorBuilder,
} from '../vector/vector.ts';
import { castVector } from './cast.ts';
import { cellKey } from './compare.ts';
import type { TimeZone } from './datetime.ts';

/** The pass of scopes that do not name one: all of them together count as a single pass. */
const ANY_PASS = {};

/** One batch under evaluation. Equal expressions are computed once. */
export class Scope {
  readonly batch: Batch;
  readonly length: number;
  /** Stands for the pass over the data that the batch belongs to. */
  readonly pass: object;
  readonly #results = new Map<string, Vector>();
  readonly #memos = new Map<string, unknown>();
  /** Values that do not follow from the batch, by the keys of their expressions. */
  readonly #given = new Map<string, Vector>();

  constructor(batch: Batch, pass: object = ANY_PASS) {
    this.batch = batch;
    this.length = batch.length;
    this.pass = pass;
  }

  /** Sets the values of an expression that cannot be computed from the batch. */
  give(key: string, values: Vector): void {
    this.#given.set(key, values);
    this.#results.set(key, values);
  }

  isGiven(key: string): boolean {
    return this.#given.has(key);
  }

  evaluate(expression: Expression): Vector {
    if (expression instanceof ColumnReference) {
      return this.batch.vectors[expression.index];
    }
    let result = this.#results.get(expression.key);
    if (result === undefined) {
      try {
        result = expression.compute(this);
      } catch (error) {
        throw depthError(error);
      }
      this.#results.set(expression.key, result);
    }
    return result;
  }

  /** A scope with some rows of this one. */
  select(rows: ArrayLike<number>): Scope {
    const vectors = this.batch.vectors.map((vector) => vector && takeRows(vector, rows));
    const selected = new Scope({ length: rows.length, vectors }, this.pass);
    for (const [key, values] of this.#given) {
      selected.give(key, takeRows(values, rows));
    }
    return selected;
  }

  /** Keeps anything else that several users of the batch need. */
  memo<T>(key: string, compute: () => T): T {
    let result = this.#memos.get(key) as T | undefined;
    if (result === undefined) {
      result = compute();
      this.#memos.set(key, result);
    }
    return result;
  }
}

/** An expression whose columns and types are known. */
export abstract class Expression {
  abstract readonly type: DataType;
  abstract readonly children: readonly Expression[];
  /** Equal for expressions that always give the same result. */
  abstract readonly key: string;

  /** Whether the value is the same for every row. */
  get foldable(): boolean {
    return this.children.length > 0 && this.children.every((child) => child.foldable);
  }

  /** Computes the values of a batch. Callers use {@link Scope.evaluate}, which keeps results. */
  abstract compute(scope: Scope): Vector;
}

/** A column of the input. */
export class ColumnReference extends Expression {
  readonly type: DataType;
  readonly children: readonly Expression[] = [];
  readonly key: string;
  readonly index: number;
  readonly name: string;

  constructor(index: number, name: string, type: DataType) {
    super();
    this.index = index;
    this.name = name;
    this.type = type;
    this.key = `#${index}`;
  }

  override get foldable(): boolean {
    return false;
  }

  compute(scope: Scope): Vector {
    return scope.batch.vectors[this.index];
  }
}

/** A value that is the same for every row. */
export class Literal extends Expression {
  readonly type: DataType;
  readonly children: readonly Expression[] = [];
  readonly key: string;
  readonly value: Cell;
  /** Whether the value was written as it is, not computed from other constants. */
  readonly isWritten: boolean;

  constructor(type: DataType, value: Cell, isWritten = false) {
    super();
    this.isWritten = isWritten;
    this.type = type;
    this.value = value;
    const key = Object.is(value, -0) ? '-0' : cellKey(value);
    this.key = `${sqlTypeName(type)}'${typeof key === 'string' ? `${key.length}:${key}` : String(key)}'`;
  }

  override get foldable(): boolean {
    return true;
  }

  compute(scope: Scope): Vector {
    return constantVector(this.type, this.value, scope.length);
  }
}

/** A value converted to another type. */
export class CastExpression extends Expression {
  readonly type: DataType;
  readonly children: readonly Expression[];
  readonly key: string;
  readonly #zone: TimeZone;

  constructor(child: Expression, type: DataType, zone: TimeZone) {
    super();
    this.type = type;
    this.children = [child];
    this.#zone = zone;
    this.key = `cast(${child.key} as ${sqlTypeName(type)})`;
  }

  compute(scope: Scope): Vector {
    return castVector(scope.evaluate(this.children[0]), this.type, this.#zone);
  }
}

/** Computes a result from whole vectors, given in the order of the arguments. */
export type VectorKernel = (args: readonly Vector[], length: number, type: DataType) => Vector;

/** Operators that give the same result when their sides change places. */
const COMMUTATIVE = new Set(['+', '*', '=', '!=', '<=>', 'and', 'or', '&', '|', '^']);
const MIRRORED: Readonly<Record<string, string>> = { '>': '<', '>=': '<=' };

/** The same for `a + b` and `b + a` as well as for `a < b` and `b > a`. */
function keyOf(name: string, children: readonly Expression[]): string {
  const keys = children.map((child) => child.key);
  if (COMMUTATIVE.has(name)) {
    keys.sort();
  }
  const mirrored = Object.hasOwn(MIRRORED, name) ? MIRRORED[name] : undefined;
  return `${mirrored ?? name}(${(mirrored ? keys.reverse() : keys).join(',')})`;
}

/** An expression backed by a function over vectors. */
export class VectorExpression extends Expression {
  readonly name: string;
  readonly type: DataType;
  readonly children: readonly Expression[];
  readonly key: string;
  readonly #kernel: VectorKernel;

  constructor(name: string, children: readonly Expression[], type: DataType, kernel: VectorKernel) {
    super();
    this.name = name;
    this.type = type;
    this.children = children;
    this.key = keyOf(name, children);
    this.#kernel = kernel;
  }

  compute(scope: Scope): Vector {
    return this.#kernel(
      this.children.map((child) => scope.evaluate(child)),
      scope.length,
      this.type,
    );
  }
}

/** Computes one value from the values of one row. */
export type RowKernel = (...cells: any[]) => Cell;

/** How a function is computed that takes one row at a time. */
export interface RowOptions {
  /** Call the function for NULL arguments too; without it any NULL gives NULL. */
  readonly acceptsNull?: boolean;
}

/** An expression backed by a function that is called for every row. */
export class RowExpression extends Expression {
  readonly type: DataType;
  readonly children: readonly Expression[];
  readonly key: string;
  readonly #kernel: RowKernel;
  readonly #options: RowOptions;

  constructor(
    name: string,
    children: readonly Expression[],
    type: DataType,
    kernel: RowKernel,
    options: RowOptions = {},
  ) {
    super();
    this.type = type;
    this.children = children;
    this.key = keyOf(name, children);
    this.#kernel = kernel;
    this.#options = options;
  }

  override get foldable(): boolean {
    return this.children.every((child) => child.foldable);
  }

  /** The function to call for the rows of a scope. */
  protected kernelFor(_scope: Scope): RowKernel {
    return this.#kernel;
  }

  compute(scope: Scope): Vector {
    const { length } = scope;
    const kernel = this.kernelFor(scope);
    const acceptsNull = this.#options.acceptsNull === true;
    const builder = new VectorBuilder(this.type, length);
    const count = this.children.length;
    // Constant arguments are read once instead of being spread over a vector.
    const constants = this.children.map((child) => (child instanceof Literal ? child.value : null));
    const vectors = this.children.map((child) =>
      child instanceof Literal ? null : scope.evaluate(child),
    );
    if (!acceptsNull && this.children.some((c) => c instanceof Literal && c.value === null)) {
      return constantVector(this.type, null, length);
    }
    if (count === 1 && vectors[0] !== null) {
      const vector = vectors[0];
      for (let i = 0; i < length; i++) {
        const cell = cellAt(vector, i);
        builder.append(cell === null && !acceptsNull ? null : kernel(cell));
      }
      return builder.build();
    }
    const cells = new Array<Cell>(count);
    for (let i = 0; i < length; i++) {
      let hasNull = false;
      for (let c = 0; c < count; c++) {
        const vector = vectors[c];
        const cell = vector === null ? constants[c] : cellAt(vector, i);
        cells[c] = cell;
        hasNull ||= cell === null;
      }
      builder.append(hasNull && !acceptsNull ? null : kernel(...cells));
    }
    return builder.build();
  }
}

let volatileCount = 0;

/**
 * An expression that gives another value for every row, such as `rand()`. Each pass over the data
 * starts with a new function, so that the same seed gives the same values again.
 */
export class VolatileExpression extends RowExpression {
  readonly #start: () => RowKernel;
  readonly #kernels = new WeakMap<object, RowKernel>();

  constructor(
    name: string,
    children: readonly Expression[],
    type: DataType,
    start: () => RowKernel,
  ) {
    super(`${name}@${++volatileCount}`, children, type, start());
    this.#start = start;
  }

  override get foldable(): boolean {
    return false;
  }

  protected override kernelFor({ pass }: Scope): RowKernel {
    let kernel = this.#kernels.get(pass);
    if (kernel === undefined) {
      kernel = this.#start();
      this.#kernels.set(pass, kernel);
    }
    return kernel;
  }
}

const ONE_ROW: Batch = { length: 1, vectors: [] };

/** The value of an expression that does not depend on any column. */
export function constantValue(expression: Expression): Cell {
  if (expression instanceof Literal) {
    return expression.value;
  }
  return cellAt(new Scope(ONE_ROW).evaluate(expression), 0);
}

/** Replaces an expression without columns by its value. */
export function fold(expression: Expression): Expression {
  if (expression instanceof Literal || !expression.foldable) {
    return expression;
  }
  try {
    return new Literal(expression.type, constantValue(expression));
  } catch {
    // The error shows when the expression runs, and then only if there are rows.
    return expression;
  }
}

/** Converts an expression to a type, unless it has that type already. */
export function castTo(expression: Expression, type: DataType, zone: TimeZone): Expression {
  if (sameType(expression.type, type)) {
    return expression;
  }
  if (expression instanceof Literal && expression.value === null) {
    return new Literal(type, null);
  }
  if (type.name === 'double' && expression instanceof CastExpression) {
    // Spark leaves out a cast to float between an integer and a double.
    const [inner] = expression.children;
    if (expression.type.name === 'float' && isIntegral(inner.type)) {
      return castTo(inner, type, zone);
    }
  }
  return fold(new CastExpression(expression, type, zone));
}

/** The rows for which a condition is true, as one byte per row. */
export function selection(condition: Vector): Uint8Array {
  const { values, nulls, length } = condition as BooleanVector;
  if (nulls === null) {
    return values;
  }
  const selected = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    selected[i] = values[i] & (nulls[i] ^ 1);
  }
  return selected;
}

/** The number of rows that are marked with 1. */
export function countSelected(selected: Uint8Array): number {
  let count = 0;
  for (let i = 0; i < selected.length; i++) {
    count += selected[i];
  }
  return count;
}

/** The positions of the rows whose byte is 1. */
export function selectedRows(selected: Uint8Array): Int32Array {
  const rows = new Int32Array(countSelected(selected));
  let at = 0;
  for (let i = 0; i < selected.length; i++) {
    if (selected[i] === 1) {
      rows[at++] = i;
    }
  }
  return rows;
}

/** A vector of type BOOLEAN. */
export function booleanVector(values: Uint8Array, nulls: Nulls = null): BooleanVector {
  return new BooleanVector(BOOLEAN, values, nulls);
}

/** Calls a function for an expression and everything inside it, innermost first. */
export function visit(expression: Expression, action: (part: Expression) => void): void {
  for (const child of expression.children) {
    visit(child, action);
  }
  action(expression);
}

/** The positions of the columns that expressions read. */
export function columnsOf(expressions: Iterable<Expression>): Set<number> {
  const columns = new Set<number>();
  for (const expression of expressions) {
    visit(expression, (part) => {
      if (part instanceof ColumnReference) {
        columns.add(part.index);
      }
    });
  }
  return columns;
}
