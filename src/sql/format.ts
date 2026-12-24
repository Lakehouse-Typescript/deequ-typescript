/** Formats a double the way Java and Scala do: `1.0`, `0.001`, `1.0E10`, `NaN`. */
export function formatDouble(value: number): string {
  if (Number.isNaN(value)) {
    return 'NaN';
  }
  if (!Number.isFinite(value)) {
    return value > 0 ? 'Infinity' : '-Infinity';
  }
  if (value === 0) {
    return Object.is(value, -0) ? '-0.0' : '0.0';
  }
  const size = Math.abs(value);
  if (size >= 1e-3 && size < 1e7) {
    const text = String(value);
    return text.includes('.') ? text : `${text}.0`;
  }
  const shortest = value.toExponential();
  // Java gives at least two digits, which matters for the smallest numbers: 4.9E-324.
  return scientific(shortest.includes('.') ? shortest : value.toExponential(1));
}

/** Formats a number that was rounded to 32 bits with the fewest digits that identify it. */
export function formatFloat(value: number): string {
  if (!Number.isFinite(value) || value === 0) {
    return formatDouble(value);
  }
  let digits = '';
  for (let precision = 2; precision <= 9; precision++) {
    digits = value.toExponential(precision - 1);
    if (Math.fround(Number(digits)) === value) {
      break;
    }
  }
  const size = Math.abs(value);
  if (size >= 1e-3 && size < 1e7) {
    const text = String(Number(digits));
    return text.includes('.') ? text : `${text}.0`;
  }
  return scientific(digits);
}

function scientific(text: string): string {
  const [mantissa, exponent] = text.split('e');
  const shown = mantissa.includes('.') ? mantissa.replace(/\.?0+$/, '') : mantissa;
  return `${shown.includes('.') ? shown : `${shown}.0`}E${Number(exponent)}`;
}

/** Formats a decimal with all digits of its scale, as `BigDecimal.toPlainString` does. */
export function formatDecimal(unscaled: number | bigint, scale: number): string {
  const text = String(unscaled);
  if (scale === 0) {
    return text;
  }
  const negative = text[0] === '-';
  const digits = (negative ? text.slice(1) : text).padStart(scale + 1, '0');
  const point = digits.length - scale;
  return `${negative ? '-' : ''}${digits.slice(0, point)}.${digits.slice(point)}`;
}
