import { Grouper } from '../data/grouping.ts';
import { SqlError } from '../errors.ts';
import { BOOLEAN, type DataType } from '../types/data-type.ts';
import { allOf, type Needed, takeBatch, union } from '../vector/batch.ts';
import {
  type Batch,
  type Cell,
  cellAt,
  constantVector,
  takeRows,
  type Vector,
  VectorBuilder,
} from '../vector/vector.ts';
import {
  booleanVector,
  columnsOf,
  Expression,
  Scope,
  selectedRows,
  visit,
} from './expression.ts';
import {
  equalSides,
  inverse,
  type KeyPair,
  mark,
  matchedRows,
  matchRows,
  RowIndex,
  takeNumbers,
} from './joins.ts';
import {
  CachedPlan,
  distinctRows,
  Evaluation,
  FilterPlan,
  filterRows,
  materialize,
  partition,
  Plan,
  QueryExpression,
} from './plan.ts';
import { logical, nullTest } from './bind.ts';

/** A column of the query around a subquery, as the subquery sees it. */
export class OuterReference extends Expression {
  readonly type: DataType;
  readonly children: readonly Expression[] = [];
  readonly key: string;
  /** The value in the query around the subquery. */
  readonly source: Expression;
  #cell: Cell = null;

  constructor(source: Expression, key: string) {
    super();
    this.source = source;
    this.type = source.type;
    this.key = key;
  }

  override get foldable(): boolean {
    return false;
  }

  /** Sets the value for all rows that are evaluated from now on and have no value of their own. */
  set(cell: Cell): void {
    this.#cell = cell;
  }

  compute(scope: Scope): Vector {
    return constantVector(this.type, this.#cell, scope.length);
  }
}

/** Whether an expression depends on the query around the subquery it belongs to. */
export function readsOuter(expression: Expression): boolean {
  let found = false;
  visit(expression, (part) => {
    found ||= part instanceof OuterReference;
  });
  return found;
}

/** Whether a plan needs values from outside to run. */
export function isCorrelated(plan: Plan): boolean {
  return plan.expressions.some(readsOuter) || plan.inputs.some(isCorrelated);
}

const NO_COLUMNS: readonly Vector[] = [];

/** Finds rows whose keys equal values from the query around the subquery. */
class LookupPlan extends Plan {
  readonly #keys: readonly KeyPair[];
  #loaded: Promise<{ rows: Batch; index: RowIndex }> | undefined;

  constructor(input: Plan, keys: readonly KeyPair[]) {
    super(
      [input],
      keys.flatMap((key) => [key.left, key.right]),
      input.types,
    );
    this.#keys = keys;
  }

  needs(needed: Needed): readonly Needed[] {
    return [union(needed, columnsOf(this.#keys.map((key) => key.right)))];
  }

  async *run(needed: Needed): AsyncGenerator<Batch, void, undefined> {
    this.#loaded ??= this.#load(needed);
    const { rows, index } = await this.#loaded;
    const scope = new Scope({ length: 1, vectors: NO_COLUMNS });
    const wanted = this.#keys.map((key) => scope.evaluate(key.left));
    const found: number[] = [];
    for (let row = index.find(wanted, 1)[0]; row >= 0; row = index.next(row)) {
      found.push(row);
    }
    if (found.length > 0) {
      yield takeBatch(rows, Int32Array.from(found), needed);
    }
  }

  async #load(needed: Needed): Promise<{ rows: Batch; index: RowIndex }> {
    const [columns] = this.needs(needed);
    const rows = await materialize(this.inputs[0], columns);
    return { rows, index: await indexRows(rows, this.#keys) };
  }
}

/** Finds rows by the right sides of the keys. */
async function indexRows(rows: Batch, keys: readonly KeyPair[]): Promise<RowIndex> {
  const scope = await new Evaluation(keys.map((key) => key.right)).open(rows);
  return new RowIndex(
    keys.map((key) => scope.evaluate(key.right)),
    keys.map((key) => key.nullSafe),
    rows.length,
  );
}

/**
 * Prepares a plan that runs again for every value from outside: the parts that do not depend on
 * these values run only once, and rows are found through an index where that is possible.
 */
function reuseParts(plan: Plan): Plan {
  if (!isCorrelated(plan)) {
    return new CachedPlan(plan);
  }
  for (const [i, input] of plan.inputs.entries()) {
    plan.inputs[i] = reuseParts(input);
  }
  if (plan instanceof FilterPlan && plan.inputs[0] instanceof CachedPlan) {
    const { keys, rest } = splitCorrelation(plan.expressions);
    if (keys.length > 0) {
      const found = new LookupPlan(plan.inputs[0].inputs[0], keys);
      return rest.length === 0 ? found : new FilterPlan(found, rest);
    }
  }
  return plan;
}

/** Separates conditions of the form `outer = inner` from all others. */
export function splitCorrelation(conditions: readonly Expression[]): {
  readonly keys: readonly KeyPair[];
  readonly rest: readonly Expression[];
} {
  const keys: KeyPair[] = [];
  const rest: Expression[] = [];
  for (const condition of conditions) {
    const key = correlationKey(condition);
    if (key) {
      keys.push(key);
    } else {
      rest.push(condition);
    }
  }
  return { keys, rest };
}

/** The sides of an equality, the one from outside first. */
function correlationKey(condition: Expression): KeyPair | undefined {
  const sides = equalSides(condition);
  if (!sides) {
    return undefined;
  }
  const { left, right, nullSafe } = sides;
  if (isFromOutside(left) && !readsOuter(right)) {
    return sides;
  }
  return isFromOutside(right) && !readsOuter(left)
    ? { left: right, right: left, nullSafe }
    : undefined;
}

/** Whether an expression reads values from outside and no rows of the subquery. */
export function isFromOutside(expression: Expression): boolean {
  return (
    readsOuter(expression) && columnsOf([expression]).size === 0 && !holdsQuery(expression)
  );
}

export function holdsQuery(expression: Expression): boolean {
  let found = false;
  visit(expression, (part) => {
    found ||= part instanceof QueryExpression;
  });
  return found;
}

/** Answers a subquery for rows with different values from outside. */
type Solver = (values: readonly Vector[], length: number) => Promise<Vector>;

/** What a subquery runs and the columns it reads of that. */
interface QuerySource {
  readonly plan: Plan;
  readonly columns: Needed;
}

/** The value of a subquery for every row of the query around it. */
class SubqueryExpression extends QueryExpression {
  readonly type: DataType;
  readonly children: readonly Expression[];
  readonly key: string;
  readonly #query: QuerySource;
  readonly #solve: Solver;
  /** The different values from outside and the answer for each of them. */
  readonly #known: Grouper;
  readonly #answers: Cell[] = [];

  constructor(
    key: string,
    references: readonly OuterReference[],
    type: DataType,
    query: QuerySource,
    solve: Solver,
  ) {
    super();
    this.key = `${key}(${references.map(({ source }) => source.key).join(',')})`;
    this.type = type;
    this.children = references.map((reference) => reference.source);
    this.#query = query;
    this.#solve = solve;
    this.#known = new Grouper(references.map((reference) => reference.type));
  }

  announce(readers: number): void {
    this.#query.plan.announce(this.#query.columns, readers);
  }

  async prepare(scope: Scope): Promise<void> {
    if (scope.isGiven(this.key)) {
      return;
    }
    if (this.children.length === 0) {
      if (this.#answers.length === 0) {
        this.#answers.push(cellAt(await this.#solve([], 1), 0));
      }
      scope.give(this.key, constantVector(this.type, this.#answers[0], scope.length));
      return;
    }
    const values = this.children.map((child) => scope.evaluate(child));
    const groups = this.#known.add(values, scope.length);
    await this.#learn(values, groups);
    const builder = new VectorBuilder(this.type, scope.length);
    for (const group of groups) {
      builder.append(this.#answers[group]);
    }
    scope.give(this.key, builder.build());
  }

  /** Finds the answers for values that were not there before. */
  async #learn(values: readonly Vector[], groups: Int32Array): Promise<void> {
    const start = this.#answers.length;
    const rows = new Int32Array(this.#known.size - start);
    for (let i = 0, at = 0; at < rows.length; i++) {
      if (groups[i] === start + at) {
        rows[at++] = i;
      }
    }
    if (rows.length > 0) {
      const fresh = values.map((vector) => takeRows(vector, rows));
      const answers = await this.#solve(fresh, rows.length);
      for (let i = 0; i < rows.length; i++) {
        this.#answers.push(cellAt(answers, i));
      }
    }
  }

  compute(): Vector {
    throw new SqlError('A subquery is not possible here');
  }
}

/** Runs a plan once for every row of values from outside. */
function repeat(
  plan: Plan,
  references: readonly OuterReference[],
  type: DataType,
  read: (plan: Plan) => Promise<Cell>,
): Solver {
  const reused = references.length === 0 ? plan : reuseParts(plan);
  return async (values, length) => {
    const builder = new VectorBuilder(type, length);
    for (let i = 0; i < length; i++) {
      for (const [r, reference] of references.entries()) {
        reference.set(cellAt(values[r], i));
      }
      builder.append(await read(reused));
    }
    return builder.build();
  };
}

async function hasRows(plan: Plan): Promise<boolean> {
  for await (const { length } of plan.run(new Set())) {
    if (length > 0) {
      return true;
    }
  }
  return false;
}

async function singleValue(plan: Plan): Promise<Cell> {
  let result: Cell = null;
  let count = 0;
  for await (const { length, vectors } of plan.run(new Set([0]))) {
    count += length;
    if (count > 1) {
      throw new SqlError('A subquery that is used as a value has more than one row');
    }
    result = length === 1 ? cellAt(vectors[0], 0) : result;
  }
  return result;
}

/** A subquery with one aggregated row per key, for conditions of the form `outer = inner`. */
export interface KeyedPlan {
  readonly keys: readonly KeyPair[];
  /** The columns of the subquery and the inner sides of the keys behind them. */
  readonly plan: Plan;
  /** All conditions on values from outside as they apply to the rows of `plan`. */
  readonly conditions: readonly Expression[];
  /** The same query over no rows at all. */
  readonly empty: Plan;
}

/** A subquery that is used as a value. */
export function valueSubquery(
  key: string,
  references: readonly OuterReference[],
  plan: Plan,
  keyed: KeyedPlan | undefined,
): Expression {
  const [type] = plan.types;
  if (keyed === undefined) {
    const query = { plan, columns: new Set([0]) };
    const solve = repeat(plan, references, type, singleValue);
    return new SubqueryExpression(key, references, type, query, solve);
  }
  const query = { plan: keyed.plan, columns: allOf(keyed.plan.types) };
  return new SubqueryExpression(key, references, type, query, lookUp(keyed, references, type));
}

function lookUp(
  { keys, plan, empty }: KeyedPlan,
  references: readonly OuterReference[],
  type: DataType,
): Solver {
  let loaded: Promise<{ rows: Batch; index: RowIndex; fallback: Cell }> | undefined;
  const load = async () => {
    const rows = await materialize(plan, allOf(plan.types));
    const index = new RowIndex(
      rows.vectors.slice(1),
      keys.map((key) => key.nullSafe),
      rows.length,
    );
    return { rows, index, fallback: await singleValue(empty) };
  };
  return async (values, length) => {
    loaded ??= load();
    const { rows, index, fallback } = await loaded;
    const found = index.find(outerKeys(keys, references, values, length), length);
    const result = takeRows(rows.vectors[0], found);
    if (fallback === null) {
      return result;
    }
    const builder = new VectorBuilder(type, length);
    for (let i = 0; i < length; i++) {
      builder.append(found[i] < 0 ? fallback : cellAt(result, i));
    }
    return builder.build();
  };
}

/** The outer sides of the keys for rows of values from outside. */
function outerKeys(
  keys: readonly KeyPair[],
  references: readonly OuterReference[],
  values: readonly Vector[],
  length: number,
): Vector[] {
  const scope = outerScope(references, values, length);
  return keys.map((key) => scope.evaluate(key.left));
}

/** A scope with nothing but values from outside. */
function outerScope(
  references: readonly OuterReference[],
  values: readonly Vector[],
  length: number,
): Scope {
  const scope = new Scope({ length, vectors: NO_COLUMNS });
  giveRows(scope, references, values);
  return scope;
}

/** Gives one value from outside to every row. */
function giveRows(
  scope: Scope,
  references: readonly OuterReference[],
  values: readonly Vector[],
): void {
  for (const [r, { key }] of references.entries()) {
    scope.give(key, values[r]);
  }
}

/** Rows and the conditions they have to meet together with values from outside. */
export interface RowSource {
  readonly plan: Plan;
  readonly conditions: readonly Expression[];
}

/** Finds out for which values from outside there is a row that meets all conditions. */
class RowMatcher {
  readonly #references: readonly OuterReference[];
  readonly #keys: readonly KeyPair[];
  /** Conditions that depend on nothing but values from outside. */
  readonly #outside: readonly Expression[];
  readonly #conditions: readonly Expression[];
  readonly #evaluation: Evaluation;
  readonly #rows: Batch;
  readonly #index: RowIndex | undefined;

  static async load(
    all: Batch,
    types: readonly DataType[],
    references: readonly OuterReference[],
    conditions: readonly Expression[],
  ): Promise<RowMatcher> {
    const { keys, rest } = splitCorrelation(conditions);
    const rows = rest.length === 0 ? all : distinctRows(all, types, columnsOf(conditions));
    const index = keys.length === 0 ? undefined : await indexRows(rows, keys);
    return new RowMatcher(rows, references, keys, rest, index);
  }

  private constructor(
    rows: Batch,
    references: readonly OuterReference[],
    keys: readonly KeyPair[],
    conditions: readonly Expression[],
    index: RowIndex | undefined,
  ) {
    this.#rows = rows;
    this.#references = references;
    this.#keys = keys;
    [this.#outside, this.#conditions] = partition(conditions, isFromOutside);
    this.#evaluation = new Evaluation(this.#conditions);
    this.#index = index;
  }

  async match(values: readonly Vector[], length: number): Promise<Uint8Array> {
    const possible = filterRows(outerScope(this.#references, values, length), this.#outside);
    if (possible === undefined) {
      return this.#find(values, length);
    }
    const some = values.map((vector) => takeRows(vector, possible));
    const found = selectedRows(await this.#find(some, possible.length));
    const matched = new Uint8Array(length);
    mark(matched, takeNumbers(possible, found));
    return matched;
  }

  async #find(values: readonly Vector[], length: number): Promise<Uint8Array> {
    const keys = outerKeys(this.#keys, this.#references, values, length);
    const first = this.#index?.find(keys, length);
    if (first !== undefined && this.#conditions.length === 0) {
      return matchedRows(first);
    }
    return matchRows(first, this.#index, length, this.#rows.length, async ({ left, right }) => {
      const scope = new Scope(takeBatch(this.#rows, right, this.#evaluation.columns));
      giveRows(scope, this.#references, values.map((vector) => takeRows(vector, left)));
      const kept = filterRows(await this.#evaluation.prepare(scope), this.#conditions);
      return kept === undefined ? left : takeNumbers(left, kept);
    });
  }
}

/** `EXISTS (...)`; for `value IN (...)` the comparisons are part of the conditions. */
export function existsSubquery(
  key: string,
  references: readonly OuterReference[],
  source: RowSource,
): Expression {
  const { plan, conditions } = source;
  const filtered = conditions.length === 0 ? plan : new FilterPlan(plan, conditions);
  const query = { plan: filtered, columns: new Set<number>() };
  if (references.length === 0 || isCorrelated(plan)) {
    const solve = repeat(filtered, references, BOOLEAN, hasRows);
    return new SubqueryExpression(key, references, BOOLEAN, query, solve);
  }
  let loaded: Promise<RowMatcher> | undefined;
  const load = async () =>
    RowMatcher.load(
      await materialize(plan, columnsOf(conditions)),
      plan.types,
      references,
      conditions,
    );
  return new SubqueryExpression(key, references, BOOLEAN, query, async (values, length) => {
    loaded ??= load();
    return booleanVector(await (await loaded).match(values, length));
  });
}

/**
 * `value NOT IN (...)`: true only if every comparison is false, so that one NULL on either side
 * makes the result false.
 */
export function notInSubquery(
  key: string,
  references: readonly OuterReference[],
  source: RowSource,
  comparisons: readonly Expression[],
): Expression {
  const { plan, conditions } = source;
  const possible = [...conditions, ...comparisons.map(isTrueOrNull)];
  const filtered = new FilterPlan(plan, possible);
  const query = { plan: filtered, columns: new Set<number>() };
  if (isCorrelated(plan)) {
    const solve = repeat(filtered, references, BOOLEAN, async (rows) => !(await hasRows(rows)));
    return new SubqueryExpression(key, references, BOOLEAN, query, solve);
  }
  const { keys, rest } = splitCorrelation(comparisons);
  const load = (rows: Batch, checks: readonly Expression[]) =>
    RowMatcher.load(rows, plan.types, references, checks);
  const loadAll = async () => {
    const rows = await materialize(plan, columnsOf([...conditions, ...comparisons]));
    const scope = await new Evaluation(keys.map((k) => k.right)).open(rows);
    const nullish = selectedRows(anyNull(keys.map((k) => scope.evaluate(k.right)), rows.length));
    return {
      equal: await load(rows, [...conditions, ...comparisons]),
      all: await load(rows, possible),
      nullish: await load(
        takeBatch(rows, nullish, columnsOf([...conditions, ...comparisons])),
        possible,
      ),
    };
  };
  let loaded: ReturnType<typeof loadAll> | undefined;
  return new SubqueryExpression(key, references, BOOLEAN, query, async (values, length) => {
    loaded ??= loadAll();
    const { equal, all, nullish } = await loaded;
    // Only values with a NULL have to be compared with every row.
    const hasNull =
      rest.length > 0
        ? new Uint8Array(length).fill(1)
        : anyNull(outerKeys(keys, references, values, length), length);
    const found = new Uint8Array(length);
    for (const [rows, matchers] of [
      [selectedRows(inverse(hasNull)), [equal, nullish]],
      [selectedRows(hasNull), [all]],
    ] as const) {
      const part = values.map((vector) => takeRows(vector, rows));
      for (const matcher of rows.length === 0 ? [] : matchers) {
        mark(found, takeNumbers(rows, selectedRows(await matcher.match(part, rows.length))));
      }
    }
    return booleanVector(inverse(found));
  });
}

function anyNull(vectors: readonly Vector[], length: number): Uint8Array {
  const result = new Uint8Array(length);
  for (const { nulls } of vectors) {
    for (let i = 0; nulls !== null && i < length; i++) {
      result[i] |= nulls[i];
    }
  }
  return result;
}

function isTrueOrNull(condition: Expression): Expression {
  return logical('or', condition, nullTest(condition, false));
}
