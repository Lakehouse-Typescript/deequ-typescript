import { type ComparisonOperator, OperandCondition } from './condition.ts';

export type DurationUnit = 'days' | 'hours' | 'minutes';

const MINUTES = { days: 1440, hours: 60, minutes: 1 } as const;

/** A length of time such as `3 days`. */
export class Duration {
  readonly amount: number;
  readonly unit: DurationUnit;

  constructor(amount: number, unit: DurationUnit) {
    this.amount = amount;
    this.unit = unit;
  }

  get minutes(): number {
    return this.amount * MINUTES[this.unit];
  }

  toString(): string {
    return `${this.amount} ${this.unit}`;
  }
}

/** A condition on an age, such as `<= 24 hours`. */
export class DurationBasedCondition extends OperandCondition<ComparisonOperator, Duration> {
  readonly kind = 'duration';
}
