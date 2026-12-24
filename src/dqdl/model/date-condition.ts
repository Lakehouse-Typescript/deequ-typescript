import { DeequError, require } from '../../errors.ts';
import {
  findTimeZone,
  fromLocalMicros,
  parseDate,
  splitMicros,
  toLocalMicros,
} from '../../sql/datetime.ts';
import { type ComparisonOperator, OperandCondition } from './condition.ts';
import type { Duration } from './duration-condition.ts';
import { DATE, TIME } from './text.ts';

/** A point in time in a condition. */
export type DateExpression =
  | StaticDate
  | StaticDateTime
  | CurrentDate
  | CurrentDateExpression
  | NullDateExpression;

const MINUTE = 60_000;

/** A day such as `"2024-01-31"`; it stands for its first moment in UTC. */
export class StaticDate {
  readonly kind = 'date';
  readonly date: string;

  constructor(date: string) {
    require(DATE.test(date), `'${date}' is not a date like 2024-01-31`);
    this.date = date;
  }

  evaluate(): Date {
    const days = parseDate(this.date);
    if (days === null) {
      throw new DeequError('INVALID_RULESET', `'${this.date}' is not a date`);
    }
    return new Date(days * 1440 * MINUTE);
  }

  toString(): string {
    return `"${this.date}"`;
  }
}

/**
 * A time of the day such as `"9:30 PM"` or `"21:30"`. It means the day on which the rule is
 * evaluated, in the time zone that the rule has as the tag `timeZone`.
 */
export class StaticDateTime {
  readonly kind = 'time';
  readonly text: string;
  readonly #minutes: number;

  constructor(text: string) {
    const [, hour12, minute12, half, hour24, minute24] = TIME.exec(text) ?? [];
    const hour = Number(hour12 ?? hour24);
    const minute = Number(minute12 ?? minute24);
    // Both are NaN when the text looks different.
    if (!(hour <= (half === undefined ? 23 : 12) && minute <= 59)) {
      throw new DeequError('INVALID_RULESET', `'${text}' is not a time of the day`);
    }
    this.text = text;
    this.#minutes =
      (half === undefined ? hour : (hour % 12) + (half === ' PM' ? 12 : 0)) * 60 + minute;
  }

  evaluate(now = new Date(), timeZone = 'UTC'): Date {
    const zone = findTimeZone(timeZone);
    if (zone === undefined) {
      throw new DeequError('INVALID_RULESET', `'${timeZone}' is not a known time zone`);
    }
    const { days } = splitMicros(toLocalMicros(now.getTime() * 1000, zone));
    const local = (days * 1440 + this.#minutes) * MINUTE * 1000;
    return new Date(Number(fromLocalMicros(local, zone)) / 1000);
  }

  toString(): string {
    return `"${this.text}"`;
  }
}

/** The current minute, written `now()`. */
export class CurrentDate {
  readonly kind = 'now';

  evaluate(now = new Date()): Date {
    return new Date(Math.floor(now.getTime() / MINUTE) * MINUTE);
  }

  toString(): string {
    return 'now()';
  }
}

/** A time before or after the current minute, such as `(now() - 3 days)`. */
export class CurrentDateExpression {
  readonly kind = 'shifted now';
  readonly operator: '+' | '-';
  readonly duration: Duration;

  constructor(operator: '+' | '-', duration: Duration) {
    this.operator = operator;
    this.duration = duration;
  }

  evaluate(now?: Date): Date {
    const offset = this.duration.minutes * MINUTE;
    const start = new CurrentDate().evaluate(now).getTime();
    return new Date(this.operator === '-' ? start - offset : start + offset);
  }

  toString(): string {
    return `(now() ${this.operator} ${this.duration})`;
  }
}

/** `NULL` in a condition on dates, such as `in ["2024-01-31",NULL]`. */
export class NullDateExpression {
  readonly kind = 'null';

  evaluate(): null {
    return null;
  }

  toString(): string {
    return 'NULL';
  }
}

/**
 * A condition on a date, such as `> (now() - 3 days)`. `ColumnValues` compares days, so a time
 * of the day or a number of hours only counts for the day that it leads to; `DataFreshness` is
 * the rule for hours and minutes.
 */
export class DateBasedCondition extends OperandCondition<ComparisonOperator, DateExpression> {
  readonly kind = 'date';
}
