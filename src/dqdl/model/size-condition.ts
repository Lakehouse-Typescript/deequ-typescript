import { require } from '../../errors.ts';
import { type ComparisonOperator, OperandCondition } from './condition.ts';
import { decimalText } from './text.ts';

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const;

/** What a {@link Size} is counted in, each 1024 times the one before. */
export type SizeUnit = (typeof UNITS)[number];

/** The size of a file such as `10 MB`. The amount is a whole number. */
export class Size {
  readonly amount: number;
  readonly unit: SizeUnit;

  constructor(amount: number, unit: SizeUnit) {
    const isWhole = Number.isInteger(amount) && amount >= 0;
    require(isWhole, `'${amount} ${unit}' does not have a whole number`);
    this.amount = amount;
    this.unit = unit;
  }

  get bytes(): number {
    return this.amount * 1024 ** UNITS.indexOf(this.unit);
  }

  toString(): string {
    return `${decimalText(this.amount)} ${this.unit}`;
  }
}

/** A condition on the size of a file, such as `< 10 MB`. */
export class SizeBasedCondition extends OperandCondition<ComparisonOperator, Size> {
  readonly kind = 'size';
}
