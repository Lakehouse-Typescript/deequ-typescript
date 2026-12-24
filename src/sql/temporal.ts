import { IntervalCell, wideCell } from '../vector/vector.ts';
import {
  civilFromDays,
  daysFromCivil,
  daysInMonth,
  fromLocalMicros,
  joinMicros,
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
  if (interval.months !== 0 || interval.days !== 0) {
    const local = splitMicros(toLocalMicros(micros, zone));
    const days = addMonths(local.days, interval.months) + interval.days;
    instant = fromLocalMicros(joinMicros(days, local.micros), zone);
  }
  return interval.microseconds === 0n ? instant : wideCell(BigInt(instant) + interval.microseconds);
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

export function dayTime(micros: number | bigint): IntervalCell {
  return new IntervalCell(0, 0, BigInt(micros));
}
