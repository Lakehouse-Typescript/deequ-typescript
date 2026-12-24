import type { Expr, WindowSpec } from './ast.ts';

/** The parts an expression consists of, without the insides of subqueries. */
export function partsOf(expr: Expr): readonly Expr[] {
  switch (expr.kind) {
    case 'literal':
    case 'column':
    case 'star':
    case 'exists':
    case 'subquery':
      return [];
    case 'unary':
      return [expr.operand];
    case 'binary':
    case 'distinct-from':
      return [expr.left, expr.right];
    case 'between':
      return [expr.value, expr.low, expr.high];
    case 'in':
      return [expr.value, ...expr.list];
    case 'in-query':
    case 'is':
    case 'cast':
      return [expr.value];
    case 'like':
      return [expr.value, ...expr.patterns];
    case 'case':
      return [
        ...(expr.operand ? [expr.operand] : []),
        ...expr.branches.flatMap(({ when, then }) => [when, then]),
        ...(expr.otherwise ? [expr.otherwise] : []),
      ];
    case 'call':
      return [
        ...expr.args,
        ...(expr.filter ? [expr.filter] : []),
        ...(expr.withinGroup ? [expr.withinGroup.expr] : []),
        ...(expr.over ? partsOfWindow(expr.over) : []),
      ];
    case 'lambda':
      return [expr.body];
    case 'subscript':
      return [expr.base, expr.index];
    case 'field':
      return [expr.base];
    case 'row':
      return expr.fields;
    case 'alias':
      return [expr.expr];
  }
}

function partsOfWindow({ partitionBy, orderBy }: WindowSpec): readonly Expr[] {
  return [...partitionBy, ...orderBy.map(({ expr }) => expr)];
}

/** Counts the parts of an expression, itself included, that pass a test. */
export function countParts(expr: Expr, test: (part: Expr) => boolean): number {
  return partsOf(expr).reduce(
    (count, part) => count + countParts(part, test),
    test(expr) ? 1 : 0,
  );
}

/** A text that is the same for expressions that are written alike. */
export function shapeOf(expr: Expr): string {
  return JSON.stringify(expr, (_, value) => {
    if (value instanceof Map) {
      return [...value];
    }
    return typeof value === 'bigint' ? `${value}n` : value;
  });
}
