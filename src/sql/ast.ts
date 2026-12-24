import type { DataType } from '../types/data-type.ts';
import type { Cell } from '../vector/vector.ts';

/** The operators between two values. */
export type BinaryOperator =
  | '+'
  | '-'
  | '*'
  | '/'
  | '%'
  | 'div'
  | '||'
  | '&'
  | '|'
  | '^'
  | '='
  | '<=>'
  | '!='
  | '<'
  | '<='
  | '>'
  | '>='
  | 'and'
  | 'or';

/** Where the frame of a window begins or ends. */
export interface FrameBound {
  readonly kind: 'unbounded preceding' | 'preceding' | 'current row' | 'following' | 'unbounded following';
  readonly offset?: Expr;
}

/** What stands in the parentheses after OVER. */
export interface WindowSpec {
  /** A window defined in the WINDOW clause that this one starts from. */
  readonly name?: string;
  readonly partitionBy: readonly Expr[];
  readonly orderBy: readonly SortItem[];
  readonly frame?: {
    readonly unit: 'rows' | 'range';
    readonly start: FrameBound;
    readonly end: FrameBound;
  };
}

/** One expression of an ORDER BY. */
export interface SortItem {
  readonly expr: Expr;
  readonly descending: boolean;
  readonly nullsFirst: boolean;
}

/** The call of a function. */
export interface CallExpr {
  readonly kind: 'call';
  /** Lower case. */
  readonly name: string;
  readonly args: readonly Expr[];
  readonly distinct: boolean;
  readonly filter?: Expr;
  readonly over?: WindowSpec;
  readonly ignoreNulls?: boolean;
  /** The ORDER BY of `WITHIN GROUP`. */
  readonly withinGroup?: SortItem;
  /** Written without parentheses, as `current_date`; a column of that name comes first. */
  readonly isBare?: boolean;
}

/** An expression as written, before its columns and types are known. */
export type Expr =
  | { readonly kind: 'literal'; readonly type: DataType; readonly value: Cell }
  | { readonly kind: 'column'; readonly parts: readonly string[] }
  | { readonly kind: 'star'; readonly qualifier: readonly string[] }
  | { readonly kind: 'unary'; readonly op: '-' | '+' | '~' | 'not'; readonly operand: Expr }
  | {
      readonly kind: 'binary';
      readonly op: BinaryOperator;
      readonly left: Expr;
      readonly right: Expr;
    }
  | {
      readonly kind: 'between';
      readonly value: Expr;
      readonly low: Expr;
      readonly high: Expr;
      readonly negated: boolean;
    }
  | {
      readonly kind: 'in';
      readonly value: Expr;
      readonly list: readonly Expr[];
      readonly negated: boolean;
    }
  | {
      readonly kind: 'in-query';
      readonly value: Expr;
      readonly query: Query;
      readonly negated: boolean;
    }
  | { readonly kind: 'exists'; readonly query: Query }
  | { readonly kind: 'subquery'; readonly query: Query }
  | {
      readonly kind: 'like';
      readonly op: 'like' | 'ilike' | 'rlike';
      readonly value: Expr;
      readonly patterns: readonly Expr[];
      readonly quantifier?: 'any' | 'all';
      readonly escape?: string;
      readonly negated: boolean;
    }
  | {
      readonly kind: 'is';
      readonly value: Expr;
      readonly test: 'null' | 'true' | 'false' | 'unknown';
      readonly negated: boolean;
    }
  | {
      readonly kind: 'distinct-from';
      readonly left: Expr;
      readonly right: Expr;
      readonly negated: boolean;
    }
  | {
      readonly kind: 'case';
      readonly operand?: Expr;
      readonly branches: readonly { readonly when: Expr; readonly then: Expr }[];
      readonly otherwise?: Expr;
    }
  | { readonly kind: 'cast'; readonly value: Expr; readonly type: DataType; readonly try: boolean }
  | CallExpr
  | { readonly kind: 'lambda'; readonly params: readonly string[]; readonly body: Expr }
  | { readonly kind: 'subscript'; readonly base: Expr; readonly index: Expr }
  | { readonly kind: 'field'; readonly base: Expr; readonly name: string }
  | { readonly kind: 'row'; readonly fields: readonly Expr[] }
  | { readonly kind: 'alias'; readonly expr: Expr; readonly name: string };

/** How the rows of two tables are put together. */
export type JoinType = 'inner' | 'left' | 'right' | 'full' | 'cross' | 'semi' | 'anti';

/** The name of a table in a query, maybe with names for its columns. */
export interface TableAlias {
  readonly name: string;
  readonly columns: readonly string[];
}

/** What can stand in FROM. */
export type TableRef =
  | { readonly kind: 'table'; readonly name: string; readonly alias?: TableAlias }
  | { readonly kind: 'subquery'; readonly query: Query; readonly alias?: TableAlias }
  | {
      readonly kind: 'values';
      readonly rows: readonly (readonly Expr[])[];
      readonly alias?: TableAlias;
    }
  | {
      readonly kind: 'join';
      readonly type: JoinType;
      readonly natural: boolean;
      readonly left: TableRef;
      readonly right: TableRef;
      readonly on?: Expr;
      readonly using?: readonly string[];
    };

/** A SELECT without what may follow it. */
export interface SelectBody {
  readonly kind: 'select';
  readonly distinct: boolean;
  readonly items: readonly Expr[];
  readonly from?: TableRef;
  readonly where?: Expr;
  readonly groupBy: readonly Expr[];
  /** `GROUP BY ALL` groups by every selected item without an aggregate. */
  readonly groupByAll: boolean;
  /** For ROLLUP, CUBE and GROUPING SETS: positions in `groupBy` of each set. */
  readonly groupingSets?: readonly (readonly number[])[];
  readonly having?: Expr;
  readonly windows: ReadonlyMap<string, WindowSpec>;
}

/** A SELECT, or several that are combined. */
export type QueryBody =
  | SelectBody
  | { readonly kind: 'values'; readonly rows: readonly (readonly Expr[])[] }
  | { readonly kind: 'nested'; readonly query: Query }
  | {
      readonly kind: 'set';
      readonly op: 'union' | 'except' | 'intersect';
      readonly all: boolean;
      readonly left: QueryBody;
      readonly right: QueryBody;
    };

/** A whole query with its order and limits. */
export interface Query {
  readonly with: readonly {
    readonly name: string;
    readonly columns: readonly string[];
    readonly query: Query;
  }[];
  readonly body: QueryBody;
  readonly orderBy: readonly SortItem[];
  readonly limit?: Expr;
  readonly offset?: Expr;
}
