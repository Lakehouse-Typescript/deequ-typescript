import { pathParts } from '../data/column-path.ts';
import { depthError, SqlError } from '../errors.ts';
import {
  arrayOf,
  BOOLEAN,
  type DataType,
  DATE,
  DAY_TIME_INTERVAL,
  decimalFor,
  DOUBLE,
  fullInterval,
  intervalKind,
  intervalOf,
  type IntervalType,
  isFloating,
  isIntegral,
  isNumeric,
  LONG,
  sameType,
  sqlTypeName,
  STRING,
  type StructType,
  TIMESTAMP,
} from '../types/data-type.ts';
import type { Schema } from '../types/schema.ts';
import { withSimilarName } from '../types/similar.ts';
import { type Cell, IntervalCell, type MapCell, wideCell } from '../vector/vector.ts';
import { isAggregate } from './aggregates.ts';
import { type ArithmeticOperator, arithmetic, arithmeticType, negate } from './arithmetic.ts';
import type { BinaryOperator, CallExpr, Expr } from './ast.ts';
import { canCast } from './cast.ts';
import {
  comparisonType,
  tightestCommonType,
  widerCommonType,
  widerTypeForTwo,
  withFieldNames,
} from './coercion.ts';
import { compareCells } from './compare.ts';
import { type TimeZone, toLocalMicros, UTC } from './datetime.ts';
import { digitCount, pow10, widerDecimal } from './decimal.ts';
import {
  castTo,
  ColumnReference,
  type Expression,
  fold,
  Literal,
  RowExpression,
  VectorExpression,
} from './expression.ts';
import { findFunction, functionNames } from './functions/index.ts';
import { type FunctionContext, implicitCast, type Lambda } from './functions/library.ts';
import { textTest } from './functions/regex.ts';
import { addIntervals, dayTime, dayTimeMicros, negateInterval } from './interval.ts';
import { choice, logical } from './lazy.ts';
import {
  compare,
  type ComparisonOperator,
  inConstants,
  isNull,
  not,
  nullSafeEqual,
} from './predicates.ts';
import { scaleInterval } from './scale-interval.ts';
import { isWindowOnly } from './windows.ts';
import { addDayTime, addToDate, addToTimestamp } from './temporal.ts';

export { logical };

const MIRROR = {
  '=': '=',
  '!=': '!=',
  '<=>': '<=>',
  '<': '>',
  '<=': '>=',
  '>': '<',
  '>=': '<=',
} as const;

/** A timestamp that is not read from a string. */
const INSTANT = { exactly: 'any-timestamp' } as const;
const EXACT_DATE = { exactly: DATE } as const;

/** How names are looked up and how the parts of a query that need rows are resolved. */
export interface Names {
  /** The column with a name and the parts of the name that select a field in it. */
  column(parts: readonly string[]): { column: Expression; rest: readonly string[] } | undefined;
  /** The names to suggest when a column does not exist, with their tables if one was given. */
  suggestions(isQualified: boolean): readonly string[];
  /** The names of functions that are possible beside the scalar ones. */
  functions?(): readonly string[];
  /** The number of columns, behind which lambda parameters are placed. */
  readonly width: number;
  /** Handles aggregate and window functions; undefined for any other call. */
  call?(call: CallExpr, binder: Binder): Expression | undefined;
  /** Stands in for a column that was computed before, such as one of a GROUP BY. */
  replace?(expression: Expression): Expression | undefined;
  /** The same for an expression as a whole, before its parts are resolved. */
  computed?(expr: Expr): Expression | undefined;
  /** Handles `EXISTS`, `IN (SELECT ...)` and scalar subqueries. */
  subquery?(
    expr: Extract<Expr, { kind: 'subquery' | 'exists' | 'in-query' }>,
    binder: Binder,
  ): Expression;
}

/** Looks names up among the columns of one dataset. */
export function schemaNames(schema: Schema): Names {
  return {
    width: schema.length,
    column: (parts) => {
      const index = schema.indexOf(parts[0]);
      if (index < 0) {
        // Checks quote what they are given as a whole, which may be the path to a field.
        const path = parts.length === 1 ? pathParts(schema, parts[0]) : parts;
        return path.length > parts.length ? schemaNames(schema).column(path) : undefined;
      }
      const { name, type } = schema.fields[index];
      return { column: new ColumnReference(index, name, type), rest: parts.slice(1) };
    },
    suggestions: () => schema.names,
    call: (call, binder) => {
      const isAll = (arg: Expr) => arg.kind === 'star' && arg.qualifier.length === 0;
      if (!call.args.some(isAll) || call.name.toLowerCase() === 'count') {
        return undefined;
      }
      const all = schema.names.map((name): Expr => ({ kind: 'column', parts: [name] }));
      return binder.bind({ ...call, args: call.args.flatMap((arg) => (isAll(arg) ? all : [arg])) });
    },
  };
}

/** Dates have 32 bits and timestamps 64. */
function checkMoment<T extends number | bigint>(value: T, bits: 32 | 64): T {
  const isInRange =
    typeof value === 'bigint'
      ? BigInt.asIntN(bits, value) === value
      : bits === 64 || value === (value | 0);
  if (!isInRange) {
    throw new SqlError(`The ${bits === 32 ? 'date' : 'timestamp'} is too far away`);
  }
  return value;
}

/** Finds the types of an expression and prepares it to run. */
export class Binder implements FunctionContext {
  readonly names: Names;
  readonly zone: TimeZone;
  readonly now: number;
  readonly #parameters: ReadonlyMap<string, ColumnReference>;
  readonly #width: number;

  constructor(
    names: Names,
    zone: TimeZone = UTC,
    now = Date.now() * 1000,
    parameters: ReadonlyMap<string, ColumnReference> = new Map(),
    width = names.width,
  ) {
    this.names = names;
    this.zone = zone;
    this.now = now;
    this.#parameters = parameters;
    this.#width = width;
  }

  bind(expr: Expr): Expression {
    try {
      // The names of lambda parameters can hide those of columns.
      const computed = this.#parameters.size === 0 ? this.names.computed?.(expr) : undefined;
      if (computed) {
        return computed;
      }
      const expression = fold(this.#bind(expr));
      return this.names.replace?.(expression) ?? expression;
    } catch (error) {
      throw depthError(error);
    }
  }

  bindLambda(expr: Expr, types: readonly DataType[]): Lambda {
    if (expr.kind !== 'lambda') {
      throw new SqlError('Expected a lambda such as x -> x + 1');
    }
    if (expr.params.length > types.length) {
      throw new SqlError(
        `The lambda has ${expr.params.length} parameters where ${types.length} are given`,
      );
    }
    const parameters = new Map(this.#parameters);
    for (const [i, name] of expr.params.entries()) {
      parameters.set(name.toLowerCase(), new ColumnReference(this.#width + i, name, types[i]));
    }
    const width = this.#width + types.length;
    const binder = new Binder(this.names, this.zone, this.now, parameters, width);
    return { body: binder.bind(expr.body), arity: expr.params.length, offset: this.#width };
  }

  /** Resolves an expression that has to be a condition. */
  bindCondition(expr: Expr, where: string): Expression {
    const condition = this.bind(expr);
    if (condition.type.name !== 'boolean') {
      throw new SqlError(`${where} must be a condition, not ${sqlTypeName(condition.type)}`);
    }
    return condition;
  }

  #bind(expr: Expr): Expression {
    switch (expr.kind) {
      case 'literal':
        return new Literal(expr.type, expr.value, true);
      case 'column':
        return this.#column(expr.parts);
      case 'alias':
        return this.bind(expr.expr);
      case 'unary': {
        const pushed = expr.op === 'not' ? negateQueries(expr.operand) : undefined;
        return pushed ? this.bind(pushed) : this.#unary(expr.op, this.bind(expr.operand));
      }
      case 'binary':
        return this.binary(expr.op, this.bind(expr.left), this.bind(expr.right));
      case 'between': {
        const value = this.bind(expr.value);
        const inside = logical(
          'and',
          this.binary('>=', value, this.bind(expr.low)),
          this.binary('<=', value, this.bind(expr.high)),
        );
        return expr.negated ? negation(inside) : inside;
      }
      case 'in': {
        const found = this.in(
          this.bind(expr.value),
          expr.list.map((item) => this.bind(item)),
        );
        return expr.negated ? negation(found) : found;
      }
      case 'like':
        return this.#like(expr);
      case 'is': {
        const value = this.bind(expr.value);
        if (expr.test === 'null' || expr.test === 'unknown') {
          return nullTest(value, expr.negated);
        }
        const same = this.compare('<=>', value, new Literal(BOOLEAN, expr.test === 'true'));
        return expr.negated ? negation(same) : same;
      }
      case 'distinct-from': {
        const same = this.binary('<=>', this.bind(expr.left), this.bind(expr.right));
        return expr.negated ? same : negation(same);
      }
      case 'case':
        return this.#case(expr);
      case 'cast': {
        const value = this.bind(expr.value);
        if (!canCast(value.type, expr.type)) {
          throw new SqlError(
            `Cannot cast ${sqlTypeName(value.type)} to ${sqlTypeName(expr.type)}`,
          );
        }
        const result = castTo(value, expr.type, this.zone);
        return result instanceof Literal ? new Literal(result.type, result.value) : result;
      }
      case 'call':
        return expr.isBare && this.#hasName(expr.name)
          ? this.#column([expr.name])
          : this.#call(expr);
      case 'subscript':
        return this.#subscript(this.bind(expr.base), this.bind(expr.index));
      case 'field':
        return this.#field(this.bind(expr.base), expr.name);
      case 'row':
        return this.#call({ kind: 'call', name: 'struct', args: expr.fields, distinct: false });
      case 'subquery':
      case 'exists':
      case 'in-query':
        if (!this.names.subquery) {
          throw new SqlError('A subquery is not possible here');
        }
        return this.names.subquery(expr, this);
      case 'star':
        throw new SqlError("'*' is only possible in a SELECT list and in count(*)");
      case 'lambda':
        throw new SqlError('A lambda is only possible as an argument of a function that takes one');
    }
  }

  #hasName(name: string): boolean {
    return this.#parameters.has(name) || this.names.column([name]) !== undefined;
  }

  #column(parts: readonly string[]): Expression {
    const parameter = this.#parameters.get(parts[0].toLowerCase());
    const found = parameter
      ? { column: parameter as Expression, rest: parts.slice(1) }
      : this.names.column(parts);
    if (!found) {
      const message = `Cannot resolve the column ${parts.map(quote).join('.')}`;
      const names = this.names.suggestions(parts.length > 1);
      throw new SqlError(withSimilarName(message, parts.join('.'), names));
    }
    const fieldOf = (base: Expression) =>
      found.rest.reduce((outer, name) => this.#field(outer, name), base);
    const field = fieldOf(found.column);
    // Either the field or the whole column can be the one that was computed before.
    const isKnown = (this.names.replace?.(field) ?? field) !== field;
    return isKnown ? field : fieldOf(this.names.replace?.(found.column) ?? found.column);
  }

  #field(base: Expression, name: string): Expression {
    const { type } = base;
    switch (type.name) {
      case 'struct': {
        const index = fieldIndex(type, name);
        return new RowExpression(
          `field:${index}`,
          [base],
          type.fields[index].type,
          (cells: readonly Cell[]) => cells[index],
        );
      }
      case 'array': {
        if (type.element.name !== 'struct') {
          break;
        }
        const index = fieldIndex(type.element, name);
        return new RowExpression(
          `fields:${index}`,
          [base],
          arrayOf(type.element.fields[index].type),
          (items: readonly (readonly Cell[] | null)[]) =>
            items.map((item) => (item === null ? null : item[index])),
        );
      }
      case 'map':
        return this.#subscript(base, new Literal(STRING, name));
    }
    throw new SqlError(`Cannot take the field '${name}' of ${sqlTypeName(type)}`);
  }

  #subscript(base: Expression, index: Expression): Expression {
    const { type } = base;
    switch (type.name) {
      case 'array': {
        if (!isIntegral(index.type) && index.type.name !== 'null') {
          throw new SqlError(`An array index cannot be ${sqlTypeName(index.type)}`);
        }
        return new RowExpression(
          'item',
          [base, index],
          type.element,
          (items: readonly Cell[], at: number | bigint) => items[Number(at)] ?? null,
        );
      }
      case 'map': {
        const key = implicitCast('a map lookup', index, type.key, 0, this.zone);
        return new RowExpression('value', [base, key], type.value, (map: MapCell, wanted: Cell) => {
          const at = map.keys.findIndex((k) => compareCells(k, wanted, type.key) === 0);
          return at < 0 ? null : map.values[at];
        });
      }
      case 'struct':
        if (index instanceof Literal && typeof index.value === 'string') {
          return this.#field(base, index.value);
        }
    }
    throw new SqlError(`Cannot take an item of ${sqlTypeName(type)}`);
  }

  #unary(op: '-' | '+' | '~' | 'not', operand: Expression): Expression {
    if (op === 'not') {
      return negation(implicitCast('NOT', operand, BOOLEAN, 0, this.zone));
    }
    if (op === '~') {
      const value = implicitCast('~', operand, 'integral', 0, this.zone);
      return new RowExpression('~', [value], value.type, (cell: number | bigint) =>
        wideCell(~BigInt(cell)),
      );
    }
    const value = operand.type.name === 'string' ? castTo(operand, DOUBLE, this.zone) : operand;
    if (value.type.name === 'null') {
      return new Literal(DOUBLE, null);
    }
    if (value.type.name === 'interval') {
      return op === '+'
        ? value
        : new RowExpression('negative', [value], value.type, negateInterval);
    }
    if (!isNumeric(value.type)) {
      throw new SqlError(`Cannot apply ${op} to ${sqlTypeName(value.type)}`);
    }
    return op === '+'
      ? value
      : new VectorExpression('negative', [value], value.type, ([vector]) => negate(vector));
  }

  binary(op: BinaryOperator, left: Expression, right: Expression): Expression {
    switch (op) {
      case 'and':
      case 'or':
        return logical(
          op,
          implicitCast(op.toUpperCase(), left, BOOLEAN, 0, this.zone),
          implicitCast(op.toUpperCase(), right, BOOLEAN, 1, this.zone),
        );
      case '=':
      case '!=':
      case '<':
      case '<=':
      case '>':
      case '>=':
      case '<=>':
        return this.compare(op, left, right);
      case '||':
        return this.call('concat', [left, right]);
      case '&':
      case '|':
      case '^':
        return this.#bitwise(op, left, right);
      default:
        return this.arithmetic(op, left, right);
    }
  }

  #bitwise(op: '&' | '|' | '^', left: Expression, right: Expression): Expression {
    const type = tightestCommonType(left.type, right.type);
    if (!type || (!isIntegral(type) && type.name !== 'null')) {
      throw mismatch(op, left, right);
    }
    const args = [castTo(left, type, this.zone), castTo(right, type, this.zone)];
    const apply = {
      '&': (a: bigint, b: bigint) => a & b,
      '|': (a: bigint, b: bigint) => a | b,
      '^': (a: bigint, b: bigint) => a ^ b,
    }[op];
    return new RowExpression(op, args, type, (a: number | bigint, b: number | bigint) =>
      wideCell(apply(BigInt(a), BigInt(b))),
    );
  }

  /** Applies `+`, `-`, `*`, `/`, `%`, `div` or `pmod` with Spark's rules for mixed types. */
  arithmetic(op: ArithmeticOperator, a: Expression, b: Expression): Expression {
    const temporal = this.#temporal(op, a, b);
    if (temporal) {
      return temporal;
    }
    let left = a.type.name === 'string' ? castTo(a, DOUBLE, this.zone) : a;
    let right = b.type.name === 'string' ? castTo(b, DOUBLE, this.zone) : b;
    if ((left.type.name === 'decimal') !== (right.type.name === 'decimal')) {
      [left, right] = this.#mixDecimal(left, right);
    }
    if (op === '/' && left.type.name === 'decimal' && right.type.name === 'null') {
      right = castTo(right, left.type, this.zone);
    }
    if (op === '/' && (left.type.name !== 'decimal' || right.type.name !== 'decimal')) {
      if (!isNumberOrNull(left.type) || !isNumberOrNull(right.type)) {
        throw mismatch(op, a, b);
      }
      left = castTo(left, DOUBLE, this.zone);
      right = castTo(right, DOUBLE, this.zone);
    }
    if (op === 'div') {
      left = isIntegral(left.type) ? castTo(left, LONG, this.zone) : left;
      right = isIntegral(right.type) ? castTo(right, LONG, this.zone) : right;
    }
    if (left.type.name !== 'decimal' || right.type.name !== 'decimal') {
      let type = tightestCommonType(left.type, right.type);
      if (type?.name === 'null') {
        type = op === 'div' ? LONG : DOUBLE;
      }
      if (!type || !isNumeric(type) || (op === 'div' && isFloating(type))) {
        throw mismatch(op, a, b);
      }
      left = castTo(left, type, this.zone);
      right = castTo(right, type, this.zone);
    }
    const type = arithmeticType(op, left.type, right.type);
    return new VectorExpression(op, [left, right], type, ([x, y]) => arithmetic(op, x, y, type));
  }

  /** One decimal and one other operand: integers become decimals, doubles win over decimals. */
  #mixDecimal(left: Expression, right: Expression): [Expression, Expression] {
    const convert = (value: Expression): Expression => {
      if (!isIntegral(value.type)) {
        return value;
      }
      const type =
        value instanceof Literal && value.isWritten && value.type.name !== 'byte'
          ? { ...decimalFor(value.type), precision: digitCount(value.value as number | bigint) }
          : decimalFor(value.type);
      return castTo(value, type, this.zone);
    };
    if (isFloating(left.type)) {
      return [left, castTo(right, DOUBLE, this.zone)];
    }
    if (isFloating(right.type)) {
      return [castTo(left, DOUBLE, this.zone), right];
    }
    return [convert(left), convert(right)];
  }

  /** Arithmetic with dates, timestamps and intervals. */
  #temporal(op: ArithmeticOperator, a: Expression, b: Expression): Expression | undefined {
    const [x, y] = [a.type.name, b.type.name];
    const isTimestamp = (name: string) => name === 'timestamp' || name === 'timestamp_ntz';
    if ((op === '+' || op === '-') && x === 'null' && y === 'interval') {
      return this.#intervals(op, castTo(a, b.type, this.zone), b);
    }
    if ((op === '+' || op === '-') && x === 'interval' && y === 'null') {
      return this.#intervals(op, a, castTo(b, a.type, this.zone));
    }
    if (op === '+' && (y === 'date' || isTimestamp(y)) && x === 'interval') {
      return this.#temporal('+', b, a);
    }
    if (x !== 'interval' && y === 'interval' && (op === '+' || op === '-')) {
      return this.#shift(op, a, b);
    }
    if ((op === '*' || op === '/') && x === 'interval' && y !== 'interval') {
      return this.#scale(op, a, b);
    }
    if (op === '*' && x !== 'interval' && y === 'interval') {
      return this.#scale(op, b, a);
    }
    if (op === '+' && x === 'interval' && y !== 'interval') {
      return this.#shift('+', b, a);
    }
    if (op === '-' && (isTimestamp(x) || isTimestamp(y))) {
      const [end, start] = [a, b].map((side, i) =>
        implicitCast('-', side, side.type.name === 'date' ? TIMESTAMP : INSTANT, i, this.zone),
      );
      return new RowExpression(
        'timestamp-difference',
        [end, start],
        DAY_TIME_INTERVAL,
        (p: number | bigint, q: number | bigint) =>
          dayTime(BigInt(toLocalMicros(p, this.zone)) - BigInt(toLocalMicros(q, this.zone))),
      );
    }
    if (op === '-' && y === 'date') {
      const [end, start] = [a, b].map((side, i) =>
        implicitCast('-', side, side.type.name === 'string' ? DATE : EXACT_DATE, i, this.zone),
      );
      return new RowExpression(
        'date-difference',
        [end, start],
        intervalOf('day'),
        (p: number, q: number) => dayTime(BigInt(p - q) * 86_400_000_000n),
      );
    }
    if ((op === '+' || op === '-') && (x === 'date' || (op === '+' && y === 'date'))) {
      const [date, days] = x === 'date' ? [a, b] : [b, a];
      if (days.type.name === 'string') {
        return undefined;
      }
      return this.call(op === '+' ? 'date_add' : 'date_sub', [date, days]);
    }
    return x === 'interval' ? this.#intervals(op, a, b) : undefined;
  }

  #shift(op: '+' | '-', start: Expression, interval: Expression): Expression {
    const type = interval.type as IntervalType;
    const kind = intervalKind(type);
    const sign = (value: IntervalCell) => (op === '-' ? negateInterval(value) : value);
    const { zone } = this;
    if (start.type.name === 'date' && (kind !== 'day-time' || type.to === 'day')) {
      return new RowExpression(
        `date${op}`,
        [start, interval],
        DATE,
        (days: number, value: IntervalCell) =>
          checkMoment(
            kind === 'day-time'
              ? days + Number(dayTimeMicros(sign(value)) / 86_400_000_000n)
              : addToDate(days, sign(value), zone),
            32,
          ),
      );
    }
    const isNtz = start.type.name === 'timestamp_ntz';
    const at = isNtz ? start : implicitCast(op, start, TIMESTAMP, 0, zone);
    const shifted = new RowExpression(
      `time${op}`,
      [at, interval],
      at.type,
      (micros: number | bigint, value: IntervalCell) =>
        checkMoment(
          (kind === 'day-time' ? addDayTime : addToTimestamp)(
            micros,
            sign(value),
            isNtz ? UTC : zone,
          ),
          64,
        ),
    );
    return start.type.name === 'string' ? castTo(shifted, STRING, zone) : shifted;
  }

  /** An interval times a number, or divided by it. */
  #scale(op: '*' | '/', interval: Expression, number: Expression): Expression {
    const type = interval.type as IntervalType;
    const isCalendar = intervalKind(type) === 'calendar';
    const by = implicitCast(op, number, isCalendar ? DOUBLE : 'numeric', 1, this.zone);
    return new RowExpression(
      `interval${op}`,
      [interval, by],
      fullInterval(type),
      scaleInterval(op, type, by.type),
    );
  }

  #intervals(op: ArithmeticOperator, a: Expression, b: Expression): Expression | undefined {
    if (b.type.name !== 'interval' || (op !== '+' && op !== '-')) {
      throw mismatch(op, a, b);
    }
    const type = tightestCommonType(a.type, b.type);
    if (!type) {
      throw mismatch(op, a, b);
    }
    return new RowExpression(`interval${op}`, [a, b], type, (p: IntervalCell, q: IntervalCell) =>
      addIntervals(op, p, q),
    );
  }

  /** Compares two values after bringing them to a common type. */
  compare(op: ComparisonOperator | '<=>', a: Expression, b: Expression): Expression {
    const integral =
      this.#compareIntegerToDecimal(op, a, b) ?? this.#compareIntegerToDecimal(MIRROR[op], b, a);
    if (integral) {
      return integral;
    }
    let type = comparisonType(a.type, b.type);
    let [left, right] = [a, b];
    // Each side can belong to a different dataset. Cast the flag to 0 or 1 in place.
    if (op === '=' || op === '<=>' || op === '!=') {
      if (a.type.name === 'boolean' && isNumeric(b.type)) {
        type = b.type;
      } else if (b.type.name === 'boolean' && isNumeric(a.type)) {
        type = a.type;
      }
    }
    if (!type && (a.type.name === 'decimal' || b.type.name === 'decimal')) {
      [left, right] = this.#mixDecimal(a, b);
      if (left.type.name === 'decimal' && right.type.name === 'decimal') {
        // A constant may have more digits than any decimal both sides share.
        type = widerDecimal(left.type, right.type);
      } else {
        type = tightestCommonType(left.type, right.type);
      }
    }
    type ??= sameType(a.type, b.type) ? a.type : tightestCommonType(a.type, b.type);
    if (!type || type.name === 'map') {
      throw mismatch(op, a, b);
    }
    left = castTo(left, type, this.zone);
    right = castTo(right, type, this.zone);
    if (type.name === 'null') {
      return new Literal(BOOLEAN, op === '<=>' ? true : null);
    }
    return op === '<=>'
      ? nullSafe(left, right)
      : new VectorExpression(op, [left, right], BOOLEAN, ([x, y]) => compare(op, x, y));
  }

  /** Round the literal once. Casting the integer to its scale can overflow DECIMAL(38, s). */
  #compareIntegerToDecimal(
    op: ComparisonOperator | '<=>',
    value: Expression,
    limit: Expression,
  ): Expression | undefined {
    if (
      !isIntegral(value.type) ||
      !(limit instanceof Literal && limit.isWritten) ||
      limit.type.name !== 'decimal' ||
      limit.value === null ||
      !['<', '<=', '>', '>='].includes(op)
    ) {
      return undefined;
    }
    const unscaled = BigInt(limit.value as number | bigint);
    const unit = pow10(limit.type.scale);
    const whole = unscaled / unit;
    const remainder = unscaled % unit;
    const floor = whole - (remainder < 0n ? 1n : 0n);
    const ceil = whole + (remainder > 0n ? 1n : 0n);
    // Outside the long range Spark returns a constant even for NULL inputs.
    if (floor < -(2n ** 63n) || ceil >= 2n ** 63n) {
      return new Literal(BOOLEAN, (unscaled > 0n) === op.startsWith('<'));
    }
    const bound = op === '>' || op === '<=' ? floor : ceil;
    return this.compare(op, value, new Literal(LONG, wideCell(bound)));
  }

  /** `value IN (options)`. */
  in(value: Expression, options: readonly Expression[]): Expression {
    // Rows are compared by position, whatever the names of their fields are.
    const types = [value, ...options].map(({ type }) => withFieldNames(type, value.type));
    const type = types.every((t) => sameType(t, types[0])) ? types[0] : widerCommonType(types);
    if (!type) {
      throw new SqlError(
        `The values of IN have different types: ${[...new Set(types.map(sqlTypeName))].join(', ')}`,
      );
    }
    const subject = castTo(value, type, this.zone);
    const items = options.map((option) => castTo(option, type, this.zone));
    if (type.name === 'null') {
      return new Literal(BOOLEAN, null);
    }
    if (items.every((item) => item instanceof Literal)) {
      const cells = items.map((item) => (item as Literal).value);
      return new VectorExpression(
        `in[${items.map((item) => item.key).join(',')}]`,
        [subject],
        BOOLEAN,
        ([vector]) => inConstants(vector, cells),
      );
    }
    return items
      .map(
        (item): Expression =>
          new VectorExpression('=', [subject, item], BOOLEAN, ([x, y]) => compare('=', x, y)),
      )
      .reduce((a, b) => logical('or', a, b));
  }

  #like(expr: Extract<Expr, { kind: 'like' }>): Expression {
    const value = implicitCast(expr.op.toUpperCase(), this.bind(expr.value), STRING, 0, this.zone);
    const tests = expr.patterns.map((given) => {
      const name = expr.op.toUpperCase();
      const pattern = implicitCast(name, this.bind(given), STRING, 1, this.zone);
      return textTest(expr.op, value, pattern, expr.escape);
    });
    const each = expr.negated && expr.quantifier ? tests.map(negation) : tests;
    const result = each.reduce((a, b) => logical(expr.quantifier === 'all' ? 'and' : 'or', a, b));
    return expr.negated && !expr.quantifier ? negation(result) : result;
  }

  #case(expr: Extract<Expr, { kind: 'case' }>): Expression {
    const operand = expr.operand && this.bind(expr.operand);
    const conditions = expr.branches.map(({ when }) =>
      operand
        ? this.binary('=', operand, this.bind(when))
        : this.bindCondition(when, 'The WHEN of a CASE'),
    );
    const values = expr.branches.map(({ then }) => this.bind(then));
    if (expr.otherwise) {
      values.push(this.bind(expr.otherwise));
    }
    return this.conditional('CASE', conditions, values);
  }

  /** The value that belongs to the first true condition; one more value stands for ELSE. */
  conditional(
    name: string,
    conditions: readonly Expression[],
    values: readonly Expression[],
  ): Expression {
    const types = values.map((value) => value.type);
    const type = types.every((t) => sameType(t, types[0]))
      ? types[0]
      : types.length === 2 && name === 'IF'
        ? widerTypeForTwo(types[0], types[1])
        : widerCommonType(types);
    if (!type) {
      throw new SqlError(
        `The values of ${name} have different types: ${types.map(sqlTypeName).join(', ')}`,
      );
    }
    const branches = values.map((value) => castTo(value, type, this.zone));
    const hasElse = branches.length > conditions.length;
    return choice(hasElse ? 'case-else' : 'case', conditions, branches, type);
  }

  /** The error for a call that only an aggregate or window function could have. */
  unfitFunction(name: string): SqlError {
    if (findFunction(name)) {
      return new SqlError(`${name} is not an aggregate or window function`);
    }
    if (isAggregate(name) || isWindowOnly(name)) {
      const kind = isAggregate(name) ? 'aggregate' : 'window function';
      return new SqlError(`The ${kind} ${name} is not possible in an expression for single rows`);
    }
    const names = [...functionNames(), ...(this.names.functions?.() ?? [])];
    return new SqlError(
      withSimilarName(`Cannot resolve the function ${quote(name)}`, name, names),
    );
  }

  #call(call: CallExpr): Expression {
    const special = this.names.call?.(call, this);
    if (special) {
      return special;
    }
    const definition = findFunction(call.name);
    if (!definition || call.distinct || call.filter || call.over || call.withinGroup) {
      throw this.unfitFunction(call.name);
    }
    checkArity(call.name, call.args.length, definition.arity);
    if (definition.special) {
      return definition.special(call, this);
    }
    return this.call(
      call.name,
      call.args.map((arg) => this.bind(arg)),
    );
  }

  /** Calls a function with resolved arguments. */
  call(name: string, args: readonly Expression[]): Expression {
    const definition = findFunction(name);
    if (!definition?.build) {
      throw new SqlError(`Cannot resolve the function ${quote(name)}`);
    }
    checkArity(name, args.length, definition.arity);
    return fold(definition.build(args, this));
  }
}

function checkArity(name: string, count: number, [least, most]: readonly [number, number]): void {
  if (count < least || count > most) {
    const expected =
      least === most
        ? String(least)
        : most === Number.POSITIVE_INFINITY
          ? `at least ${least}`
          : `${least} to ${most}`;
    const isOne = least === 1 && (most === 1 || most === Number.POSITIVE_INFINITY);
    throw new SqlError(`${name} takes ${expected} argument${isOne ? '' : 's'}, not ${count}`);
  }
}

/** NOT of a condition. */
export function negation(value: Expression): Expression {
  return new VectorExpression('not', [value], BOOLEAN, ([vector]) => not(vector));
}

/** `IS NULL`, or `IS NOT NULL` when negated. */
export function nullTest(value: Expression, negated: boolean): Expression {
  return new VectorExpression(negated ? 'isnotnull' : 'isnull', [value], BOOLEAN, ([vector]) =>
    isNull(vector, negated),
  );
}

/**
 * Moves a NOT inwards to `IN (SELECT ...)`, which gives false instead of NULL with and without
 * NOT; undefined when there is no such part.
 */
function negateQueries(expr: Expr): Expr | undefined {
  if (expr.kind === 'in-query') {
    return { ...expr, negated: !expr.negated };
  }
  if (expr.kind === 'unary' && expr.op === 'not') {
    return negateQueries(expr.operand) && expr.operand;
  }
  if (expr.kind !== 'binary' || (expr.op !== 'and' && expr.op !== 'or')) {
    return undefined;
  }
  const [left, right] = [negateQueries(expr.left), negateQueries(expr.right)];
  if (!left && !right) {
    return undefined;
  }
  return {
    kind: 'binary',
    op: expr.op === 'and' ? 'or' : 'and',
    left: left ?? { kind: 'unary', op: 'not', operand: expr.left },
    right: right ?? { kind: 'unary', op: 'not', operand: expr.right },
  };
}

/** A condition for two values of the same type to be equal. */
export function equality(sides: {
  readonly left: Expression;
  readonly right: Expression;
  readonly nullSafe: boolean;
}): Expression {
  const { left, right } = sides;
  return sides.nullSafe
    ? nullSafe(left, right)
    : new VectorExpression('=', [left, right], BOOLEAN, ([a, b]) => compare('=', a, b));
}

function nullSafe(left: Expression, right: Expression): Expression {
  return new VectorExpression('<=>', [left, right], BOOLEAN, ([a, b]) => nullSafeEqual(a, b));
}

function mismatch(op: string, left: Expression, right: Expression): SqlError {
  return new SqlError(
    `Cannot apply ${op} to ${sqlTypeName(left.type)} and ${sqlTypeName(right.type)}`,
  );
}

function isNumberOrNull(type: DataType): boolean {
  return isNumeric(type) || type.name === 'null';
}

function fieldIndex(type: StructType, name: string): number {
  const wanted = name.toLowerCase();
  const index = type.fields.findIndex((field) => field.name.toLowerCase() === wanted);
  if (index < 0) {
    const names = type.fields.map((field) => field.name).join(', ');
    throw new SqlError(`There is no field '${name}' among ${names}`);
  }
  return index;
}

function quote(name: string): string {
  return `\`${name}\``;
}
