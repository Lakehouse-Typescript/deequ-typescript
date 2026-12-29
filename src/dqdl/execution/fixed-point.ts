import { formatDecimal } from '../../sql/format.ts';
import type { DecimalType } from '../../types/data-type.ts';
import type { ComparisonOperator } from '../model/condition.ts';
import type { AtomicNumberOperand } from '../model/number-condition.ts';

/**
 * Compare at the column's scale. Widening a 38-digit column to the scale of a
 * more precise literal would leave too few digits for its largest values.
 */
export function fixedPointSql(
  column: string,
  { precision, scale }: DecimalType,
  operator: ComparisonOperator,
  numbers: readonly AtomicNumberOperand[],
  hasNull: boolean,
): string {
  const limit = 10n ** BigInt(precision);
  const bounds = numbers.map(({ operand }) => {
    const [whole, fraction = ''] = operand.split('.');
    const units = BigInt(whole + fraction.slice(0, scale).padEnd(scale, '0'));
    const remainder = /[1-9]/.test(fraction.slice(scale));
    const negative = operand.startsWith('-');
    const floor = remainder && negative ? units - 1n : units;
    const ceil = remainder && !negative ? units + 1n : units;
    return { floor, ceil };
  });
  const present = `${column} IS NOT NULL`;
  const missing = `${column} IS NULL`;
  if (operator === '=' || operator === '!=' || operator === 'in' || operator === 'not in') {
    const negated = operator === '!=' || operator === 'not in';
    const matchesNull = negated !== hasNull;
    const values = bounds
      .filter(({ floor, ceil }) => floor === ceil && floor > -limit && floor < limit)
      .map(({ floor }) => formatDecimal(floor, scale));
    if (values.length === 0) {
      return negated ? (matchesNull ? 'TRUE' : present) : (matchesNull ? missing : 'FALSE');
    }
    const predicate = `${column} ${negated ? 'NOT IN' : 'IN'} (${values.join(', ')})`;
    return matchesNull ? `${missing} OR ${predicate}` : `${present} AND ${predicate}`;
  }
  // At a gap between two representable values, x > b is x > floor(b),
  // while x >= b is x >= ceil(b). The opposite inequalities follow by negation.
  function compare(op: '>' | '>=' | '<' | '<=', index: number): string {
    const { floor, ceil } = bounds[index];
    const value = op === '>' || op === '<=' ? floor : ceil;
    if (value <= -limit || value >= limit) {
      return (value < 0n) === op.startsWith('>') ? 'TRUE' : 'FALSE';
    }
    return `${column} ${op} ${formatDecimal(value, scale)}`;
  }
  if (operator === 'between') {
    return `${present} AND ${compare('>', 0)} AND ${compare('<', 1)}`;
  }
  if (operator === 'not between') {
    return `${present} AND (${compare('<=', 0)} OR ${compare('>=', 1)})`;
  }
  return `${present} AND ${compare(operator, 0)}`;
}
