import { require } from '../../errors.ts';
import { type ComparisonOperator, OperandCondition } from './condition.ts';
import { decimalText } from './text.ts';

/** What the length of a {@link Duration} is counted in. */
export type DurationUnit = 'days' | 'hours' | 'minutes';

const MINUTES = { days: 1440, hours: 60, minutes: 1 } as const;

/** A length of time such as `3 days`. The amount is a whole number. */
export class Duration {
  readonly amount: number;
  readonly unit: DurationUnit;

  constructor(amount: number, unit: DurationUnit) {
    const isWhole = Number.isInteger(amount) && amount >= 0;
    require(isWhole, `'${amount} ${unit}' does not have a whole number`);
    this.amount = amount;
    this.unit = unit;
  }

  get minutes(): number {
    return this.amount * MINUTES[this.unit];
  }

  toString(): string {
    return `${decimalText(this.amount)} ${this.unit}`;
  }
}

/** A condition on an age, such as `<= 24 hours`. */
export class DurationBasedCondition extends OperandCondition<ComparisonOperator, Duration> {
  readonly kind = 'duration';
}
