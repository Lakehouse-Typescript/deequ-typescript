import { SqlError } from '../errors.ts';
import { BYTE, type DataType, LONG, sqlTypeName } from '../types/data-type.ts';
import {
  type Aggregate,
  bindAggregate,
  bindArguments,
  checkComparable,
  isAggregate,
} from './aggregates.ts';
import { type AggregateColumn, AggregatePlan, type Grouping } from './aggregation.ts';
import type { CallExpr, Expr, SelectBody, SortItem } from './ast.ts';
import { Binder } from './bind.ts';
import type { TimeZone } from './datetime.ts';
import { ColumnReference, type Expression, Literal, RowExpression, visit } from './expression.ts';
import { columnName, type NamingContext } from './naming.ts';
import {
  DistinctPlan,
  EmptyPlan,
  LimitPlan,
  type Plan,
  ProjectPlan,
  SortPlan,
  ValuesPlan,
} from './plan.ts';
import {
  bindRelation,
  conjuncts,
  filtered,
  planSource,
  type Relation,
  type Source,
  type Table,
} from './relations.ts';
import {
  type NamedColumn,
  type OuterColumns,
  QueryNames,
  type ScopeOptions,
  starColumns,
} from './scopes.ts';
import { countParts } from './walk.ts';
import {
  bindWindow,
  isWindowOnly,
  type OrderKey,
  planWindows,
  type WindowColumn,
} from './windows.ts';

/** What a SELECT needs from the query around it. */
export interface SelectContext {
  readonly zone: TimeZone;
  readonly now: number;
  readonly outer?: OuterColumns;
  readonly table: (name: string) => Table;
  readonly query: (query: Extract<Expr, { kind: 'subquery' }>['query']) => Table;
  readonly subquery: ScopeOptions['subquery'];
  readonly outside: NamingContext['outside'];
}

export interface OutputItem {
  readonly name: string;
  readonly expression: Expression;
}

/** A SELECT whose names and types are known. */
export interface BoundSelect {
  /**
   * The types of all places in a row: first the columns of the tables, then the keys and results
   * of the grouping and the window functions.
   */
  readonly types: DataType[];
  readonly source: Source;
  readonly where: readonly Expression[];
  readonly grouping?: Grouping;
  readonly having: readonly Expression[];
  readonly windows: readonly WindowColumn[];
  readonly items: readonly OutputItem[];
  readonly distinct: boolean;
  /** With DISTINCT these expressions read the items, otherwise the same as the items do. */
  readonly order: readonly OrderKey[];
}

/** A column of the result instead of one of the input. */
class OutputReference extends ColumnReference {}

type Item = { readonly name: string } & (
  | { readonly expr: Expr }
  | { readonly column: NamedColumn }
);

const GROUPING_FUNCTIONS = ['grouping', 'grouping_id'];

function isAggregateCall(expr: Expr): boolean {
  return (
    expr.kind === 'call' &&
    expr.over === undefined &&
    (isAggregate(expr.name) || GROUPING_FUNCTIONS.includes(expr.name))
  );
}

function isSubquery({ kind }: Expr): boolean {
  return kind === 'subquery' || kind === 'exists' || kind === 'in-query';
}

function hasAggregate(expr: Expr): boolean {
  return countParts(expr, isAggregateCall) > 0;
}

export function bindSelect(
  body: SelectBody,
  orderBy: readonly SortItem[],
  context: SelectContext,
): BoundSelect {
  return new SelectBinder(body, orderBy, context).bind();
}

class SelectBinder {
  readonly #body: SelectBody;
  readonly #orderBy: readonly SortItem[];
  readonly #context: SelectContext;
  readonly #types: DataType[] = [];
  #columns: readonly NamedColumn[] = [];
  /** The number of columns that the tables have. */
  #inputWidth = 0;
  /** A number of places that is enough for everything that can be computed on the way. */
  #width = 0;
  #isGrouped = false;
  readonly #keys: { expression: Expression; column: number }[] = [];
  #sets: readonly (readonly number[])[] | undefined;
  #idColumn: number | undefined;
  readonly #aggregates = new Map<string, AggregateColumn>();
  readonly #windows = new Map<string, WindowColumn>();
  #isInWindow = false;
  /** The kinds of expressions, apart from columns, that may have been computed before. */
  readonly #shapes = new Set<Expr['kind']>();
  readonly #aliases = new Map<string, Expression[]>();

  constructor(body: SelectBody, orderBy: readonly SortItem[], context: SelectContext) {
    this.#body = body;
    this.#orderBy = orderBy;
    this.#context = context;
  }

  bind(): BoundSelect {
    const { where, having, distinct, groupingSets } = this.#body;
    const { source, columns } = this.#bindFrom();
    this.#columns = columns;
    this.#inputWidth = this.#types.length;
    const items = this.#body.items.flatMap((item) => this.#expand(item));
    this.#width = this.#inputWidth + this.#countComputed(items);
    const conditions = where
      ? conjuncts(this.#input('WHERE').bindCondition(where, 'WHERE'))
      : [];
    this.#isGrouped =
      having !== undefined ||
      this.#body.groupByAll ||
      this.#body.groupBy.length > 0 ||
      groupingSets !== undefined ||
      items.some((item) => 'expr' in item && hasAggregate(item.expr));
    if (this.#isGrouped) {
      this.#bindKeys(items);
    }
    const outputs = this.#bindItems(items);
    const kept = having ? conjuncts(this.#bindHaving(having)) : [];
    const order = this.#bindOrder(outputs);
    this.#checkGrouped([...outputs.map(({ expression }) => expression), ...kept]);
    if (distinct) {
      checkComparable('DISTINCT', outputs.map(({ expression }) => expression.type));
    } else {
      this.#checkGrouped(order.map(({ expression }) => expression));
    }
    return {
      types: this.#types,
      source,
      where: conditions,
      grouping: this.#isGrouped
        ? {
            keys: this.#keys,
            sets: this.#sets,
            idColumn: this.#idColumn,
            aggregates: [...this.#aggregates.values()],
          }
        : undefined,
      having: kept,
      windows: [...this.#windows.values()],
      items: outputs,
      distinct,
      order,
    };
  }

  #bindFrom(): Relation {
    const { from } = this.#body;
    if (!from) {
      const plan = new ValuesPlan([[]], this.#types);
      return { source: { kind: 'table', plan, columns: new Set() }, columns: [] };
    }
    const { table, query } = this.#context;
    return bindRelation(from, {
      types: this.#types,
      table,
      query,
      binder: (columns) => {
        // Lambda parameters are placed behind the columns there are so far.
        const width = this.#types.length;
        return this.#binder({ columns, width, call: rejectCalls('a FROM clause') });
      },
    });
  }

  #binder(options: Omit<ScopeOptions, 'subquery' | 'outer'>): Binder {
    const { zone, now, outer, subquery } = this.#context;
    return new Binder(new QueryNames({ ...options, outer, subquery }), zone, now);
  }

  /** Resolves expressions that are evaluated before rows are grouped. */
  #input(where: string, alias?: ScopeOptions['alias']): Binder {
    return this.#binder({
      columns: this.#columns,
      width: this.#width,
      alias,
      call: rejectCalls(where),
    });
  }

  #nameOf(expr: Expr): string {
    const { zone, outside } = this.#context;
    return columnName(expr, {
      zone,
      windows: this.#body.windows,
      star: (qualifier) => starColumns(this.#columns, qualifier).map(({ name }) => name),
      outside,
    });
  }

  /** Replaces `*` by the columns it stands for. */
  #expand(expr: Expr): Item[] {
    if (expr.kind === 'call' && expr.isBare) {
      const column = this.#columns.find(({ name }) => name.toLowerCase() === expr.name);
      return [{ name: column?.name ?? this.#nameOf(expr), expr }];
    }
    if (expr.kind !== 'star') {
      return [{ name: this.#nameOf(expr), expr }];
    }
    const columns = starColumns(this.#columns, expr.qualifier);
    if (columns.length > 0) {
      return columns.map((column) => ({ name: column.name, column }));
    }
    if (expr.qualifier.length === 0) {
      throw new SqlError('SELECT * needs a table with columns');
    }
    // Not a table, so it has to be a column with fields.
    const base: Expr = { kind: 'column', parts: expr.qualifier };
    const { type } = this.#input('SELECT').bind(base);
    if (type.name !== 'struct') {
      throw new SqlError(`Cannot take the fields of ${sqlTypeName(type)}`);
    }
    return type.fields.map(({ name }) => ({ name, expr: { kind: 'field', base, name } }));
  }

  #countComputed(items: readonly Item[]): number {
    const { having, groupBy, windows } = this.#body;
    const exprs = [
      ...[...windows.values()].flatMap(({ partitionBy, orderBy }) => [
        ...partitionBy,
        ...orderBy.map(({ expr }) => expr),
      ]),
      ...items.flatMap((item) => ('expr' in item ? [item.expr] : [])),
      ...(having ? [having] : []),
      ...this.#orderBy.map(({ expr }) => expr),
    ];
    const calls = exprs.map((expr) => countParts(expr, (part) => part.kind === 'call'));
    return calls.reduce((a, b) => a + b, items.length + groupBy.length + 1);
  }

  /** Finds a place for something that is computed on the way. */
  #place(type: DataType): number {
    return this.#types.push(type) - 1;
  }

  #bindKeys(items: readonly Item[]): void {
    const { groupBy, groupByAll, groupingSets } = this.#body;
    const alias = (name: string): Expression | undefined => {
      const item = items.find((other) => 'expr' in other && other.name.toLowerCase() === name);
      return item && this.#bindKeyItem(item);
    };
    const binder = this.#input('GROUP BY', alias);
    const keys = groupByAll
      ? items
          .filter((item) => 'column' in item || !hasAggregate(item.expr))
          .map((item) => this.#bindKeyItem(item))
      : groupBy.map((expr) => {
          const position = ordinal(expr);
          if (position !== undefined) {
            return this.#bindKeyItem(itemAt(items, position, 'GROUP BY'));
          }
          this.#remember(expr);
          return binder.bind(expr);
        });
    const positions = keys.map((expression) => this.#addKey(expression));
    if (groupingSets) {
      this.#idColumn = this.#place(LONG);
      this.#sets = groupingSets.map((set) => set.map((key) => positions[key]));
    }
  }

  /** Adds a grouping expression that is not there yet and gives its position. */
  #addKey(expression: Expression): number {
    checkComparable('GROUP BY', [expression.type]);
    const index = this.#keys.findIndex((key) => key.expression.key === expression.key);
    return index < 0
      ? this.#keys.push({ expression, column: this.#place(expression.type) }) - 1
      : index;
  }

  #bindKeyItem(item: Item): Expression {
    if ('column' in item) {
      return reference(item.column);
    }
    this.#remember(item.expr);
    return this.#input('GROUP BY').bind(item.expr);
  }

  /** Notes the shape of an expression whose value will be there later on. */
  #remember(expr: Expr): void {
    if (expr.kind === 'alias') {
      this.#remember(expr.expr);
    } else if (expr.kind !== 'column' && expr.kind !== 'literal') {
      this.#shapes.add(expr.kind);
    }
  }

  #bindItems(items: readonly Item[]): OutputItem[] {
    const binder = this.#output({ alias: (name) => this.#lateralAlias(name) });
    return items.map((item) => {
      const expression =
        'column' in item
          ? this.#computed(reference(item.column))
          : binder.bind(item.expr);
      if ('expr' in item && item.expr.kind === 'alias') {
        const name = item.name.toLowerCase();
        this.#aliases.set(name, [...(this.#aliases.get(name) ?? []), expression]);
      }
      // What a subquery reads from outside is only known now.
      const isKnown = 'column' in item || countParts(item.expr, isSubquery) === 0;
      return { name: isKnown ? item.name : this.#nameOf(item.expr), expression };
    });
  }

  /** The value of an item before the current one with this alias. */
  #lateralAlias(name: string): Expression | undefined {
    const found = this.#aliases.get(name);
    if (found && found.length > 1) {
      throw new SqlError(`The alias ${name} is ambiguous`);
    }
    return this.#isInWindow ? undefined : found?.[0];
  }

  /** Resolves expressions that are evaluated after rows are grouped. */
  #output(
    options: Pick<ScopeOptions, 'alias' | 'first' | 'isUsable'>,
    replace = (expression: Expression) => this.#computed(expression),
  ): Binder {
    const plain = this.#input('GROUP BY');
    return this.#binder({
      ...options,
      columns: this.#columns,
      width: this.#width,
      call: (call, binder) => this.#call(call, binder),
      replace,
      computed: (expr) => {
        if (!this.#shapes.has(expr.kind)) {
          return undefined;
        }
        const expression = attempt(() => plain.bind(expr));
        const replaced = expression && replace(expression);
        return replaced === expression ? undefined : replaced;
      },
    });
  }

  /**
   * The place where a grouping expression was computed, or the expression itself. A constant is
   * different from its grouped value only when some grouping sets leave it out.
   */
  #computed(expression: Expression): Expression {
    if (expression instanceof Literal && this.#sets === undefined) {
      return expression;
    }
    const key = this.#keys.find((other) => other.expression.key === expression.key);
    return key ? new ColumnReference(key.column, 'key', expression.type) : expression;
  }

  #bindHaving(having: Expr): Expression {
    const binder = this.#output({
      alias: (name) => this.#aliases.get(name)?.[0],
      isUsable: (column) => this.#computed(column) !== column,
    });
    const condition = binder.bindCondition(having, 'HAVING');
    visit(condition, (part) => {
      if (part instanceof ColumnReference && this.#isWindowColumn(part.index)) {
        throw new SqlError('A window function is not possible in HAVING');
      }
    });
    return condition;
  }

  #isWindowColumn(column: number): boolean {
    return [...this.#windows.values()].some((window) => window.column === column);
  }

  #bindOrder(outputs: readonly OutputItem[]): OrderKey[] {
    const { distinct, items } = this.#body;
    if (distinct) {
      items.forEach((item) => this.#remember(item));
    }
    const toOutput = (expression: Expression): Expression => {
      const computed = this.#computed(expression);
      const index = outputs.findIndex((item) => item.expression.key === computed.key);
      return index < 0 || computed instanceof Literal
        ? computed
        : new OutputReference(index, outputs[index].name, computed.type);
    };
    const first = (name: string) => findOutput(outputs, name);
    const binder = distinct ? this.#output({ first }, toOutput) : this.#output({ first });
    return orderItems(this.#orderBy, outputs).map(({ item, position }) => {
      const { expr, descending, nullsFirst } = item;
      const given = position === undefined ? binder.bind(expr) : outputs[position].expression;
      const expression = distinct && position !== undefined ? toOutput(given) : given;
      checkComparable('ORDER BY', [expression.type]);
      if (distinct) {
        checkSelected(expression);
      }
      return { expression, descending, nullsFirst };
    });
  }

  /** Handles aggregate and window functions among the output expressions. */
  #call(call: CallExpr, binder: Binder): Expression | undefined {
    if (call.over) {
      return this.#window(call, binder);
    }
    if (GROUPING_FUNCTIONS.includes(call.name)) {
      return this.#grouping(call);
    }
    if (!isAggregate(call.name)) {
      if (isWindowOnly(call.name)) {
        throw new SqlError(`${call.name} needs an OVER clause`);
      }
      return undefined;
    }
    if (!this.#isGrouped) {
      throw new SqlError(`The aggregate ${call.name} is not possible here without GROUP BY`);
    }
    const arguments_ = this.#input('the argument of an aggregate');
    const aggregate = resolveAggregate(call, arguments_);
    if (call.distinct) {
      checkComparable('DISTINCT', aggregate.args.map(({ type }) => type));
    }
    const filter = call.filter && arguments_.bindCondition(call.filter, 'FILTER');
    const key = aggregateKey(call, arguments_, filter);
    let column = this.#aggregates.get(key);
    if (!column) {
      const place = this.#place(aggregate.type);
      column = { aggregate, distinct: call.distinct, filter, column: place };
      this.#aggregates.set(key, column);
    }
    return new ColumnReference(column.column, call.name, aggregate.type);
  }

  #window(call: CallExpr, binder: Binder): Expression {
    const isNested = this.#isInWindow;
    this.#isInWindow = true;
    const bound = bindWindow(call, binder, this.#body.windows, (inner) =>
      isAggregate(inner.name) ? resolveAggregate(inner, binder) : undefined,
    );
    this.#isInWindow = isNested;
    this.#checkGrouped([
      ...bound.args,
      ...bound.partition,
      ...bound.order.map(({ expression }) => expression),
    ]);
    let window = this.#windows.get(bound.key);
    if (!window) {
      window = { ...bound, column: this.#place(bound.type) };
      this.#windows.set(bound.key, window);
    }
    return new ColumnReference(window.column, call.name, bound.type);
  }

  /** `grouping(key)` and `grouping_id(...)`. */
  #grouping({ name, args }: CallExpr): Expression {
    if (this.#idColumn === undefined) {
      throw new SqlError(`${name} needs a GROUP BY with GROUPING SETS, CUBE or ROLLUP`);
    }
    const id = new ColumnReference(this.#idColumn, name, LONG);
    const binder = this.#input(name);
    const positions = args.map((arg) => {
      const { key } = binder.bind(arg);
      return this.#keys.findIndex(({ expression }) => expression.key === key);
    });
    if (name === 'grouping_id') {
      const isWhole = positions.length === this.#keys.length && positions.every((p, i) => p === i);
      if (positions.length > 0 && !isWhole) {
        throw new SqlError('The arguments of grouping_id must be those of GROUP BY');
      }
      return id;
    }
    if (positions.length !== 1 || positions[0] < 0) {
      throw new SqlError('grouping takes one of the expressions in GROUP BY');
    }
    const shift = 2 ** (this.#keys.length - 1 - positions[0]);
    return new RowExpression(
      `grouping:${shift}`,
      [id],
      BYTE,
      (value: number) => Math.floor(value / shift) % 2,
    );
  }

  /** Makes sure that grouped rows are not asked for columns they no longer have. */
  #checkGrouped(expressions: readonly Expression[]): void {
    if (!this.#isGrouped) {
      return;
    }
    for (const expression of expressions) {
      visit(expression, (part) => {
        if (part instanceof ColumnReference && part.index < this.#inputWidth) {
          throw new SqlError(
            `The column ${part.name} is neither in GROUP BY nor inside an aggregate function`,
          );
        }
      });
    }
  }
}

function attempt<T>(action: () => T): T | undefined {
  try {
    return action();
  } catch (error) {
    if (error instanceof SqlError) {
      return undefined;
    }
    throw error;
  }
}

function reference({ column, name, type }: NamedColumn): ColumnReference {
  return new ColumnReference(column, name, type);
}

/** Reports aggregate and window functions at a place where there cannot be any. */
export function rejectCalls(where: string): (call: CallExpr) => undefined {
  return (call) => {
    if (call.over || isWindowOnly(call.name)) {
      throw new SqlError(`The window function ${call.name} is not possible in ${where}`);
    }
    if (isAggregateCall(call)) {
      throw new SqlError(`The aggregate ${call.name} is not possible in ${where}`);
    }
    return undefined;
  };
}

function resolveAggregate(call: CallExpr, binder: Binder): Aggregate {
  const { name, distinct, ignoreNulls = false, withinGroup } = call;
  return bindAggregate({
    name,
    args: bindArguments(call, binder),
    distinct,
    ignoreNulls,
    order: withinGroup && {
      value: binder.bind(withinGroup.expr),
      descending: withinGroup.descending,
    },
    zone: binder.zone,
  });
}

function aggregateKey(call: CallExpr, binder: Binder, filter: Expression | undefined): string {
  const { name, distinct, ignoreNulls, withinGroup } = call;
  return [
    name,
    distinct,
    ignoreNulls === true,
    bindArguments(call, binder).map((arg) => arg.key).join(),
    filter?.key,
    withinGroup && `${binder.bind(withinGroup.expr).key} ${withinGroup.descending}`,
  ].join('|');
}

/** The position that a bare number in GROUP BY or ORDER BY stands for. */
function ordinal(expr: Expr): number | undefined {
  return expr.kind === 'literal' && expr.type.name === 'integer'
    ? (expr.value as number)
    : undefined;
}

function itemAt<T>(items: readonly T[], position: number, clause: string): T {
  if (position < 1 || position > items.length) {
    throw new SqlError(
      `Position ${position} in ${clause} is not one of the ${items.length} selected columns`,
    );
  }
  return items[position - 1];
}

/** The items of ORDER BY; those that only name a selected column come with its position. */
export function orderItems(
  orderBy: readonly SortItem[],
  outputs: readonly { readonly name: string }[],
): readonly { readonly item: SortItem; readonly position?: number }[] {
  const hasAll = outputs.some(({ name }) => /^all$/i.test(name));
  if (orderBy.length === 1 && isAll(orderBy[0].expr) && !hasAll) {
    return outputs.map((_, position) => ({ item: orderBy[0], position }));
  }
  return orderBy.map((item) => {
    const position = ordinal(item.expr);
    if (position === undefined) {
      return { item };
    }
    itemAt(outputs, position, 'ORDER BY');
    return { item, position: position - 1 };
  });
}

function isAll(expr: Expr): boolean {
  return expr.kind === 'column' && expr.parts.length === 1 && /^all$/i.test(expr.parts[0]);
}

/** The selected value with a name. Like Spark, this passes over names that are not unique. */
function findOutput(outputs: readonly OutputItem[], name: string): Expression | undefined {
  const found = outputs.filter((item) => item.name.toLowerCase() === name);
  return found.every(({ expression }) => expression.key === found[0].expression.key)
    ? found[0]?.expression
    : undefined;
}

function checkSelected(expression: Expression): void {
  visit(expression, (part) => {
    if (part instanceof ColumnReference && !(part instanceof OutputReference)) {
      throw new SqlError(
        `With SELECT DISTINCT, ORDER BY can only use selected columns, not ${part.name}`,
      );
    }
  });
}

export interface PlanOptions {
  readonly limit?: number;
  readonly offset?: number;
  /** Groups by these expressions and puts them behind the items; for a SELECT without GROUP BY. */
  readonly keys?: readonly Expression[];
  /** Runs the query as if its tables had no rows. */
  readonly isEmpty?: boolean;
}

export function planSelect(select: BoundSelect, options: PlanOptions = {}): Plan {
  const { types, source, where, having, windows, items, distinct, order } = select;
  const { keys = [] } = options;
  let plan = options.isEmpty ? new EmptyPlan(types) : planSource(source, where);
  const added = keys.map((expression) => ({
    expression,
    column: types.push(expression.type) - 1,
  }));
  if (select.grouping) {
    const grouping = { ...select.grouping, keys: [...select.grouping.keys, ...added] };
    plan = new AggregatePlan(plan, grouping, types);
  }
  plan = planWindows(filtered(plan, having), windows, types);
  const outputs = [
    ...items.map(({ expression }) => expression),
    ...added.map(({ expression, column }) => new ColumnReference(column, 'key', expression.type)),
  ];
  if (!distinct) {
    return arrange(plan, outputs, order, options);
  }
  plan = new DistinctPlan(new ProjectPlan(plan, outputs));
  const columns = outputs.map(
    ({ type }, i) => new ColumnReference(i, items[i]?.name ?? 'key', type),
  );
  return order.length === 0 ? limited(plan, options) : arrange(plan, columns, order, options);
}

/** Computes columns, sorts by expressions over the same input and takes the first rows. */
export function arrange(
  input: Plan,
  outputs: readonly Expression[],
  order: readonly OrderKey[],
  options: Pick<PlanOptions, 'limit' | 'offset'>,
): Plan {
  if (order.length === 0) {
    return limited(new ProjectPlan(input, outputs), options);
  }
  const columns = [...outputs];
  const keys = order.map(({ expression, descending, nullsFirst }) => {
    let column = columns.findIndex(({ key }) => key === expression.key);
    if (column < 0) {
      column = columns.push(expression) - 1;
    }
    return { column, descending, nullsFirst };
  });
  const { limit = Number.POSITIVE_INFINITY, offset = 0 } = options;
  const sorted = limited(new SortPlan(new ProjectPlan(input, columns), keys, limit + offset), {
    offset,
  });
  return columns.length === outputs.length
    ? sorted
    : new ProjectPlan(
        sorted,
        outputs.map(({ type }, i) => new ColumnReference(i, 'column', type)),
      );
}

export function limited(plan: Plan, options: Pick<PlanOptions, 'limit' | 'offset'>): Plan {
  const { limit = Number.POSITIVE_INFINITY, offset = 0 } = options;
  return limit === Number.POSITIVE_INFINITY && offset === 0
    ? plan
    : new LimitPlan(plan, limit, offset);
}
