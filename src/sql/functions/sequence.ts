import { SqlError } from '../../errors.ts';
import {
  arrayOf,
  type DataType,
  INTERVAL,
  intervalKind,
  type IntervalType,
  isIntegral,
  sqlTypeName,
} from '../../types/data-type.ts';
import { type Cell, IntervalCell, wideCell } from '../../vector/vector.ts';
import { widerCommonType } from '../coercion.ts';
import {
  fromLocalMicros,
  joinMicros,
  splitMicros,
  type TimeZone,
  toLocalMicros,
  UTC,
} from '../datetime.ts';
import { castTo, type Expression, RowExpression } from '../expression.ts';
import { dayTimeMicros, negateInterval } from '../interval.ts';
import { addToTimestamp } from '../temporal.ts';
import { FunctionLibrary } from './library.ts';
import { checkArrayLength } from './limits.ts';

const library = new FunctionLibrary();
export { library as sequenceFunctions };

type Integer = number | bigint;

const DAY = 86_400_000_000n;
/** The shortest month in microseconds, from which the length of a sequence is estimated. */
const MONTH = 28n * DAY;
const ONE_DAY = new IntervalCell(0, 1, 0n);

library.define('sequence', {
  arity: [2, 3],
  build: (given, { zone }) => {
    const isStep = (arg: Expression) => arg.type.name === 'interval';
    const common = widerCommonType(given.filter((arg) => !isStep(arg)).map((arg) => arg.type));
    const args = given.map((arg) => (isStep(arg) || !common ? arg : castTo(arg, common, zone)));
    const [start, stop, step] = args;
    const type = arrayOf(start.type);
    if (common && isIntegral(common) && !args.some(isStep)) {
      return new RowExpression('sequence', args, type, (from: Integer, to: Integer, by?: Integer) =>
        integers(from, to, by ?? (from <= to ? 1 : -1)),
      );
    }
    if (isStep(start) || isStep(stop) || !isMoment(start.type) || (step && !isStep(step))) {
      const types = given.map((arg) => sqlTypeName(arg.type)).join(', ');
      throw new SqlError(`sequence cannot be made from values of the types ${types}`);
    }
    const stepType = step ? (step.type as IntervalType) : INTERVAL;
    const inZone = start.type.name === 'timestamp_ntz' ? UTC : zone;
    const make = start.type.name === 'date' ? dates : timestamps;
    return new RowExpression(
      'sequence',
      args,
      type,
      (from: Integer, to: Integer, by?: IntervalCell) => {
        const oneDay = from <= to ? ONE_DAY : negateInterval(ONE_DAY);
        return make(from, to, splitStep(by ?? oneDay, stepType), inZone);
      },
    );
  },
});

function isMoment(type: DataType): boolean {
  return type.name === 'date' || type.name === 'timestamp' || type.name === 'timestamp_ntz';
}

/** Checks the direction and the length of a sequence. */
function checkSteps(from: bigint, to: bigint, by: bigint): number {
  const isEmpty = by === 0n ? from !== to : by > 0n ? from > to : from < to;
  if (isEmpty) {
    throw new SqlError(`A sequence cannot go from ${from} to ${to} in steps of ${by}`);
  }
  const length = from === to ? 1 : 1 + Number((to - from) / by);
  checkArrayLength('sequence', length);
  return length;
}

function integers(from: Integer, to: Integer, by: Integer): Cell[] {
  const [first, last, step] = [BigInt(from), BigInt(to), BigInt(by)];
  const length = checkSteps(first, last, step);
  if ([from, to, by, wideCell(last - first)].every((value) => typeof value === 'number')) {
    return Array.from({ length }, (_, i) => (from as number) + i * (by as number));
  }
  return Array.from({ length }, (_, i) => wideCell(first + BigInt(i) * step));
}

/** Splits a step of days and time into whole days and the rest. */
function splitStep(step: IntervalCell, type: IntervalType): IntervalCell {
  if (intervalKind(type) !== 'day-time') {
    return step;
  }
  const micros = dayTimeMicros(step);
  return new IntervalCell(0, Number(micros / DAY), micros % DAY);
}

function dates(from: Integer, to: Integer, step: IntervalCell, zone: TimeZone): Cell[] {
  if (step.months === 0 && step.days === 0) {
    throw new SqlError('The step of a sequence of dates must be at least a day');
  }
  if (step.months === 0 && step.microseconds === 0n) {
    return integers(from, to, step.days);
  }
  const instant = (days: Integer) => fromLocalMicros(joinMicros(Number(days), 0), zone);
  return instants(instant(from), instant(to), step, zone).map(
    (micros) => splitMicros(toLocalMicros(micros, zone)).days,
  );
}

function timestamps(from: Integer, to: Integer, step: IntervalCell, zone: TimeZone): Cell[] {
  return step.months === 0 && step.days === 0
    ? integers(from, to, wideCell(step.microseconds))
    : instants(from, to, step, zone);
}

/** Adds multiples of the step to the start, so that the end of a month is found again. */
function instants(from: Integer, to: Integer, step: IntervalCell, zone: TimeZone): Integer[] {
  const size = BigInt(step.months) * MONTH + BigInt(step.days) * DAY + step.microseconds;
  checkSteps(BigInt(from), BigInt(to), size);
  if (size === 0n) {
    return [from];
  }
  const end = BigInt(to);
  const result: Integer[] = [];
  let at = from;
  // Spark lets a descending sequence go one microsecond too far.
  while (size > 0n ? at <= end : at >= end - 1n) {
    result.push(at);
    const count = result.length;
    const moved = new IntervalCell(
      count * step.months,
      count * step.days,
      BigInt(count) * step.microseconds,
    );
    at = addToTimestamp(from, moved, zone);
  }
  return result;
}
