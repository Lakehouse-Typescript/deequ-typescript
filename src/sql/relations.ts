import type { Needed } from '../vector/batch.ts';
import { SqlError } from '../errors.ts';
import type { DataType } from '../types/data-type.ts';
import type { Expr, JoinType, TableAlias, TableRef } from './ast.ts';
import type { Binder } from './bind.ts';
import { widerCommonTypeWithoutString } from './coercion.ts';
import {
  castTo,
  ColumnReference,
  columnsOf,
  type Expression,
  VectorExpression,
} from './expression.ts';
import { equalSides, type JoinKind, JoinPlan, type KeyPair, type MergedColumn } from './joins.ts';
import { FilterPlan, partition, PlacePlan, type Plan, ValuesPlan } from './plan.ts';
import { findColumn, type NamedColumn } from './scopes.ts';
import { holdsQuery, readsOuter } from './subqueries.ts';

/** The tables of a FROM clause, before it is decided in which order they are joined. */
export type Source =
  | { readonly kind: 'table'; readonly plan: Plan; readonly columns: Needed }
  | {
      readonly kind: 'join';
      readonly type: Exclude<JoinType, 'cross'>;
      readonly left: Source;
      readonly right: Source;
      readonly conditions: readonly Expression[];
      readonly merged: readonly MergedColumn[];
      readonly columns: Needed;
    };

export interface Relation {
  readonly source: Source;
  readonly columns: readonly NamedColumn[];
}

/** A table with its columns in places from 0 on. */
export interface Table {
  readonly plan: Plan;
  readonly columns: readonly { readonly name: string; readonly type: DataType; twin?: number }[];
}

export interface RelationContext {
  /** The types of all places in the rows of the FROM clause; tables add theirs. */
  readonly types: DataType[];
  readonly table: (name: string) => Table;
  readonly query: (query: Extract<TableRef, { kind: 'subquery' }>['query']) => Table;
  /** A binder for expressions over the given columns. */
  readonly binder: (columns: readonly NamedColumn[]) => Binder;
}

export function bindRelation(ref: TableRef, context: RelationContext): Relation {
  switch (ref.kind) {
    case 'table': {
      const name = ref.name.slice(ref.name.lastIndexOf('.') + 1);
      return place(context.table(ref.name), ref.alias, name, context);
    }
    case 'subquery':
      return place(context.query(ref.query), ref.alias, undefined, context);
    case 'values':
      return place(bindValues(ref.rows, context.binder([])), ref.alias, undefined, context);
    case 'join':
      return bindJoin(ref, context);
  }
}

/** Gives the columns of a table their places behind those of the tables before it. */
function place(
  { plan, columns }: Table,
  alias: TableAlias | undefined,
  name: string | undefined,
  { types }: RelationContext,
): Relation {
  const names = renamed(columns, alias?.columns ?? [], alias?.name ?? name);
  const start = types.length;
  const places = new Set<number>();
  for (const { type } of columns) {
    places.add(types.length);
    types.push(type);
  }
  return {
    source: {
      kind: 'table',
      plan: new PlacePlan(plan, start, types),
      columns: places,
    },
    columns: columns.map(({ type, twin }, i) => ({
      name: names[i],
      table: alias?.name ?? name,
      type,
      column: start + (twin ?? i),
    })),
  };
}

/** The names of columns after an alias such as `t(a, b)`. */
export function renamed(
  columns: readonly { readonly name: string }[],
  names: readonly string[],
  table = 'this table',
): readonly string[] {
  if (names.length === 0) {
    return columns.map(({ name }) => name);
  }
  if (names.length !== columns.length) {
    throw new SqlError(
      `${names.length} names are given for the ${columns.length} columns of ${table}`,
    );
  }
  return names;
}

export function bindValues(rows: readonly (readonly Expr[])[], binder: Binder): Table {
  const cells = rows.map((row) => row.map((expr) => binder.bind(expr)));
  const [{ length }] = cells;
  if (cells.some((row) => row.length !== length)) {
    throw new SqlError('The rows of VALUES do not all have the same number of columns');
  }
  const columns = cells[0].map((_, c) => {
    const type = widerCommonTypeWithoutString(cells.map((row) => row[c].type));
    if (!type) {
      throw new SqlError(`The values in column ${c + 1} of VALUES have different types`);
    }
    return { name: `col${c + 1}`, type };
  });
  const plan = new ValuesPlan(
    cells.map((row) => row.map((cell, c) => castTo(cell, columns[c].type, binder.zone))),
    columns.map(({ type }) => type),
  );
  return { plan, columns };
}

type JoinRef = Extract<TableRef, { kind: 'join' }>;

function bindJoin(ref: JoinRef, context: RelationContext): Relation {
  const left = bindRelation(ref.left, context);
  const right = bindRelation(ref.right, context);
  const type = ref.type === 'cross' ? 'inner' : ref.type;
  const both = [...left.columns, ...right.columns];
  const isHalf = type === 'semi' || type === 'anti';
  const names = ref.natural ? commonNames(left.columns, right.columns) : ref.using;
  if (names === undefined || names.length === 0) {
    const conditions = ref.on
      ? conjuncts(context.binder(both).bindCondition(ref.on, 'The ON of a join'))
      : [];
    const columns = isHalf ? left.columns : both;
    return { source: joined(type, left, right, conditions, []), columns };
  }
  const keys = names.map((name) => {
    const [a, b] = [keyColumn(left.columns, name), keyColumn(right.columns, name)];
    return { a, b, condition: context.binder([]).compare('=', a, b) };
  });
  const conditions = keys.map(({ condition }) => condition);
  const merged: MergedColumn[] = [];
  const front = keys.map(({ a, b, condition }): NamedColumn => {
    if (type !== 'full') {
      const kept = type === 'right' ? b : a;
      return both.find(({ column }) => column === kept.index)!;
    }
    const { left: x, right: y } = equalSides(condition)!;
    const column = context.types.push(x.type) - 1;
    merged.push({ column, left: x, right: y });
    return { name: a.name, type: x.type, column };
  });
  const source = joined(type, left, right, conditions, merged);
  const keyIndexes = new Set(keys.flatMap(({ a, b }) => [a.index, b.index]));
  const [hidden, others] = partition(
    (isHalf ? left.columns : both).filter((column) => !front.includes(column)),
    ({ column }) => keyIndexes.has(column),
  );
  const columns = [
    ...front,
    ...hidden.map((column) => ({ ...column, isHidden: true })),
    ...others,
  ];
  return { source, columns };
}

function joined(
  type: Exclude<JoinType, 'cross'>,
  left: Relation,
  right: Relation,
  conditions: readonly Expression[],
  merged: readonly MergedColumn[],
): Source {
  const isHalf = type === 'semi' || type === 'anti';
  const columns = new Set([
    ...left.source.columns,
    ...(isHalf ? [] : right.source.columns),
    ...merged.map(({ column }) => column),
  ]);
  return {
    kind: 'join',
    type,
    left: left.source,
    right: right.source,
    conditions,
    merged,
    columns,
  };
}

function commonNames(left: readonly NamedColumn[], right: readonly NamedColumn[]): string[] {
  const visible = (columns: readonly NamedColumn[]) =>
    columns.filter((column) => !column.isHidden).map(({ name }) => name);
  const names = new Set(visible(right));
  return visible(left).filter((name) => names.has(name));
}

function keyColumn(columns: readonly NamedColumn[], name: string): ColumnReference {
  const found = findColumn(columns, [name]);
  if (!found) {
    throw new SqlError(`The column ${name} of USING is not on both sides of the join`);
  }
  return found.column as ColumnReference;
}

/** The conditions that a condition with AND consists of. */
export function conjuncts(condition: Expression): Expression[] {
  return condition instanceof VectorExpression && condition.name === 'and'
    ? condition.children.flatMap(conjuncts)
    : [condition];
}

/**
 * Decides how to join tables and where to check conditions: as early as possible, and as the key
 * of a hash join where a condition asks for equal values.
 */
export function planSource(source: Source, conditions: readonly Expression[]): Plan {
  // Conditions on values from outside stay on top, so that everything below runs only once.
  const [above, own] = partition(conditions, readsOuter);
  return filtered(joinSource(source, own), above);
}

/** Keeps the rows that meet all conditions. Subqueries only see what the others leave over. */
export function filtered(plan: Plan, conditions: readonly Expression[]): Plan {
  const [queries, plain] = partition(conditions, holdsQuery);
  return [plain, queries].reduce(
    (input, part) => (part.length === 0 ? input : new FilterPlan(input, part)),
    plan,
  );
}

function joinSource(source: Source, conditions: readonly Expression[]): Plan {
  if (source.kind === 'table') {
    return filtered(source.plan, conditions);
  }
  if (source.type === 'inner') {
    return joinInner(source, conditions);
  }
  const { type, left, right, merged } = source;
  const isOn = (side: Source) => (condition: Expression) => reads(condition, side.columns);
  // Rows of the side that is kept in full can be left out early, but not because of ON.
  const [forLeft, notLeft] =
    type === 'right' || type === 'full' ? [[], conditions] : partition(conditions, isOn(left));
  const [forRight, above] =
    type === 'right' ? partition(notLeft, isOn(right)) : [[], notLeft];
  const [onRight, notRight] =
    type === 'right' || type === 'full'
      ? [[], source.conditions]
      : partition(source.conditions, isOn(right));
  const [onLeft, both] =
    type === 'right' || type === 'semi' ? partition(notRight, isOn(left)) : [[], notRight];
  const plan = joinPlans(
    type,
    { plan: joinSource(left, [...forLeft, ...onLeft]), columns: left.columns },
    { plan: joinSource(right, [...forRight, ...onRight]), columns: right.columns },
    both,
    merged,
  );
  return filtered(plan, above);
}

/** Joins the tables of inner joins one after the other, those with equal keys first. */
function joinInner(source: Source, conditions: readonly Expression[]): Plan {
  const { tables, on } = flatten(source);
  let open = [...on, ...conditions];
  const sides = tables.map((table) => {
    const [own, rest] = partition(open, (condition) => reads(condition, table.columns));
    open = rest;
    return { plan: joinSource(table, own), columns: table.columns };
  });
  let [current] = sides;
  const waiting = sides.slice(1);
  while (waiting.length > 0) {
    const next = Math.max(
      waiting.findIndex((side) =>
        open.some((condition) => keyBetween(condition, current.columns, side.columns)),
      ),
      0,
    );
    const [side] = waiting.splice(next, 1);
    const columns = new Set([...current.columns, ...side.columns]);
    const [now, later] = partition(open, (condition) => reads(condition, columns));
    open = later;
    current = { plan: joinPlans('inner', current, side, now, []), columns };
  }
  return filtered(current.plan, open);
}

function flatten(source: Source): {
  readonly tables: readonly Source[];
  readonly on: readonly Expression[];
} {
  if (source.kind === 'table' || source.type !== 'inner') {
    return { tables: [source], on: [] };
  }
  const [left, right] = [flatten(source.left), flatten(source.right)];
  return {
    tables: [...left.tables, ...right.tables],
    on: [...left.on, ...right.on, ...source.conditions],
  };
}

interface Side {
  readonly plan: Plan;
  readonly columns: Needed;
}

function joinPlans(
  kind: JoinKind,
  left: Side,
  right: Side,
  on: readonly Expression[],
  merged: readonly MergedColumn[],
): Plan {
  const keys: KeyPair[] = [];
  const conditions: Expression[] = [];
  for (const condition of on) {
    const key = keyBetween(condition, left.columns, right.columns);
    if (key) {
      keys.push(key);
    } else {
      conditions.push(condition);
    }
  }
  const options = {
    kind,
    keys,
    conditions,
    leftColumns: left.columns,
    rightColumns: right.columns,
    merged,
  };
  return new JoinPlan(left.plan, right.plan, options, left.plan.types);
}

/** The sides of a condition that compares one side of a join with the other. */
function keyBetween(condition: Expression, left: Needed, right: Needed): KeyPair | undefined {
  const sides = equalSides(condition);
  if (!sides) {
    return undefined;
  }
  const { left: a, right: b, nullSafe } = sides;
  if (readsSome(a, left) && readsSome(b, right)) {
    return sides;
  }
  return readsSome(b, left) && readsSome(a, right) ? { left: b, right: a, nullSafe } : undefined;
}

function readsSome(expression: Expression, columns: Needed): boolean {
  return columnsOf([expression]).size > 0 && reads(expression, columns);
}

/** Whether an expression reads no other columns than the given ones. */
function reads(expression: Expression, columns: Needed): boolean {
  return [...columnsOf([expression])].every((column) => columns.has(column));
}
