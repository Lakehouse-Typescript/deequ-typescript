import { IntervalCell, wideCell } from '../vector/vector.ts';
import {
  civilFromDays,
  type DayAndMicros,
  daysFromCivil,
  daysInMonth,
  fromLocalMicros,
  joinMicros,
  MICROS_PER_SECOND,
  splitMicros,
  type TimeZone,
  toLocalMicros,
} from './datetime.ts';
import { dayTimeMicros } from './interval.ts';

/** The date some months later; the day moves back when the month is shorter. */
export function addMonths(days: number, months: number): number {
  const { year, month, day } = civilFromDays(days);
  const index = year * 12 + (month - 1) + months;
  const newYear = Math.floor(index / 12);
  const newMonth = index - newYear * 12 + 1;
  return daysFromCivil(newYear, newMonth, Math.min(day, daysInMonth(newYear, newMonth)));
}

/** Adds an interval to a date, going through a timestamp only when it has a time part. */
export function addToDate(days: number, interval: IntervalCell, zone: TimeZone): number {
  if (interval.microseconds === 0n) {
    return addMonths(days, interval.months) + interval.days;
  }
  const start = fromLocalMicros(joinMicros(days, 0), zone);
  return splitMicros(toLocalMicros(addToTimestamp(start, interval, zone), zone)).days;
}

/** Adds an interval to an instant. Months and days move the clock on the wall of the zone. */
export function addToTimestamp(
  micros: number | bigint,
  interval: IntervalCell,
  zone: TimeZone,
): number | bigint {
  let instant = micros;
  if (interval.months !== 0) {
    instant = moveWallClock(instant, zone, (local) =>
      joinMicros(addMonths(local.days, interval.months), local.micros),
    );
  }
  if (interval.days !== 0) {
    instant = moveWallClock(instant, zone, (local) =>
      joinMicros(local.days + interval.days, local.micros),
    );
  }
  return interval.microseconds === 0n ? instant : wideCell(BigInt(instant) + interval.microseconds);
}

/** Changes what a wall clock shows. The offset to UTC stays the same where that is possible. */
export function moveWallClock(
  micros: number | bigint,
  zone: TimeZone,
  move: (local: DayAndMicros) => number | bigint,
): number | bigint {
  const local = splitMicros(toLocalMicros(micros, zone));
  const { days, micros: rest } = splitMicros(micros);
  const offset = zone.offsetAt(days * 86_400 + Math.floor(rest / MICROS_PER_SECOND));
  return fromLocalMicros(move(local), zone, offset);
}

/** Adds a day-time interval, which counts days as 24 hours on the wall clock. */
export function addDayTime(
  micros: number | bigint,
  interval: IntervalCell,
  zone: TimeZone,
): number | bigint {
  const total = dayTimeMicros(interval);
  const days = Number(total / 86_400_000_000n);
  return addToTimestamp(micros, new IntervalCell(0, days, total % 86_400_000_000n), zone);
}

/** An interval of a number of microseconds. */
export function dayTime(micros: number | bigint): IntervalCell {
  return new IntervalCell(0, 0, BigInt(micros));
}
