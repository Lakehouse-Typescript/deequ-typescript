import { parseDate } from '../../sql/datetime.ts';
import { DeequError } from '../../errors.ts';
import { type ComparisonOperator, OperandCondition } from './condition.ts';
import type { Duration } from './duration-condition.ts';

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
  readonly date: string;

  constructor(date: string) {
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

/** A time of today such as `"9:30 PM"` or `"21:30"`. */
export class StaticDateTime {
  readonly dateTime: Date;
  /** The time as it was written. */
  readonly text: string;

  constructor(dateTime: Date, text: string) {
    this.dateTime = dateTime;
    this.text = text;
  }

  evaluate(): Date {
    return this.dateTime;
  }

  toString(): string {
    return `"${this.text}"`;
  }
}

/** The current minute, written `now()`. */
export class CurrentDate {
  evaluate(now = new Date()): Date {
    return new Date(Math.floor(now.getTime() / MINUTE) * MINUTE);
  }

  toString(): string {
    return 'now()';
  }
}

/** A time before or after the current minute, such as `(now() - 3 days)`. */
export class CurrentDateExpression {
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

export class NullDateExpression {
  evaluate(): null {
    return null;
  }

  toString(): string {
    return 'NULL';
  }
}

/** A condition on a date, such as `> (now() - 3 days)`. */
export class DateBasedCondition extends OperandCondition<ComparisonOperator, DateExpression> {
  readonly kind = 'date';
}
