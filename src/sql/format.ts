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
  const digits = fewestDigits(value);
  const size = Math.abs(value);
  if (size >= 1e-3 && size < 1e7) {
    const text = String(Number(digits));
    return text.includes('.') ? text : `${text}.0`;
  }
  return scientific(digits);
}

/** The shortest decimal that rounds to the 32-bit number; an even one of two that are as close. */
function fewestDigits(value: number): string {
  for (let precision = 2; precision < 9; precision++) {
    const digits = value.toExponential(precision - 1);
    if (Math.fround(Number(digits)) === value) {
      const more = value.toExponential(precision);
      const isHalfway = /5e/.test(more) && Number(more) === value;
      return isHalfway && /[13579]e/.test(digits) ? changeLastDigit(digits, -1) : digits;
    }
    // The numbers above a power of two are twice as far apart as those below it.
    if (Number.isInteger(Math.log2(Math.abs(value)))) {
      const above = changeLastDigit(digits, 1);
      if (Math.fround(Number(above)) === value) {
        return above;
      }
    }
  }
  return value.toExponential(8);
}

function changeLastDigit(text: string, change: number): string {
  const [mantissa, exponent] = text.split('e');
  const digits = mantissa.replace(/[-.]/g, '');
  const changed = `${Number(digits) + change}e${Number(exponent) - digits.length + 1}`;
  return Number(text[0] === '-' ? `-${changed}` : changed).toExponential();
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
