import { double } from '../analyzers/scala-text.ts';
import { quoted, sqlName, textLiteral } from '../sql/quote.ts';

/** The condition that a column has no number below 0; NULLs are fine. */
export function isNonNegative(column: string): string {
  return `COALESCE(CAST(${sqlName(column)} AS DOUBLE), 0.0) >= 0`;
}

/** The condition that a column has one of some values; NULLs are fine, also without any value. */
export function isOneOf(
  column: string,
  values: readonly (string | number | bigint | boolean)[],
): string {
  const name = quoted(column);
  const isNull = `${name} IS NULL`;
  return values.length === 0 ? isNull : `${isNull} OR ${name} IN (${values.map(literal)})`;
}

function literal(value: string | number | bigint | boolean): string {
  if (typeof value === 'string') {
    return textLiteral(value);
  }
  return Number.isInteger(value) || typeof value !== 'number' ? `${value}` : doubleLiteral(value);
}

export function doubleLiteral(value: number): string {
  return Number.isFinite(value) ? double(value) : `double('${value}')`;
}
