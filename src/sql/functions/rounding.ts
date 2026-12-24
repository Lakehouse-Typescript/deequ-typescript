import { SqlError } from '../../errors.ts';
import {
  type DataType,
  decimal,
  type DecimalType,
  isFloating,
  MAX_PRECISION,
} from '../../types/data-type.ts';
import {
  type Cell,
  cellAt,
  NumberVector,
  type Vector,
  VectorBuilder,
  wideCell,
} from '../../vector/vector.ts';
import { wrapLong } from '../cast.ts';
import { fits, parseDecimal, pow10 } from '../decimal.ts';

/** How a number between two candidates is rounded. */
export type RoundingMode = 'half-up' | 'half-even' | 'ceiling' | 'floor';

function isRoundedUp(rest: number, mode: RoundingMode, isNegative: boolean, isOdd: boolean) {
  switch (mode) {
    case 'ceiling':
      return !isNegative;
    case 'floor':
      return isNegative;
    default:
      return rest > 0 || (rest === 0 && (mode === 'half-up' || isOdd));
  }
}

/** Divides by a power of ten and rounds. */
export function divideRounded(value: bigint, digits: number, mode: RoundingMode): bigint {
  const divisor = pow10(digits);
  const quotient = value / divisor;
  const rest = value % divisor;
  if (rest === 0n) {
    return quotient;
  }
  const isNegative = value < 0n;
  const twice = (isNegative ? -rest : rest) * 2n;
  const order = twice > divisor ? 1 : twice === divisor ? 0 : -1;
  const isUp = isRoundedUp(order, mode, isNegative, quotient % 2n !== 0n);
  return isUp ? quotient + (isNegative ? -1n : 1n) : quotient;
}

/** The type of a decimal rounded to a number of digits after the point. */
export function roundedType(type: DataType, scale: number): DataType {
  if (type.name !== 'decimal') {
    return type;
  }
  const integerDigits = type.precision - type.scale + 1;
  if (scale < 0) {
    return decimal(Math.min(Math.max(integerDigits, -scale + 1), MAX_PRECISION), 0);
  }
  const newScale = Math.min(type.scale, scale);
  return decimal(Math.min(integerDigits + newScale, MAX_PRECISION), newScale);
}

/** Rounds a column to a number of digits after the point, or before it when negative. */
export function roundVector(
  vector: Vector,
  scale: number,
  mode: RoundingMode,
  type: DataType,
): Vector {
  if (type.name === 'decimal') {
    return roundDecimals(vector, scale, mode, type);
  }
  if (isFloating(type)) {
    return roundDoubles(vector as NumberVector, scale, mode);
  }
  return scale >= 0 ? vector : roundIntegers(vector, -scale, mode);
}

function roundDoubles(vector: NumberVector, scale: number, mode: RoundingMode): Vector {
  const { type, length, nulls, values } = vector;
  const result = new Float64Array(length);
  const isFloat = type.name === 'float';
  const isQuick = scale >= 0 && scale <= 22 && mode === 'half-up';
  const factor = 10 ** scale;
  for (let i = 0; i < length; i++) {
    const value = values[i];
    const size = Math.abs(value) * factor;
    let rounded: number;
    if (isQuick && size < 2 ** 40) {
      const whole = Math.floor(size);
      const distance = size - whole - 0.5;
      // Close to the middle the digits of the number decide, not its binary value.
      if (Math.abs(distance) <= size * 2 ** -50) {
        rounded = roundDouble(value, scale, mode);
      } else {
        const quotient = (distance > 0 ? whole + 1 : whole) / factor;
        rounded = value < 0 ? 0 - quotient : quotient;
      }
    } else {
      rounded = Number.isFinite(value) ? roundDouble(value, scale, mode) : value;
    }
    result[i] = isFloat ? Math.fround(rounded) : rounded;
  }
  return new NumberVector(type, result, nulls);
}

/** Rounds the shortest decimal number that stands for a double. */
export function roundDouble(value: number, scale: number, mode: RoundingMode): number {
  const parsed = parseDecimal(String(value));
  if (!parsed || parsed.scale <= scale) {
    return value + 0;
  }
  const digits = parsed.scale - scale;
  if (digits > 400) {
    return 0;
  }
  const unscaled = divideRounded(parsed.unscaled, digits, mode);
  return unscaled === 0n ? 0 : Number(`${unscaled}e${-scale}`);
}

function roundIntegers(vector: Vector, digits: number, mode: RoundingMode): Vector {
  const { type, length } = vector;
  const builder = new VectorBuilder(type, length);
  const shift = { byte: 24, short: 16, integer: 0 }[type.name as 'byte'];
  for (let i = 0; i < length; i++) {
    const cell = cellAt(vector, i);
    if (cell === null) {
      builder.append(null);
      continue;
    }
    const rounded =
      digits > 19 ? 0n : divideRounded(BigInt(cell as number), digits, mode) * pow10(digits);
    builder.append(
      shift === undefined
        ? wrapLong(rounded)
        : (Number(BigInt.asIntN(32, rounded)) << shift) >> shift,
    );
  }
  return builder.build();
}

function roundDecimals(
  vector: Vector,
  scale: number,
  mode: RoundingMode,
  type: DecimalType,
): Vector {
  const from = vector.type as DecimalType;
  const digits = from.scale - scale;
  if (digits <= 0) {
    return vector.kind === 'number'
      ? new NumberVector(type, vector.values, vector.nulls)
      : mapDecimals(vector, type, (value) => value);
  }
  if (vector.kind === 'number' && digits <= 15 && scale >= 0 && mode === 'half-up') {
    return roundSmallDecimals(vector, digits, type);
  }
  return mapDecimals(vector, type, (value) => {
    if (scale >= 0) {
      return divideRounded(value, digits, mode);
    }
    const rounded = digits > 80 ? 0n : divideRounded(value, digits, mode) * pow10(-scale);
    if (!fits(rounded, type.precision)) {
      throw new SqlError(`${rounded} has more than ${type.precision} digits`);
    }
    return rounded;
  });
}

function roundSmallDecimals(vector: NumberVector, digits: number, type: DecimalType): Vector {
  const { length, nulls, values } = vector;
  const result = new Float64Array(length);
  const divisor = 10 ** digits;
  for (let i = 0; i < length; i++) {
    const size = Math.abs(values[i]);
    const rest = size % divisor;
    const quotient = (size - rest) / divisor + (rest * 2 >= divisor ? 1 : 0);
    result[i] = values[i] < 0 ? 0 - quotient : quotient;
  }
  return new NumberVector(type, result, nulls);
}

/** Applies a function to the unscaled values; results with too many digits become NULL. */
export function mapDecimals(
  vector: Vector,
  type: DecimalType,
  compute: (unscaled: bigint) => bigint,
): Vector {
  const builder = new VectorBuilder(type, vector.length);
  for (let i = 0; i < vector.length; i++) {
    const cell: Cell = cellAt(vector, i);
    const value = cell === null ? null : compute(BigInt(cell as number | bigint));
    builder.append(value === null || !fits(value, type.precision) ? null : wideCell(value));
  }
  return builder.build();
}
