import { double } from '../analyzers/scala-text.ts';
import { quoted, sqlName, textLiteral } from '../sql/quote.ts';

/** The condition that a column has no number below 0; NULLs are fine. */
export function isNonNegative(column: string): string {
  return `COALESCE(CAST(${sqlName(column)} AS DOUBLE), 0.0) >= 0`;
}

/** The condition that a column has one of some values; NULLs are fine. */
export function isOneOf(
  column: string,
  values: readonly (string | number | bigint | boolean)[],
): string {
  const name = quoted(column);
  // As in Deequ, an empty list allows the empty text.
  const list = values.length === 0 ? "''" : values.map(literal);
  return `${name} IS NULL OR ${name} IN (${list})`;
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
