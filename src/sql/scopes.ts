import { SqlError } from '../errors.ts';
import type { DataType } from '../types/data-type.ts';
import { aggregateNames } from './aggregates.ts';
import type { CallExpr, Expr } from './ast.ts';
import type { Binder, Names } from './bind.ts';
import { ColumnReference, type Expression } from './expression.ts';
import { OuterReference } from './subqueries.ts';
import { WINDOW_ONLY } from './windows.ts';

/** A column that can be named in a query. */
export interface NamedColumn {
  readonly name: string;
  /** The name of the table it belongs to. */
  readonly table?: string;
  readonly type: DataType;
  /** Its place in the rows. */
  readonly column: number;
  /** Whether it has to be named together with its table, as after a join with USING. */
  readonly isHidden?: boolean;
}

export interface FoundColumn {
  readonly column: Expression;
  /** The parts of the name that select a field inside the column. */
  readonly rest: readonly string[];
}

/** Finds a column by name; the name can start with the table and go on with fields. */
export function findColumn(
  columns: readonly NamedColumn[],
  parts: readonly string[],
): FoundColumn | undefined {
  const [first, second] = parts.map((part) => part.toLowerCase());
  const isNamed = (name: string) => (column: NamedColumn) => column.name.toLowerCase() === name;
  if (second !== undefined) {
    const inTable = columnsOfTable(columns, first).filter(isNamed(second));
    if (inTable.length > 0) {
      return { column: single(inTable, parts), rest: parts.slice(2) };
    }
  }
  const found = columns.filter((column) => !column.isHidden).filter(isNamed(first));
  return found.length === 0
    ? undefined
    : { column: single(found, parts), rest: parts.slice(1) };
}

export function columnsOfTable(columns: readonly NamedColumn[], table: string): NamedColumn[] {
  return columns.filter((column) => column.table?.toLowerCase() === table.toLowerCase());
}

function single(found: readonly NamedColumn[], parts: readonly string[]): ColumnReference {
  const [{ column, name, type }] = found;
  if (found.some((other) => other.column !== column)) {
    const tables = found.map((other) => [other.table, other.name].filter(Boolean).join('.'));
    throw new SqlError(`The column ${parts.join('.')} is ambiguous: ${tables.join(', ')}`);
  }
  return new ColumnReference(column, name, type);
}

/** The columns of the query around a subquery that the subquery makes use of. */
export class OuterColumns {
  readonly references: OuterReference[] = [];
  /** The names of the columns by the parts of an expression that mean them. */
  readonly found = new Map<readonly string[], string>();
  readonly #names: Names;
  readonly #key: string;

  constructor(names: Names, key: string) {
    this.#names = names;
    this.#key = key;
  }

  find(parts: readonly string[]): FoundColumn | undefined {
    const found = this.#names.column(parts);
    if (!found) {
      return undefined;
    }
    this.found.set(parts, parts[parts.length - found.rest.length - 1]);
    const source = this.#names.replace?.(found.column) ?? found.column;
    return { column: this.refer(source), rest: found.rest };
  }

  /** Makes a value of the query around available in the subquery. */
  refer(source: Expression): OuterReference {
    let reference = this.references.find((known) => known.source.key === source.key);
    if (!reference) {
      reference = new OuterReference(source, `${this.#key}:${this.references.length}`);
      this.references.push(reference);
    }
    return reference;
  }

  suggestions(isQualified: boolean): readonly string[] {
    return this.#names.suggestions(isQualified);
  }
}

type SubqueryExpr = Extract<Expr, { kind: 'subquery' | 'exists' | 'in-query' }>;

export interface ScopeOptions {
  readonly columns: readonly NamedColumn[];
  /** The number of places in a row. */
  readonly width: number;
  readonly outer?: OuterColumns;
  /** Finds what comes before the columns of the input, such as the selected columns. */
  readonly first?: (name: string) => Expression | undefined;
  /** Finds what is not a column of the input, such as the alias of an earlier item. */
  readonly alias?: (name: string) => Expression | undefined;
  /** Whether a column of the input comes before an alias of the same name. */
  readonly isUsable?: (column: Expression) => boolean;
  readonly call: (call: CallExpr, binder: Binder) => Expression | undefined;
  readonly replace?: (expression: Expression) => Expression | undefined;
  readonly computed?: (expr: Expr) => Expression | undefined;
  readonly subquery: (expr: SubqueryExpr, binder: Binder) => Expression;
}

/** The names that are known at one place of a query. */
export class QueryNames implements Names {
  readonly width: number;
  readonly #options: ScopeOptions;

  constructor(options: ScopeOptions) {
    this.width = options.width;
    this.#options = options;
  }

  column(parts: readonly string[]): FoundColumn | undefined {
    const { columns, first, alias, isUsable, outer } = this.#options;
    const name = parts[0].toLowerCase();
    const isInTable = parts.length > 1 && columnsOfTable(columns, name).length > 0;
    const early = isInTable ? undefined : first?.(name);
    if (early) {
      return { column: early, rest: parts.slice(1) };
    }
    const found = findColumn(columns, parts);
    if (found && (isUsable === undefined || isUsable(found.column))) {
      return found;
    }
    const aliased = alias?.(name);
    if (aliased) {
      return { column: aliased, rest: parts.slice(1) };
    }
    return found ?? outer?.find(parts);
  }

  suggestions(isQualified: boolean): readonly string[] {
    const { columns, outer } = this.#options;
    const names = columns.map(({ name, table, isHidden }) =>
      (isQualified || isHidden) && table ? `${table}.${name}` : name,
    );
    return [...new Set([...names, ...(outer?.suggestions(isQualified) ?? [])])];
  }

  functions(): readonly string[] {
    return [...aggregateNames(), ...WINDOW_ONLY];
  }

  call(call: CallExpr, binder: Binder): Expression | undefined {
    const stars = call.args.filter((arg) => arg.kind === 'star');
    const isCount = call.name === 'count';
    const countsRows = isCount && !call.distinct && call.args.length === 1;
    const hasTable = isCount && stars.some(({ qualifier }) => qualifier.length > 0);
    if (stars.length > 0 && !countsRows && !hasTable) {
      const args = call.args.flatMap((arg) => (arg.kind === 'star' ? this.#expand(arg) : [arg]));
      return binder.bind({ ...call, args });
    }
    return this.#options.call(call, binder);
  }

  #expand({ qualifier }: Extract<Expr, { kind: 'star' }>): Expr[] {
    return starColumns(this.#options.columns, qualifier).map(({ name, table }) => ({
      kind: 'column',
      parts: table === undefined ? [name] : [table, name],
    }));
  }

  replace(expression: Expression): Expression | undefined {
    return this.#options.replace?.(expression);
  }

  computed(expr: Expr): Expression | undefined {
    return this.#options.computed?.(expr);
  }

  subquery(expr: SubqueryExpr, binder: Binder): Expression {
    return this.#options.subquery(expr, binder);
  }
}

/** The columns that `*` or `table.*` stands for. */
export function starColumns(
  columns: readonly NamedColumn[],
  qualifier: readonly string[],
): readonly NamedColumn[] {
  if (qualifier.length === 0) {
    return columns.filter((column) => !column.isHidden);
  }
  const own = columnsOfTable(columns, qualifier[qualifier.length - 1]);
  return [...own.filter((column) => column.isHidden), ...own.filter((column) => !column.isHidden)];
}
