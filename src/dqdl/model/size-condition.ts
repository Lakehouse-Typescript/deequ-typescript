import { type ComparisonOperator, OperandCondition } from './condition.ts';

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const;

export type SizeUnit = (typeof UNITS)[number];

/** The size of a file such as `10 MB`. */
export class Size {
  readonly amount: number;
  readonly unit: SizeUnit;

  constructor(amount: number, unit: SizeUnit) {
    this.amount = amount;
    this.unit = unit;
  }

  get bytes(): number {
    return this.amount * 1024 ** UNITS.indexOf(this.unit);
  }

  toString(): string {
    return `${this.amount} ${this.unit}`;
  }
}

/** A condition on the size of a file, such as `< 10 MB`. */
export class SizeBasedCondition extends OperandCondition<ComparisonOperator, Size> {
  readonly kind = 'size';
}
