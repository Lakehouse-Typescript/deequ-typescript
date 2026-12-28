const EPSILON = 1e-14;
const TINY = 1e-50;
const HALF_LOG_TWO_PI = 0.9189385332046727;

/** Pearson's goodness-of-fit test. */
export interface ChiSquareResult {
  readonly statistic: number;
  readonly pValue: number;
}

/** Tests whether the observed counts fit the expected ones, which are scaled to the same sum. */
export function chiSquareTest(
  observed: readonly number[],
  expected: readonly number[],
): ChiSquareResult {
  const observedSum = observed.reduce((sum, value) => sum + value, 0);
  const expectedSum = expected.reduce((sum, value) => sum + value, 0);
  const scale = Math.abs(observedSum - expectedSum) < 1e-7 ? 1 : observedSum / expectedSum;
  let statistic = 0;
  for (let i = 0; i < observed.length; i++) {
    const wanted = expected[i] * scale;
    if (expected[i] === 0) {
      return { statistic: Infinity, pValue: observed[i] === 0 ? NaN : 0 };
    }
    statistic += (observed[i] - wanted) ** 2 / wanted;
  }
  const degrees = observed.length - 1;
  return { statistic, pValue: regularizedGammaQ(degrees / 2, statistic / 2) };
}

/** The regularized upper incomplete gamma function Q(a, x). */
function regularizedGammaQ(a: number, x: number): number {
  if (Number.isNaN(x) || x < 0) {
    return NaN;
  }
  if (x === 0) {
    return 1;
  }
  if (x === Infinity) {
    return 0;
  }
  const factor = Math.exp(a * Math.log(x) - x - logGamma(a));
  // Compute small upper tails directly, since the lower tail can round to 1.
  return x >= a + 1 ? factor * upperFraction(a, x) : 1 - factor * lowerSeries(a, x);
}

function lowerSeries(a: number, x: number): number {
  let term = 1 / a;
  let sum = term;
  for (let n = 1; Math.abs(term / sum) > EPSILON; n++) {
    term *= x / (a + n);
    sum += term;
  }
  return sum;
}

/** Lentz's method for the continued fraction of the upper incomplete gamma function. */
function upperFraction(a: number, x: number): number {
  let b = x + 1 - a;
  let c = 1 / TINY;
  let d = 1 / b;
  let result = d;
  let delta = 0;
  for (let n = 1; Math.abs(delta - 1) > EPSILON; n++) {
    const numerator = -n * (n - a);
    b += 2;
    d = 1 / nonZero(numerator * d + b);
    c = nonZero(b + numerator / c);
    delta = c * d;
    result *= delta;
  }
  return result;
}

function nonZero(value: number): number {
  return Math.abs(value) < TINY ? TINY : value;
}

/** Stirling's series, after moving small arguments up to where it is exact. */
function logGamma(value: number): number {
  let x = value;
  let product = 1;
  while (x < 15) {
    product *= x;
    x += 1;
  }
  const inverse = 1 / (x * x);
  const series =
    (1 / 12 - inverse * (1 / 360 - inverse * (1 / 1260 - inverse * (1 / 1680 - inverse / 1188)))) /
    x;
  return (x - 0.5) * Math.log(x) - x + HALF_LOG_TWO_PI + series - Math.log(product);
}
