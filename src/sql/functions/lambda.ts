import { SqlError } from '../../errors.ts';
import {
  arrayOf,
  type ArrayType,
  BOOLEAN,
  type DataType,
  INTEGER,
  mapOf,
  type MapType,
  sameType,
  sqlTypeName,
} from '../../types/data-type.ts';
import {
  type Batch,
  type Cell,
  cellAt,
  MapCell,
  takeRows,
  type Vector,
  VectorBuilder,
} from '../../vector/vector.ts';
import type { Expr } from '../ast.ts';
import { widerTypeForTwo } from '../coercion.ts';
import { compareCells } from '../compare.ts';
import {
  castTo,
  ColumnReference,
  Expression,
  RowExpression,
  Scope,
  visit,
  VolatileExpression,
} from '../expression.ts';
import { QueryExpression } from '../plan.ts';
import { checkOrderable, mapMaker, setKey } from './elements.ts';
import { type FunctionContext, FunctionLibrary, type Lambda } from './library.ts';
import { checkKey } from './maps.ts';

/** Functions that take a lambda. */
const library = new FunctionLibrary();
export { library as lambdaFunctions };

type Cells = readonly Cell[];

/** The body of a lambda, evaluated for many values of its parameters at once. */
class LambdaBody {
  readonly type: DataType;
  readonly key: string;
  /** What the body reads apart from its parameters. */
  readonly captured: readonly Expression[];
  /** Whether the same parameters always give the same result. */
  readonly isStable: boolean;
  readonly #body: Expression;
  readonly #offset: number;
  readonly #parameters: readonly DataType[];

  constructor(lambda: Lambda, parameters: readonly DataType[], body = lambda.body) {
    this.type = body.type;
    this.key = body.key;
    this.#body = body;
    this.#offset = lambda.offset;
    this.#parameters = parameters;
    const captured = new Map<string, Expression>();
    let isStable = true;
    visit(body, (part) => {
      if (part instanceof QueryExpression) {
        throw new SqlError('A lambda cannot contain a subquery');
      }
      if (
        part instanceof VolatileExpression ||
        (part instanceof LambdaExpression && !part.isStable)
      ) {
        isStable = false;
      } else if (part.children.length > 0 || part.foldable) {
        return;
      } else if (!(part instanceof ColumnReference) || part.index < lambda.offset) {
        captured.set(part.key, part);
      }
    });
    this.captured = [...captured.values()];
    this.isStable = isStable;
  }

  /** Builders for the values of the parameters. */
  builders(): VectorBuilder[] {
    return this.#parameters.map((type) => new VectorBuilder(type));
  }

  /** Evaluates the body; `rows` has the row of `scope` that each of the parameters belongs to. */
  evaluate(scope: Scope, rows: ArrayLike<number>, parameters: readonly VectorBuilder[]): Vector {
    const vectors: Vector[] = [];
    const known = new Map<string, Vector>();
    for (const expression of this.captured) {
      const vector = takeRows(scope.evaluate(expression), rows);
      if (expression instanceof ColumnReference) {
        vectors[expression.index] = vector;
      } else {
        known.set(expression.key, vector);
      }
    }
    for (const [i, builder] of parameters.entries()) {
      vectors[this.#offset + i] = builder.build();
    }
    const batch = { length: rows.length, vectors };
    return new LambdaScope(batch, known, scope.pass).evaluate(this.#body);
  }
}

/** A scope in which the values of some expressions are given. */
class LambdaScope extends Scope {
  readonly #known: ReadonlyMap<string, Vector>;

  constructor(batch: Batch, known: ReadonlyMap<string, Vector>, pass: object) {
    super(batch, pass);
    this.#known = known;
  }

  override evaluate(expression: Expression): Vector {
    return this.#known.get(expression.key) ?? super.evaluate(expression);
  }

  override select(rows: readonly number[]): Scope {
    const known = new Map<string, Vector>();
    for (const [key, vector] of this.#known) {
      known.set(key, takeRows(vector, rows));
    }
    return new LambdaScope(super.select(rows).batch, known, this.pass);
  }
}

/** Resolves a lambda, or another expression in its place, for parameters of the given types. */
function bindBody(
  name: string,
  given: Expr,
  types: readonly DataType[],
  context: FunctionContext,
  result?: DataType,
): LambdaBody {
  const expr: Expr =
    given.kind === 'lambda'
      ? given
      : { kind: 'lambda', params: types.map((_, i) => `parameter ${i}`), body: given };
  const lambda = context.bindLambda(expr, types);
  if (lambda.arity !== types.length) {
    throw new SqlError(
      `The lambda of ${name} takes ${types.length} parameters, not ${lambda.arity}`,
    );
  }
  if (new Set(expr.params.map((param) => param.toLowerCase())).size < types.length) {
    throw new SqlError(`The parameters of the lambda of ${name} need different names`);
  }
  if (!result || sameShape(lambda.body.type, result)) {
    return new LambdaBody(lambda, types);
  }
  if (lambda.body.type.name !== 'null') {
    const found = sqlTypeName(lambda.body.type);
    throw new SqlError(`The lambda of ${name} must give ${sqlTypeName(result)}, not ${found}`);
  }
  return new LambdaBody(lambda, types, castTo(lambda.body, result, context.zone));
}

/** Whether two types are the same apart from the names of fields. */
function sameShape(a: DataType, b: DataType): boolean {
  if (a.name === 'struct' && b.name === 'struct') {
    return (
      a.fields.length === b.fields.length &&
      a.fields.every((field, i) => sameShape(field.type, b.fields[i].type))
    );
  }
  if (a.name === 'array' && b.name === 'array') {
    return sameShape(a.element, b.element);
  }
  if (a.name === 'map' && b.name === 'map') {
    return sameShape(a.key, b.key) && sameShape(a.value, b.value);
  }
  return sameType(a, b);
}

/** An expression with lambdas. Its columns are what the arguments and the lambdas read. */
abstract class LambdaExpression extends Expression {
  readonly type: DataType;
  readonly children: readonly Expression[];
  readonly key: string;
  readonly arguments: readonly Expression[];
  /** Whether the same arguments always give the same result. */
  readonly isStable: boolean;

  constructor(
    name: string,
    args: readonly Expression[],
    bodies: readonly LambdaBody[],
    type: DataType,
  ) {
    super();
    this.type = type;
    this.arguments = args;
    this.children = [...args, ...bodies.flatMap((body) => body.captured)];
    this.isStable = bodies.every((body) => body.isStable);
    const parts = [...bodies, ...args].map((part) => part.key);
    this.key = `${name}(${parts.join(',')})`;
  }

  override get foldable(): boolean {
    return this.isStable && super.foldable;
  }

  abstract override compute(scope: Scope): Vector;
}

/** Parameters are collected up to this number before the lambda is evaluated. */
const MANY_ELEMENTS = 65_536;

interface ElementKernel {
  /** Adds the parameters for the elements of a row and tells how many there are. */
  readonly open: (cells: Cells, parameters: readonly VectorBuilder[]) => number;
  /** Finds the value of a row from what the lambda gives for its elements. */
  readonly close: (cells: Cells, results: Cell[]) => Cell;
}

/** Calls a lambda once for every element. A NULL among the arguments gives NULL. */
class ElementsExpression extends LambdaExpression {
  readonly #body: LambdaBody;
  readonly #kernel: ElementKernel;

  constructor(
    name: string,
    args: readonly Expression[],
    body: LambdaBody,
    type: DataType,
    kernel: ElementKernel,
  ) {
    super(name, args, [body], type);
    this.#body = body;
    this.#kernel = kernel;
  }

  compute(scope: Scope): Vector {
    const vectors = this.arguments.map((arg) => scope.evaluate(arg));
    const builder = new VectorBuilder(this.type, scope.length);
    for (let row = 0; row < scope.length; ) {
      row = this.#run(scope, vectors, row, builder);
    }
    return builder.build();
  }

  /** Adds the values of some rows and gives the row to go on with. */
  #run(scope: Scope, vectors: readonly Vector[], first: number, builder: VectorBuilder): number {
    const parameters = this.#body.builders();
    const rows: number[] = [];
    const inputs: (Cells | null)[] = [];
    const ends: number[] = [];
    let row = first;
    for (; row < scope.length && rows.length < MANY_ELEMENTS; row++) {
      const cells = vectors.map((vector) => cellAt(vector, row));
      const count = cells.includes(null) ? 0 : this.#kernel.open(cells, parameters);
      for (let i = 0; i < count; i++) {
        rows.push(row);
      }
      inputs.push(cells.includes(null) ? null : cells);
      ends.push(rows.length);
    }
    const results = rows.length === 0 ? null : this.#body.evaluate(scope, rows, parameters);
    let at = 0;
    for (const [i, cells] of inputs.entries()) {
      const found: Cell[] = [];
      for (; at < ends[i]; at++) {
        found.push(cellAt(results!, at));
      }
      builder.append(cells && this.#kernel.close(cells, found));
    }
    return row;
  }
}

function bindArray(name: string, expr: Expr, context: FunctionContext): Expression {
  return checkType(name, context.bind(expr), 'array');
}

function bindMap(name: string, expr: Expr, context: FunctionContext): Expression {
  return checkType(name, context.bind(expr), 'map');
}

/** The type of the elements has to be known, so that not even a plain NULL will do. */
function checkType(name: string, value: Expression, expected: 'array' | 'map'): Expression {
  if (value.type.name !== expected) {
    const found = sqlTypeName(value.type);
    throw new SqlError(`${name} takes a value of type ${expected.toUpperCase()}, not ${found}`);
  }
  return value;
}

function elementOf(array: Expression): DataType {
  return (array.type as ArrayType).element;
}

/** Adds the elements of an array, with their positions if there is a second parameter. */
function openArray([cells]: Cells, [elements, positions]: readonly VectorBuilder[]): number {
  for (const [i, cell] of (cells as Cells).entries()) {
    elements.append(cell);
    positions?.append(i);
  }
  return (cells as Cells).length;
}

function openMap([map]: Cells, [first, second]: readonly VectorBuilder[]): number {
  const { keys, values } = map as MapCell;
  for (const [i, key] of keys.entries()) {
    first.append(key);
    second.append(values[i]);
  }
  return keys.length;
}

library.define('transform', {
  arity: [2, 2],
  special: ({ args: [first, lambda] }, context) => {
    const array = bindArray('transform', first, context);
    const body = bindBody('transform', lambda, elementTypes(array, lambda), context);
    return new ElementsExpression('transform', [array], body, arrayOf(body.type), {
      open: openArray,
      close: (_, found) => found,
    });
  },
});

/** The types of an element and, if the lambda has a second parameter, of its position. */
function elementTypes(array: Expression, lambda: Expr): DataType[] {
  const element = elementOf(array);
  return lambda.kind === 'lambda' && lambda.params.length === 2 ? [element, INTEGER] : [element];
}

library.define('filter', {
  arity: [2, 2],
  special: ({ args: [first, lambda] }, context) => {
    const array = bindArray('filter', first, context);
    const body = bindBody('filter', lambda, elementTypes(array, lambda), context, BOOLEAN);
    return new ElementsExpression('filter', [array], body, array.type, {
      open: openArray,
      close: ([cells], found) => (cells as Cells).filter((_, i) => found[i] === true),
    });
  },
});

for (const [name, decisive] of [
  ['exists', true],
  ['forall', false],
] as const) {
  library.define(name, {
    arity: [2, 2],
    special: ({ args: [first, lambda] }, context) => {
      const array = bindArray(name, first, context);
      const body = bindBody(name, lambda, [elementOf(array)], context, BOOLEAN);
      return new ElementsExpression(name, [array], body, BOOLEAN, {
        open: openArray,
        close: (_, found) =>
          found.includes(decisive) ? decisive : found.includes(null) ? null : !decisive,
      });
    },
  });
}

library.define('zip_with', {
  arity: [3, 3],
  special: ({ args: [first, second, lambda] }, context) => {
    const args = [
      bindArray('zip_with', first, context),
      bindArray('zip_with', second, context),
    ];
    const body = bindBody('zip_with', lambda, args.map(elementOf), context);
    return new ElementsExpression('zip_with', args, body, arrayOf(body.type), {
      open: (cells, [left, right]) => {
        const [a, b] = cells as readonly Cells[];
        const length = Math.max(a.length, b.length);
        for (let i = 0; i < length; i++) {
          left.append(a[i] ?? null);
          right.append(b[i] ?? null);
        }
        return length;
      },
      close: (_, found) => found,
    });
  },
});

for (const [name, result, typeOf, closer] of [
  [
    'map_filter',
    BOOLEAN,
    (type: MapType) => type,
    () =>
      ([map]: Cells, found: Cell[]) => {
        const { keys, values } = map as MapCell;
        const isKept = (_: Cell, i: number) => found[i] === true;
        return new MapCell(keys.filter(isKept), values.filter(isKept));
      },
  ],
  [
    'transform_keys',
    undefined,
    (type: MapType, body: DataType) => mapOf(body, type.value),
    (body: DataType) => {
      checkKey(body);
      const make = mapMaker(body);
      return ([map]: Cells, found: Cell[]) => make(found, (map as MapCell).values);
    },
  ],
  [
    'transform_values',
    undefined,
    (type: MapType, body: DataType) => mapOf(type.key, body),
    () =>
      ([map]: Cells, found: Cell[]) =>
        new MapCell((map as MapCell).keys, found),
  ],
] as const) {
  library.define(name, {
    arity: [2, 2],
    special: ({ args: [first, lambda] }, context) => {
      const map = bindMap(name, first, context);
      const type = map.type as MapType;
      const body = bindBody(name, lambda, [type.key, type.value], context, result);
      return new ElementsExpression(name, [map], body, typeOf(type, body.type), {
        open: openMap,
        close: closer(body.type),
      });
    },
  });
}

library.define('map_zip_with', {
  arity: [3, 3],
  special: ({ args: [first, second, lambda] }, context) => {
    const maps = [
      bindMap('map_zip_with', first, context),
      bindMap('map_zip_with', second, context),
    ];
    const [left, right] = maps.map((map) => map.type as MapType);
    const key = sameType(left.key, right.key) ? left.key : widerTypeForTwo(left.key, right.key);
    if (!key) {
      throw new SqlError(
        `map_zip_with cannot join keys of ${sqlTypeName(left.key)} and ${sqlTypeName(right.key)}`,
      );
    }
    checkOrderable('map_zip_with', key);
    const args = [
      castTo(maps[0], mapOf(key, left.value), context.zone),
      castTo(maps[1], mapOf(key, right.value), context.zone),
    ];
    const body = bindBody('map_zip_with', lambda, [key, left.value, right.value], context);
    const join = joinKeys(key);
    return new ElementsExpression('map_zip_with', args, body, mapOf(key, body.type), {
      open: (cells, parameters) => {
        const joined = join(cells as readonly MapCell[]);
        for (const entry of joined) {
          for (const [i, cell] of entry.entries()) {
            parameters[i].append(cell);
          }
        }
        return joined.length;
      },
      close: (cells, found) =>
        new MapCell(join(cells as readonly MapCell[]).map(([joinedKey]) => joinedKey), found),
    });
  },
});

/** Finds every key of two maps with its value in either of them. */
function joinKeys(type: DataType): (maps: readonly MapCell[]) => Cell[][] {
  const keyOf = setKey(type);
  return (maps) => {
    const entries = new Map<unknown, Cell[]>();
    for (const [side, { keys, values }] of maps.entries()) {
      for (const [i, cell] of keys.entries()) {
        const id = keyOf(cell);
        const entry = entries.get(id) ?? [cell, null, null];
        entry[side + 1] = values[i];
        entries.set(id, entry);
      }
    }
    return [...entries.values()];
  };
}

/** The parameters a row needs next; it goes on with the result of the lambda. */
type Steps = Generator<Cells, Cell, Cell>;

/** Calls a lambda for one row after the other in turn, where each call depends on the last. */
class StepsExpression extends LambdaExpression {
  readonly #body: LambdaBody;
  readonly #finish: LambdaBody | undefined;
  readonly #start: (cells: Cells) => Steps | null;

  constructor(
    name: string,
    args: readonly Expression[],
    body: LambdaBody,
    finish: LambdaBody | undefined,
    type: DataType,
    start: (cells: Cells) => Steps | null,
  ) {
    super(name, args, finish ? [body, finish] : [body], type);
    this.#body = body;
    this.#finish = finish;
    this.#start = start;
  }

  compute(scope: Scope): Vector {
    const vectors = this.arguments.map((arg) => scope.evaluate(arg));
    const values = new Array<Cell>(scope.length).fill(null);
    const started: number[] = [];
    let active: { readonly row: number; readonly steps: Steps; result: Cell }[] = [];
    for (let row = 0; row < scope.length; row++) {
      const steps = this.#start(vectors.map((vector) => cellAt(vector, row)));
      if (steps) {
        started.push(row);
        active.push({ row, steps, result: null });
      }
    }
    while (active.length > 0) {
      const parameters = this.#body.builders();
      active = active.filter((task) => {
        const { done, value } = task.steps.next(task.result);
        if (done) {
          values[task.row] = value;
          return false;
        }
        for (const [i, cell] of (value as Cells).entries()) {
          parameters[i].append(cell);
        }
        return true;
      });
      if (active.length > 0) {
        const results = this.#body.evaluate(scope, active.map(({ row }) => row), parameters);
        for (const [i, task] of active.entries()) {
          task.result = cellAt(results, i);
        }
      }
    }
    return this.#end(scope, started, values);
  }

  #end(scope: Scope, started: readonly number[], values: Cell[]): Vector {
    let results = values;
    if (this.#finish && started.length > 0) {
      const parameters = this.#finish.builders();
      for (const row of started) {
        parameters[0].append(values[row]);
      }
      const finished = this.#finish.evaluate(scope, started, parameters);
      results = new Array<Cell>(scope.length).fill(null);
      for (const [i, row] of started.entries()) {
        results[row] = cellAt(finished, i);
      }
    }
    const builder = new VectorBuilder(this.type, scope.length);
    for (const cell of results) {
      builder.append(cell);
    }
    return builder.build();
  }
}

library.define(['aggregate', 'reduce'], {
  arity: [3, 4],
  special: ({ args: [first, zero, merge, finish] }, context) => {
    const array = bindArray('aggregate', first, context);
    const start = context.bind(zero);
    const { type } = start;
    const body = bindBody('aggregate', merge, [type, elementOf(array)], context, type);
    const last = finish && bindBody('aggregate', finish, [type], context);
    return new StepsExpression(
      'aggregate',
      [array, start],
      body,
      last,
      last?.type ?? type,
      ([cells, initial]) => (cells === null ? null : fold(cells as Cells, initial)),
    );
  },
});

function* fold(cells: Cells, initial: Cell): Steps {
  let result = initial;
  for (const cell of cells) {
    result = yield [result, cell];
  }
  return result;
}

library.define('array_sort', {
  arity: [1, 2],
  special: ({ args: [first, lambda] }, context) => {
    const array = bindArray('array_sort', first, context);
    const element = elementOf(array);
    if (!lambda) {
      checkOrderable('array_sort', element);
      return new RowExpression('array_sort', [array], array.type, (cells: Cells) =>
        cells.toSorted((a, b) =>
          a === null || b === null
            ? Number(a === null) - Number(b === null)
            : compareCells(a, b, element),
        ),
      );
    }
    const body = bindBody('array_sort', lambda, [element, element], context);
    if (body.type.name !== 'integer') {
      throw new SqlError(`The lambda of array_sort must give INT, not ${sqlTypeName(body.type)}`);
    }
    return element.name === 'null'
      ? array
      : new StepsExpression('array_sort', [array], body, undefined, array.type, ([cells]) =>
          cells === null ? null : sort(cells as Cells),
        );
  },
});

/** Asks the lambda of `array_sort` for the order of two elements. */
function* order(a: Cell, b: Cell): Generator<Cells, number, Cell> {
  const result = yield [a, b];
  if (result === null) {
    throw new SqlError('The lambda of array_sort gave NULL for the order of two elements');
  }
  return result as number;
}

const SHORT = 32;

/**
 * Sorts with the comparisons that Java makes for fewer than 32 elements, so that the result is
 * the same for lambdas that contradict themselves, such as those that never give -1.
 */
function* sort(cells: Cells): Generator<Cells, Cells, Cell> {
  if (cells.length >= SHORT) {
    const middle = cells.length >> 1;
    return yield* merge(
      yield* sort(cells.slice(0, middle)),
      yield* sort(cells.slice(middle)),
    );
  }
  const { length } = cells;
  const sorted = yield* sortedStart(cells);
  for (let i = sorted.length; i < length; i++) {
    let low = 0;
    let high = i;
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((yield* order(cells[i], sorted[middle])) < 0) {
        high = middle;
      } else {
        low = middle + 1;
      }
    }
    sorted.splice(low, 0, cells[i]);
  }
  return sorted;
}

/** The elements at the start that are in order already, or turned round if they descend. */
function* sortedStart(cells: Cells): Generator<Cells, Cell[], Cell> {
  if (cells.length < 2) {
    return [...cells];
  }
  let end = 2;
  const descends = (yield* order(cells[1], cells[0])) < 0;
  while (end < cells.length && (yield* order(cells[end], cells[end - 1])) < 0 === descends) {
    end++;
  }
  const start = cells.slice(0, end);
  return descends ? start.reverse() : start;
}

function* merge(left: Cells, right: Cells): Generator<Cells, Cells, Cell> {
  const merged: Cell[] = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    merged.push((yield* order(right[j], left[i])) < 0 ? right[j++] : left[i++]);
  }
  return [...merged, ...left.slice(i), ...right.slice(j)];
}
