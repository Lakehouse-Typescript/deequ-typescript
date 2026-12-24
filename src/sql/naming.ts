import { STRING, sqlTypeName } from '../types/data-type.ts';
import type { CallExpr, Expr, FrameBound, SortItem, WindowSpec } from './ast.ts';
import { castCell } from './cast.ts';
import type { TimeZone } from './datetime.ts';

/** The name Spark gives a selected column that has no alias. */
export function columnName(expr: Expr, zone: TimeZone): string {
  switch (expr.kind) {
    case 'alias':
    case 'field':
      return expr.name;
    case 'column':
      return expr.parts[expr.parts.length - 1];
    case 'cast':
      if (expr.value.kind === 'column') {
        return columnName(expr.value, zone);
      }
  }
  return new Namer(zone).name(expr);
}

const SYMBOLS: Readonly<Record<string, string>> = { and: 'AND', or: 'OR' };

/** Functions that Spark shows under another name than the one they are called by. */
const RENAMED: Readonly<Record<string, string>> = { array_agg: 'collect_list' };

/** What Spark adds to the shown arguments of a function; the key has the number given. */
const DEFAULT_ARGUMENTS: Readonly<Record<string, string>> = {
  percentile2: ', 1',
  percentile_approx2: ', 10000',
  approx_percentile2: ', 10000',
  lead1: ', 1, NULL',
  lead2: ', NULL',
  lag1: ', 1, NULL',
  lag2: ', NULL',
};

/** Functions of which Spark shows the first argument only. */
const SHORTENED = /^(approx_count_distinct|first|last|first_value|last_value|any_value)$/;

/** Functions whose frame consists of rows when none is given. */
const ROW_FUNCTIONS = /^(row_number|ntile|.*rank)$/;

class Namer {
  readonly #zone: TimeZone;

  constructor(zone: TimeZone) {
    this.#zone = zone;
  }

  name(expr: Expr): string {
    const name = (part: Expr) => this.name(part);
    switch (expr.kind) {
      case 'literal':
        return this.#literal(expr);
      case 'column':
        return expr.parts[expr.parts.length - 1];
      case 'star':
        return [...expr.qualifier, '*'].join('.');
      case 'unary':
        if (expr.op === '~') {
          return `~${name(expr.operand)}`;
        }
        return `(${expr.op === 'not' ? 'NOT' : expr.op} ${name(expr.operand)})`;
      case 'binary':
        return this.#binary(expr);
      case 'between': {
        const value = name(expr.value);
        const inside = `((${value} >= ${name(expr.low)}) AND (${value} <= ${name(expr.high)}))`;
        return negated(inside, expr.negated);
      }
      case 'in':
        return negated(
          `(${name(expr.value)} IN (${expr.list.map(name).join(', ')}))`,
          expr.negated,
        );
      case 'in-query':
        return negated(`(${name(expr.value)} IN (listquery()))`, expr.negated);
      case 'exists':
        return 'exists()';
      case 'subquery':
        return 'scalarsubquery()';
      case 'like':
        return negated(this.#like(expr), expr.negated);
      case 'is':
        if (expr.test === 'null' || expr.test === 'unknown') {
          return `(${name(expr.value)} IS ${expr.negated ? 'NOT ' : ''}NULL)`;
        }
        return negated(`(${name(expr.value)} <=> ${expr.test})`, expr.negated);
      case 'distinct-from':
        return negated(`(${name(expr.left)} <=> ${name(expr.right)})`, !expr.negated);
      case 'case': {
        const branches = expr.branches.map(({ when, then }) => {
          const test = expr.operand ? `(${name(expr.operand)} = ${name(when)})` : name(when);
          return ` WHEN ${test} THEN ${name(then)}`;
        });
        const otherwise = expr.otherwise ? ` ELSE ${name(expr.otherwise)}` : '';
        return `CASE${branches.join('')}${otherwise} END`;
      }
      case 'cast':
        return `CAST(${name(expr.value)} AS ${sqlTypeName(expr.type)})`;
      case 'call':
        return this.#call(expr);
      case 'lambda':
        return `lambdafunction(${[expr.body].map(name).join()}, ${expr.params.join(', ')})`;
      case 'subscript':
        return `${name(expr.base)}[${name(expr.index)}]`;
      case 'field':
        return `${name(expr.base)}.${expr.name}`;
      case 'row':
        return `struct(${expr.fields.map(name).join(', ')})`;
      case 'alias':
        return `${name(expr.expr)} AS ${expr.name}`;
    }
  }

  #literal({ type, value }: Extract<Expr, { kind: 'literal' }>): string {
    if (value === null) {
      return 'NULL';
    }
    const text = String(castCell(value, type, STRING, this.#zone));
    return type.name === 'date' || type.name === 'timestamp'
      ? `${sqlTypeName(type)} '${text}'`
      : text;
  }

  #binary({ op, left, right }: Extract<Expr, { kind: 'binary' }>): string {
    const [a, b] = [this.name(left), this.name(right)];
    if (op === '||') {
      return `concat(${a}, ${b})`;
    }
    return op === '!=' ? `(NOT (${a} = ${b}))` : `(${a} ${SYMBOLS[op] ?? op} ${b})`;
  }

  #like({ op, value, patterns, quantifier }: Extract<Expr, { kind: 'like' }>): string {
    const subject = this.name(value);
    if (quantifier) {
      return `like${quantifier}(${subject})`;
    }
    const pattern = this.name(patterns[0]);
    switch (op) {
      case 'like':
        return `${subject} LIKE ${pattern}`;
      case 'ilike':
        return `ilike(${subject}, ${pattern})`;
      case 'rlike':
        return `RLIKE(${subject}, ${pattern})`;
    }
  }

  #call(call: CallExpr): string {
    const shown = SHORTENED.test(call.name) ? call.args.slice(0, 1) : call.args;
    const args = shown.map((arg) => this.name(arg)).join(', ');
    const defaults = DEFAULT_ARGUMENTS[call.name + shown.length] ?? '';
    const list = call.name === 'count' && args === '*' ? '1' : args + defaults;
    let text = `${RENAMED[call.name] ?? call.name}(${call.distinct ? 'DISTINCT ' : ''}${list})`;
    if (call.name === 'if') {
      text = `(IF(${list}))`;
    }
    if (call.withinGroup) {
      text += ` WITHIN GROUP (ORDER BY ${this.#sortItem(call.withinGroup, false)})`;
    }
    if (call.filter) {
      text += ` FILTER (WHERE ${this.name(call.filter)})`;
    }
    if (!call.over) {
      return text;
    }
    const name = call.name.endsWith('rank') ? text.toUpperCase() : text;
    return `${name} OVER ${this.#window(call.over, call)}`;
  }

  #sortItem({ expr, descending, nullsFirst }: SortItem, withNulls: boolean): string {
    const nulls = withNulls ? ` NULLS ${nullsFirst ? 'FIRST' : 'LAST'}` : '';
    const direction = descending ? ' DESC' : withNulls ? ' ASC' : '';
    return `${this.name(expr)}${direction}${nulls}`;
  }

  #window({ name, partitionBy, orderBy, frame }: WindowSpec, call: CallExpr): string {
    const parts = name === undefined ? [] : [name];
    if (partitionBy.length > 0) {
      parts.push(`PARTITION BY ${partitionBy.map((expr) => this.name(expr)).join(', ')}`);
    }
    if (orderBy.length > 0) {
      parts.push(`ORDER BY ${orderBy.map((item) => this.#sortItem(item, true)).join(', ')}`);
    }
    if (frame) {
      const [start, end] = [this.#bound(frame.start), this.#bound(frame.end)];
      parts.push(`${frame.unit.toUpperCase()} BETWEEN ${start} AND ${end}`);
    } else if (call.name === 'lead' || call.name === 'lag') {
      const offset = call.args[1] ? this.name(call.args[1]) : '1';
      const bound = `${call.name === 'lag' ? '-' : ''}${offset} FOLLOWING`;
      parts.push(`ROWS BETWEEN ${bound} AND ${bound}`);
    } else if (name === undefined) {
      const unit = orderBy.length > 0 && !ROW_FUNCTIONS.test(call.name) ? 'RANGE' : 'ROWS';
      const end = orderBy.length > 0 ? 'CURRENT ROW' : 'UNBOUNDED FOLLOWING';
      parts.push(`${unit} BETWEEN UNBOUNDED PRECEDING AND ${end}`);
    }
    return `(${parts.join(' ')})`;
  }

  #bound({ kind, offset }: FrameBound): string {
    return `${offset ? `${this.name(offset)} ` : ''}${kind.toUpperCase()}`;
  }
}

function negated(text: string, isNegated: boolean): string {
  return isNegated ? `(NOT ${text})` : text;
}
