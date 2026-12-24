import type { Dataset } from '../data/dataset.ts';
import { depthError, SqlError } from '../errors.ts';
import { sqlTypeName } from '../types/data-type.ts';
import { Schema } from '../types/schema.ts';
import { allOf } from '../vector/batch.ts';
import type { Batch } from '../vector/vector.ts';
import { checkComparable } from './aggregates.ts';
import type { Expr, Query, QueryBody, SortItem } from './ast.ts';
import { Binder, equality, logical } from './bind.ts';
import { widerCommonType, widerTypeForTwo } from './coercion.ts';
import { type TimeZone, UTC } from './datetime.ts';
import { castTo, ColumnReference, constantValue, type Expression } from './expression.ts';
import { choice } from './lazy.ts';
import { parseQuery } from './parser.ts';
import {
  DistinctPlan,
  materialize,
  partition,
  type Plan,
  ProjectPlan,
  ScanPlan,
  SetPlan,
  SharedPlan,
  UnionPlan,
} from './plan.ts';
import { bindValues, planSource, renamed, type Table } from './relations.ts';
import { OuterColumns, QueryNames, type ScopeOptions } from './scopes.ts';
import {
  arrange,
  bindSelect,
  type BoundSelect,
  limited,
  orderItems,
  planSelect,
  rejectCalls,
} from './select.ts';
import {
  existsSubquery,
  isCorrelated,
  isFromOutside,
  type KeyedPlan,
  notInSubquery,
  readsOuter,
  type RowSource,
  splitCorrelation,
  valueSubquery,
} from './subqueries.ts';
import { shapeOf } from './walk.ts';
import type { OrderKey } from './windows.ts';

export interface QueryOptions {
  /** The tables a query can read; their names are looked up regardless of case. */
  readonly tables: Readonly<Record<string, Dataset<any>>>;
  /** The zone in which timestamps are read and shown. Default: UTC. */
  readonly timeZone?: TimeZone;
}

export interface QueryResult {
  readonly schema: Schema;
  readonly batch: Batch;
}

/** Runs a SELECT statement with the results that Spark SQL gives. */
export async function runQuery(sql: string, options: QueryOptions): Promise<QueryResult> {
  try {
    return await run(sql, options);
  } catch (error) {
    throw depthError(error);
  }
}

async function run(sql: string, options: QueryOptions): Promise<QueryResult> {
  const { timeZone = UTC } = options;
  const query = parseQuery(sql, timeZone);
  const tables = new Map(
    Object.entries(options.tables).map(([name, dataset]) => [name.toLowerCase(), dataset]),
  );
  const { plan, columns } = new QueryBinder(tables, timeZone).bind(query);
  const schema = new Schema(columns.map(({ name, type }) => ({ name, type, nullable: true })));
  const needed = allOf(plan.types);
  plan.announce(needed);
  return { schema, batch: await materialize(plan, needed) };
}

interface BoundQuery extends Table {
  /** The SELECT that a query consists of when there is no LIMIT. */
  readonly select?: BoundSelect;
}

interface Subqueries {
  /** Tells them apart. */
  count: number;
  /** The columns that each of them reads from outside. */
  readonly outside: Map<Query, OuterColumns['found']>;
}

type SubqueryExpr = Parameters<ScopeOptions['subquery']>[0];

/** Resolves queries that see the same tables. */
class QueryBinder {
  readonly #tables: ReadonlyMap<string, Dataset<any>>;
  /** Finds the tables that WITH defines. */
  readonly #commonTables: ReadonlyMap<string, () => Table>;
  readonly #zone: TimeZone;
  readonly #now: number;
  /** Shared by all binders of a query. */
  readonly #subqueries: Subqueries;

  constructor(
    tables: ReadonlyMap<string, Dataset<any>>,
    zone: TimeZone,
    commonTables: ReadonlyMap<string, () => Table> = new Map(),
    now = Date.now() * 1000,
    subqueries: Subqueries = { count: 0, outside: new Map() },
  ) {
    this.#tables = tables;
    this.#zone = zone;
    this.#commonTables = commonTables;
    this.#now = now;
    this.#subqueries = subqueries;
  }

  /** Resolves a query; names it does not know are looked up in the query around it. */
  bind(query: Query, outer?: OuterColumns): BoundQuery {
    if (query.with.length > 0) {
      return this.#withCommonTables(query, outer).bind({ ...query, with: [] }, outer);
    }
    const { body, orderBy } = query;
    const limit = this.#rowCount(query.limit, 'LIMIT');
    const offset = this.#rowCount(query.offset, 'OFFSET');
    if (body.kind === 'select') {
      const select = bindSelect(body, orderBy, {
        zone: this.#zone,
        now: this.#now,
        outer,
        table: (name) => this.#table(name),
        query: (inner) => this.bind(inner, outer),
        subquery: (expr, binder) => this.#subquery(expr, binder),
        outside: (inner) => this.#subqueries.outside.get(inner) ?? new Map(),
      });
      return {
        columns: outputColumns(select),
        plan: planSelect(select, { limit, offset }),
        select: limit === undefined && offset === undefined ? select : undefined,
      };
    }
    const { plan, columns } = this.#bindBody(body, outer);
    if (orderBy.length === 0) {
      return { columns, plan: limited(plan, { limit, offset }) };
    }
    const outputs = columns.map(({ name, type }, i) => new ColumnReference(i, name, type));
    const order = this.#bindOrder(orderBy, outputs, outer);
    return { columns, plan: arrange(plan, outputs, order, { limit, offset }) };
  }

  #withCommonTables(query: Query, outer: OuterColumns | undefined): QueryBinder {
    const known = new Map(this.#commonTables);
    const names = new Set<string>();
    for (const { name, columns, query: inner } of query.with) {
      if (names.has(name)) {
        throw new SqlError(`WITH defines the table ${name} twice`);
      }
      names.add(name);
      const key = name.toLowerCase();
      const binder = this.#withTables(new Map(known));
      const bind = (): Table => {
        const bound = binder.bind(inner, outer);
        const renamedTo = renamed(bound.columns, columns, name);
        return {
          plan: bound.plan,
          columns: bound.columns.map((column, i) => ({ ...column, name: renamedTo[i] })),
        };
      };
      const table = bind();
      if (isCorrelated(table.plan)) {
        known.set(key, bind);
      } else {
        const shared = { ...table, plan: new SharedPlan(table.plan) };
        known.set(key, () => shared);
      }
    }
    return this.#withTables(known);
  }

  #withTables(commonTables: ReadonlyMap<string, () => Table>): QueryBinder {
    return new QueryBinder(this.#tables, this.#zone, commonTables, this.#now, this.#subqueries);
  }

  #table(name: string): Table {
    const key = name.toLowerCase();
    const common = this.#commonTables.get(key);
    if (common) {
      return common();
    }
    const dataset = this.#tables.get(key);
    if (!dataset) {
      const names = [...this.#tables.keys(), ...this.#commonTables.keys()];
      const known = names.length === 0 ? '' : ` among ${names.join(', ')}`;
      throw new SqlError(`There is no table named ${name}${known}`);
    }
    const { fields } = dataset.schema;
    const types = fields.map(({ type }) => type);
    return {
      plan: new ScanPlan(dataset, types),
      columns: fields.map(({ name: column, type }) => ({ name: column, type })),
    };
  }

  #rowCount(expr: Expr | undefined, clause: string): number | undefined {
    if (!expr) {
      return undefined;
    }
    const value = this.#binder(`${clause}`).bind(expr);
    if (!value.foldable || value.type.name !== 'integer') {
      throw new SqlError(`${clause} must be a constant integer`);
    }
    const count = constantValue(value) as number | null;
    if (count === null || count < 0) {
      throw new SqlError(`${clause} must be 0 or more`);
    }
    return count;
  }

  #binder(where: string, columns: readonly Expression[] = [], outer?: OuterColumns): Binder {
    const names = new QueryNames({
      columns: (columns as readonly ColumnReference[]).map(({ name, type, index }) => ({
        name,
        type,
        column: index,
      })),
      width: columns.length,
      outer,
      call: rejectCalls(where),
      subquery: (expr, binder) => this.#subquery(expr, binder),
    });
    return new Binder(names, this.#zone, this.#now);
  }

  #bindOrder(
    orderBy: readonly SortItem[],
    outputs: readonly ColumnReference[],
    outer: OuterColumns | undefined,
  ): OrderKey[] {
    const binder = this.#binder('ORDER BY', outputs, outer);
    return orderItems(orderBy, outputs).map(({ item, position }) => {
      const { expr, descending, nullsFirst } = item;
      const expression = position === undefined ? binder.bind(expr) : outputs[position];
      checkComparable('ORDER BY', [expression.type]);
      return { expression, descending, nullsFirst };
    });
  }

  #bindBody(body: QueryBody, outer: OuterColumns | undefined): BoundQuery {
    switch (body.kind) {
      case 'select':
        return this.bind({ with: [], body, orderBy: [] }, outer);
      case 'nested':
        return this.bind(body.query, outer);
      case 'values':
        return bindValues(body.rows, this.#binder('VALUES', [], outer));
      case 'set':
        return this.#bindSet(body, outer);
    }
  }

  #bindSet(
    { op, all, left, right }: Extract<QueryBody, { kind: 'set' }>,
    outer: OuterColumns | undefined,
  ): BoundQuery {
    const sides = [this.#bindBody(left, outer), this.#bindBody(right, outer)];
    const [a, b] = sides.map((side) => side.columns);
    const name = op.toUpperCase();
    if (a.length !== b.length) {
      throw new SqlError(`${name} needs equally many columns, not ${a.length} and ${b.length}`);
    }
    const columns = a.map((column, i) => {
      const type = widerCommonType([column.type, b[i].type]);
      if (!type) {
        const types = [column.type, b[i].type].map(sqlTypeName).join(' and ');
        throw new SqlError(`Column ${i + 1} of ${name} has the types ${types}`);
      }
      return { name: column.name, type };
    });
    if (op !== 'union' || !all) {
      checkComparable(name, columns.map(({ type }) => type));
    }
    const [first, second] = sides.map(({ plan }) => this.#convert(plan, columns));
    if (op !== 'union') {
      return { columns, plan: new SetPlan(op, all, first, second) };
    }
    const plan = new UnionPlan([first, second]);
    return { columns, plan: all ? plan : new DistinctPlan(plan) };
  }

  #convert(plan: Plan, columns: Table['columns']): Plan {
    const outputs = columns.map(({ name, type }, i) =>
      castTo(new ColumnReference(i, name, plan.types[i]), type, this.#zone),
    );
    return outputs.every((output) => output instanceof ColumnReference)
      ? plan
      : new ProjectPlan(plan, outputs);
  }

  #subquery(expr: SubqueryExpr, binder: Binder): Expression {
    const key = shapeOf(expr);
    const outer = new OuterColumns(binder.names, `query:${++this.#subqueries.count}`);
    this.#subqueries.outside.set(expr.query, outer.found);
    if (expr.kind === 'in-query') {
      return this.#inQuery(expr, binder, outer, key);
    }
    const query = this.bind(expr.query, outer);
    if (expr.kind === 'exists') {
      return existsSubquery(key, outer.references, rowSource(query));
    }
    if (query.columns.length !== 1) {
      throw new SqlError(
        `A subquery that is used as a value must have one column, not ${query.columns.length}`,
      );
    }
    return valueSubquery(key, outer.references, query.plan, lookupPlan(query));
  }

  #inQuery(
    { value, query: inner, negated }: Extract<SubqueryExpr, { kind: 'in-query' }>,
    binder: Binder,
    outer: OuterColumns,
    key: string,
  ): Expression {
    const values = value.kind === 'row' ? value.fields : [value];
    const bound = values.map((part) => binder.bind(part));
    const query = this.bind(inner, outer);
    if (query.columns.length !== values.length) {
      throw new SqlError(
        `The number of columns in the subquery of IN must be ${values.length}, ` +
          `not ${query.columns.length}`,
      );
    }
    const isSimple = matchable(query) !== undefined;
    const comparisons = bound.map((part, i) => {
      const { name, type } = query.columns[i];
      const item = isSimple
        ? query.select!.items[i].expression
        : new ColumnReference(i, name, type);
      const common = widerTypeForTwo(part.type, type);
      if (!common) {
        throw new SqlError(
          `IN cannot compare ${sqlTypeName(part.type)} with ${sqlTypeName(type)}`,
        );
      }
      const [left, right] = [outer.refer(part), item].map((side) =>
        castTo(side, common, this.#zone),
      );
      return binder.compare('=', left, right);
    });
    const source = rowSource(query);
    if (negated) {
      return notInSubquery(key, outer.references, source, comparisons);
    }
    const conditions = [...source.conditions, ...comparisons];
    return existsSubquery(key, outer.references, { ...source, conditions });
  }
}

function outputColumns({ items }: BoundSelect): Table['columns'] {
  return items.map(({ name, expression }, i) => {
    const twin = items.findIndex(
      (other) => other.name === name && other.expression.key === expression.key,
    );
    return { name, type: expression.type, twin: twin === i ? undefined : twin };
  });
}

/** The SELECT of a query whose rows are plain rows of its tables. */
function matchable({ select }: BoundQuery): BoundSelect | undefined {
  return select && !select.grouping && select.windows.length === 0 ? select : undefined;
}

/**
 * The rows that a subquery with EXISTS or IN looks at. Its conditions on values from outside are
 * kept apart where possible, so that the rows have to be read only once.
 */
function rowSource(query: BoundQuery): RowSource {
  const select = matchable(query);
  if (select) {
    const outside = select.where.filter(readsOuter);
    const inside = select.where.filter((condition) => !readsOuter(condition));
    return { plan: planSource(select.source, inside), conditions: outside };
  }
  // Like Spark, this finds no row at all, not even a count of 0, for a key that does not occur.
  const keyed = query.select && keyedPlan(query.select);
  return keyed
    ? { plan: keyed.plan, conditions: keyed.conditions }
    : { plan: query.plan, conditions: [] };
}

/** The same for a subquery that is used as a value, which has one row for every key. */
function lookupPlan({ select }: BoundQuery): KeyedPlan | undefined {
  if (select?.grouping?.keys.length !== 0 || select.where.some(isFromOutside)) {
    return undefined;
  }
  const { having, items } = select;
  if (having.length === 0) {
    return keyedPlan(select);
  }
  // A key without rows has another value than one that HAVING leaves out, which gets NULL.
  const [{ name, expression }] = items;
  const kept = having.reduce((a, b) => logical('and', a, b));
  const value = choice('case', [kept], [expression], expression.type);
  return keyedPlan({ ...select, having: [], items: [{ name, expression: value }] });
}

/**
 * Turns `(SELECT max(x) FROM t WHERE t.key = outer.key)` into one query grouped by the key.
 */
function keyedPlan(select: BoundSelect): KeyedPlan | undefined {
  if (!select.grouping || select.grouping.sets || select.windows.length > 0) {
    return undefined;
  }
  const { grouping, having, items, order } = select;
  const [outside, where] = partition(select.where, isFromOutside);
  const { keys, rest } = splitCorrelation(where);
  const others = [
    ...rest,
    ...having,
    ...items.map(({ expression }) => expression),
    ...order.map(({ expression }) => expression),
    ...grouping.keys.map(({ expression }) => expression),
    ...grouping.aggregates.flatMap(({ aggregate, filter }) => [
      ...aggregate.args,
      ...(filter ? [filter] : []),
    ]),
  ];
  if (
    keys.length + outside.length === 0 ||
    others.some(readsOuter) ||
    isCorrelated(planSource(select.source, []))
  ) {
    return undefined;
  }
  const inner = keys.map(({ right }) => right);
  const equalKeys = keys.map((key, i) => {
    const column = new ColumnReference(items.length + i, 'key', key.right.type);
    return equality({ ...key, right: column });
  });
  return {
    keys,
    conditions: [...outside, ...equalKeys],
    plan: planSelect({ ...select, where: rest }, { keys: inner }),
    empty: planSelect(select, { isEmpty: true }),
  };
}
