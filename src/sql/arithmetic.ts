import { SqlError } from '../errors.ts';
import {
  type DataType,
  DOUBLE,
  isFloating,
  type DecimalType,
  LONG,
} from '../types/data-type.ts';
import {
  BigIntVector,
  type Cell,
  cellAt,
  mergeNulls,
  type Nulls,
  NumberVector,
  toDoubles,
  type Vector,
  VectorBuilder,
  wideCell,
} from '../vector/vector.ts';
import { wrapLong } from './cast.ts';
import {
  adjustPrecisionScale,
  boundedDecimal,
  divideHalfUp,
  fits,
  pow10,
  SAFE_DIGITS,
} from './decimal.ts';

export type ArithmeticOperator = '+' | '-' | '*' | '/' | '%' | 'div' | 'pmod';

const MAX_SAFE = Number.MAX_SAFE_INTEGER;

/** The type of an arithmetic result for operands that already have a common type. */
export function arithmeticType(op: ArithmeticOperator, a: DataType, b: DataType): DataType {
  if (a.name !== 'decimal' || b.name !== 'decimal') {
    return op === 'div' ? LONG : a;
  }
  const { precision: p1, scale: s1 } = a;
  const { precision: p2, scale: s2 } = b;
  switch (op) {
    case '+':
    case '-': {
      const scale = Math.max(s1, s2);
      return adjustPrecisionScale(Math.max(p1 - s1, p2 - s2) + scale + 1, scale);
    }
    case '*':
      return adjustPrecisionScale(p1 + p2 + 1, s1 + s2);
    case '/': {
      const scale = Math.max(6, s1 + p2 + 1);
      return adjustPrecisionScale(p1 - s1 + s2 + scale, scale);
    }
    case 'div':
      return LONG;
    default: {
      const scale = Math.max(s1, s2);
      return adjustPrecisionScale(Math.min(p1 - s1, p2 - s2) + scale, scale);
    }
  }
}

/** Applies an operator to two columns of the same type (decimals may differ in size). */
export function arithmetic(
  op: ArithmeticOperator,
  left: Vector,
  right: Vector,
  type: DataType,
): Vector {
  if (left.type.name === 'null' || right.type.name === 'null') {
    throw new SqlError(`Cannot apply ${op} to values without a type`);
  }
  if (left.type.name === 'decimal') {
    return decimalArithmetic(op, left, right, type);
  }
  const { length } = left;
  const nulls = mergeNulls(left.nulls, right.nulls, length);
  if (isFloating(left.type)) {
    return floatingArithmetic(op, toDoubles(left), toDoubles(right), nulls, type);
  }
  if (left.type.name === 'long') {
    return longArithmetic(op, left, right, nulls, type);
  }
  return intArithmetic(op, left as NumberVector, right as NumberVector, nulls, type);
}

function nullsWhereZero(divisors: Float64Array, nulls: Nulls): Nulls {
  const length = divisors.length;
  let result: Uint8Array | null = null;
  for (let i = 0; i < length; i++) {
    if (divisors[i] === 0) {
      result ??= nulls === null ? new Uint8Array(length) : nulls.slice();
      result[i] = 1;
    }
  }
  return result ?? nulls;
}

function floatingArithmetic(
  op: ArithmeticOperator,
  a: Float64Array,
  b: Float64Array,
  given: Nulls,
  type: DataType,
): Vector {
  const length = a.length;
  const values = new Float64Array(length);
  let nulls = given;
  switch (op) {
    case '+':
      for (let i = 0; i < length; i++) {
        values[i] = a[i] + b[i];
      }
      break;
    case '-':
      for (let i = 0; i < length; i++) {
        values[i] = a[i] - b[i];
      }
      break;
    case '*':
      for (let i = 0; i < length; i++) {
        values[i] = a[i] * b[i];
      }
      break;
    case '/':
      nulls = nullsWhereZero(b, nulls);
      for (let i = 0; i < length; i++) {
        values[i] = a[i] / b[i];
      }
      break;
    case '%':
      nulls = nullsWhereZero(b, nulls);
      for (let i = 0; i < length; i++) {
        values[i] = a[i] % b[i];
      }
      break;
    default:
      nulls = nullsWhereZero(b, nulls);
      for (let i = 0; i < length; i++) {
        const rest = a[i] % b[i];
        const sum = type.name === 'float' ? Math.fround(rest + b[i]) : rest + b[i];
        values[i] = rest < 0 ? sum % b[i] : rest;
      }
  }
  if (type.name === 'float') {
    for (let i = 0; i < length; i++) {
      values[i] = Math.fround(values[i]);
    }
  }
  return new NumberVector(type, values, nulls);
}

function intArithmetic(
  op: ArithmeticOperator,
  left: NumberVector,
  right: NumberVector,
  given: Nulls,
  type: DataType,
): Vector {
  const { length } = left;
  const a = left.values;
  const b = right.values;
  const values = new Float64Array(length);
  let nulls = given;
  switch (op) {
    case '+':
      for (let i = 0; i < length; i++) {
        values[i] = (a[i] + b[i]) | 0;
      }
      break;
    case '-':
      for (let i = 0; i < length; i++) {
        values[i] = (a[i] - b[i]) | 0;
      }
      break;
    case '*':
      for (let i = 0; i < length; i++) {
        values[i] = Math.imul(a[i], b[i]);
      }
      break;
    case '%':
    case 'pmod':
      nulls = nullsWhereZero(b, nulls);
      for (let i = 0; i < length; i++) {
        const rest = b[i] === 0 ? 0 : a[i] % b[i];
        values[i] = (op === 'pmod' && rest < 0 ? ((rest + b[i]) | 0) % b[i] : rest) + 0;
      }
      break;
    default:
      throw new SqlError(`Operator ${op} needs wider operands`);
  }
  if (type.name === 'byte' || type.name === 'short') {
    const shift = type.name === 'byte' ? 24 : 16;
    for (let i = 0; i < length; i++) {
      values[i] = (values[i] << shift) >> shift;
    }
  }
  return new NumberVector(type, values, nulls);
}

function longArithmetic(
  op: ArithmeticOperator,
  left: Vector,
  right: Vector,
  given: Nulls,
  type: DataType,
): Vector {
  if (left.kind === 'number' && right.kind === 'number') {
    const quick = safeLongArithmetic(op, left.values, right.values, given, type);
    if (quick) {
      return quick;
    }
  }
  return exactArithmetic(left, right, type, (a, b) => {
    switch (op) {
      case '+':
        return wrapLong(a + b);
      case '-':
        return wrapLong(a - b);
      case '*':
        return wrapLong(a * b);
      case 'div':
        return b === 0n ? null : wrapLong(a / b);
      case '%':
        return b === 0n ? null : wideCell(a % b);
      default: {
        if (b === 0n) {
          return null;
        }
        const rest = a % b;
        return wideCell(rest < 0n ? BigInt.asIntN(64, rest + b) % b : rest);
      }
    }
  });
}

/** Calculates with doubles, or gives up as soon as one result is not exact. */
function safeLongArithmetic(
  op: ArithmeticOperator,
  a: Float64Array,
  b: Float64Array,
  given: Nulls,
  type: DataType,
): Vector | undefined {
  const length = a.length;
  const values = new Float64Array(length);
  let nulls = given;
  switch (op) {
    case '+':
    case '-':
    case '*':
      for (let i = 0; i < length; i++) {
        const value = op === '+' ? a[i] + b[i] : op === '-' ? a[i] - b[i] : a[i] * b[i];
        if (value > MAX_SAFE || value < -MAX_SAFE) {
          return undefined;
        }
        values[i] = value + 0;
      }
      break;
    case 'div':
      nulls = nullsWhereZero(b, nulls);
      for (let i = 0; i < length; i++) {
        // The remainder is exact, so the quotient that is left has no rounding.
        values[i] = b[i] === 0 ? 0 : (a[i] - (a[i] % b[i])) / b[i] + 0;
      }
      break;
    default:
      nulls = nullsWhereZero(b, nulls);
      for (let i = 0; i < length; i++) {
        const rest = b[i] === 0 ? 0 : a[i] % b[i];
        values[i] = (op === 'pmod' && rest < 0 && b[i] > 0 ? rest + b[i] : rest) + 0;
      }
  }
  return new NumberVector(type, values, nulls);
}

function exactArithmetic(
  left: Vector,
  right: Vector,
  type: DataType,
  compute: (a: bigint, b: bigint) => Cell,
): Vector {
  const builder = new VectorBuilder(type, left.length);
  for (let i = 0; i < left.length; i++) {
    const a = cellAt(left, i);
    const b = cellAt(right, i);
    builder.append(
      a === null || b === null ? null : compute(BigInt(a as bigint), BigInt(b as bigint)),
    );
  }
  return builder.build();
}

function decimalArithmetic(
  op: ArithmeticOperator,
  left: Vector,
  right: Vector,
  type: DataType,
): Vector {
  const { scale: s1 } = left.type as DecimalType;
  const { scale: s2 } = right.type as DecimalType;
  if (
    left.kind === 'number' &&
    right.kind === 'number' &&
    type.name === 'decimal' &&
    type.precision <= SAFE_DIGITS &&
    (op === '+' || op === '-' || op === '*')
  ) {
    return smallDecimalArithmetic(op, left, right, type);
  }
  const scale = Math.max(s1, s2);
  const [up1, up2] = [pow10(scale - s1), pow10(scale - s2)];
  const finish = (value: bigint, from: number): Cell => {
    const to = type as DecimalType;
    const result = to.scale < from ? divideHalfUp(value, pow10(from - to.scale)) : value;
    const scaled = to.scale > from ? result * pow10(to.scale - from) : result;
    return fits(scaled, to.precision) ? wideCell(scaled) : null;
  };
  return exactArithmetic(left, right, type, (a, b) => {
    switch (op) {
      case '+':
        return finish(a * up1 + b * up2, scale);
      case '-':
        return finish(a * up1 - b * up2, scale);
      case '*':
        return finish(a * b, s1 + s2);
      case '/': {
        if (b === 0n) {
          return null;
        }
        // Spark divides to 39 digits after the point first and rounds that to the result.
        const shift = 39 + s2 - s1;
        const quotient =
          shift >= 0 ? divideHalfUp(a * pow10(shift), b) : divideHalfUp(a, b * pow10(-shift));
        return finish(quotient, 39);
      }
      case 'div':
        return b === 0n ? null : wrapLong((a * up1) / (b * up2));
      default: {
        if (b === 0n) {
          return null;
        }
        const divisor = b * up2;
        const rest = (a * up1) % divisor;
        return finish(op === 'pmod' && rest < 0n ? (rest + divisor) % divisor : rest, scale);
      }
    }
  });
}

/** Results of at most 15 digits, which doubles hold exactly at every step. */
function smallDecimalArithmetic(
  op: '+' | '-' | '*',
  left: NumberVector,
  right: NumberVector,
  type: DecimalType,
): Vector {
  const { length } = left;
  const { scale: s1 } = left.type as DecimalType;
  const { scale: s2 } = right.type as DecimalType;
  const values = new Float64Array(length);
  const [a, b] = [left.values, right.values];
  if (op === '*') {
    for (let i = 0; i < length; i++) {
      values[i] = a[i] * b[i] + 0;
    }
  } else {
    const [up1, up2] = [10 ** (type.scale - s1), 10 ** (type.scale - s2)];
    const sign = op === '-' ? -up2 : up2;
    for (let i = 0; i < length; i++) {
      values[i] = a[i] * up1 + b[i] * sign + 0;
    }
  }
  return new NumberVector(type, values, mergeNulls(left.nulls, right.nulls, length));
}

/** The negated values; the smallest integer stays as it is, as in Java. */
export function negate(vector: Vector): Vector {
  const { type, length, nulls } = vector;
  if (vector.kind === 'bigint') {
    const builder = new VectorBuilder(type, length);
    for (let i = 0; i < length; i++) {
      const cell = cellAt(vector, i);
      builder.append(
        cell === null
          ? null
          : type.name === 'long'
            ? wrapLong(-BigInt(cell as bigint))
            : wideCell(-BigInt(cell as bigint)),
      );
    }
    return builder.build();
  }
  const values = new Float64Array(length);
  const source = (vector as NumberVector).values;
  if (isFloating(type)) {
    for (let i = 0; i < length; i++) {
      values[i] = -source[i];
    }
  } else {
    const limit = { byte: 128, short: 32_768, integer: 2_147_483_648 }[type.name as 'byte'] ?? 0;
    for (let i = 0; i < length; i++) {
      values[i] = source[i] === -limit ? source[i] : -source[i];
    }
  }
  return new NumberVector(type, values, nulls);
}

/** The sum type of a decimal column: ten more digits, as Spark's `sum` gives. */
export function sumType(type: DataType): DataType {
  if (type.name === 'decimal') {
    return boundedDecimal(type.precision + 10, type.scale);
  }
  return isFloating(type) ? DOUBLE : LONG;
}

/** Whether a vector holds integers beyond the range that doubles represent exactly. */
export function isBig(vector: Vector): vector is BigIntVector {
  return vector.kind === 'bigint';
}
