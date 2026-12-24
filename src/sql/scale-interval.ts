import { SqlError } from '../errors.ts';
import type { DataType, IntervalType } from '../types/data-type.ts';
import { IntervalCell } from '../vector/vector.ts';
import { doubleToInt, doubleToLong } from './cast.ts';
import { MICROS_PER_DAY } from './datetime.ts';
import { divideHalfUp, pow10 } from './decimal.ts';
import { dayTimeMicros } from './interval.ts';
import { dayTime } from './temporal.ts';

/** Multiplies or divides an interval by a number of a type. Halves are rounded away from zero. */
export function scaleInterval(
  op: '*' | '/',
  { unit }: IntervalType,
  numberType: DataType,
): (interval: IntervalCell, number: number | bigint) => IntervalCell | null {
  const scale = numberType.name === 'decimal' ? numberType.scale : 0;
  switch (unit) {
    case 'calendar':
      return (interval, number) => scaleCalendar(op, interval, number as number);
    case 'year-month':
      return ({ months }, number) => {
        const result = scaleWhole(op, BigInt(months), number, scale);
        return new IntervalCell(Number(checkBits(result, 32)), 0, 0n);
      };
    default:
      return (interval, number) =>
        dayTime(checkBits(scaleWhole(op, dayTimeMicros(interval), number, scale), 64));
  }
}

/** Every part is scaled by itself; what is left of a day goes to the microseconds. */
function scaleCalendar(
  op: '*' | '/',
  { months, days, microseconds }: IntervalCell,
  number: number,
): IntervalCell | null {
  if (op === '/' && number === 0) {
    return null;
  }
  const scale = (amount: number): number => (op === '*' ? number * amount : amount / number);
  const wholeDays = doubleToInt(scale(days));
  const micros = scale(Number(microseconds)) + MICROS_PER_DAY * (scale(days) - wholeDays);
  return new IntervalCell(
    doubleToInt(scale(months)),
    wholeDays,
    BigInt(doubleToLong(Math.round(micros))),
  );
}

function scaleWhole(
  op: '*' | '/',
  amount: bigint,
  number: number | bigint,
  scale: number,
): bigint {
  if (op === '/' && number == 0) {
    throw new SqlError('An interval cannot be divided by zero');
  }
  if (typeof number === 'bigint' || Number.isSafeInteger(number)) {
    const [factor, unit] = [BigInt(number), pow10(scale)];
    return op === '*' ? divideHalfUp(amount * factor, unit) : divideHalfUp(amount * unit, factor);
  }
  const result = op === '*' ? Number(amount) * number : Number(amount) / number;
  if (!Number.isFinite(result)) {
    throw tooLong();
  }
  const whole = Math.trunc(result);
  return BigInt(Math.abs(result - whole) >= 0.5 ? whole + Math.sign(result) : whole);
}

function checkBits(value: bigint, bits: number): bigint {
  if (BigInt.asIntN(bits, value) !== value) {
    throw tooLong();
  }
  return value;
}

function tooLong(): SqlError {
  return new SqlError('The interval is too long');
}
