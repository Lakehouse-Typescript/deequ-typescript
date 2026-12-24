import { caseClass } from '../analyzers/scala-text.ts';
import { require } from '../errors.ts';
import { parseDecimal, pow10 } from '../sql/decimal.ts';
import { normalQuantile } from '../stats/normal.ts';

/** The bounds of a share, both between 0 and 1. */
export interface ConfidenceInterval {
  readonly lowerBound: number;
  readonly upperBound: number;
}

/** Estimates between which bounds a share lies in all of the data, going by a sample. */
export interface ConfidenceIntervalStrategy {
  /**
   * Returns the bounds between which the share of all of the data lies.
   *
   * @param ratio the share in the sample, between 0 and 1
   * @param numRecords the size of the sample, at least 1
   * @param confidence how sure to be, between 0 and 1. Default: 0.95.
   */
  calculateTargetConfidenceInterval(
    ratio: number,
    numRecords: number,
    confidence?: number,
  ): ConfidenceInterval;
}

const DEFAULT_CONFIDENCE = 0.95;

/** Checks the arguments of a strategy and passes on how many deviations the interval is wide. */
function interval(
  ratio: number,
  numRecords: number,
  confidence: number,
  boundsFor: (zScore: number) => ConfidenceInterval,
): ConfidenceInterval {
  require(ratio >= 0 && ratio <= 1, 'The ratio must be between 0 and 1');
  require(numRecords > 0, 'The number of records must be positive');
  require(confidence >= 0 && confidence <= 1, 'The confidence must be between 0 and 1');
  if (confidence === 1) {
    return { lowerBound: 0, upperBound: 1 };
  }
  const { lowerBound, upperBound } = boundsFor(normalQuantile(1 - (1 - confidence) / 2));
  return { lowerBound: Math.max(lowerBound, 0), upperBound: Math.min(upperBound, 1) };
}

/** The interval of the normal approximation, which fits large samples and ratios around a half. */
export class WaldIntervalStrategy implements ConfidenceIntervalStrategy {
  calculateTargetConfidenceInterval(
    ratio: number,
    numRecords: number,
    confidence = DEFAULT_CONFIDENCE,
  ): ConfidenceInterval {
    return interval(ratio, numRecords, confidence, (z) => {
      const error = z * Math.sqrt((ratio * (1 - ratio)) / numRecords);
      return {
        lowerBound: roundToCents([ratio, -error], 'towards zero'),
        upperBound: roundToCents([ratio, error], 'away from zero'),
      };
    });
  }

  toString(): string {
    return caseClass('WaldIntervalStrategy');
  }
}

/** The interval of Wilson, which also fits small samples and ratios close to 0 or 1. */
export class WilsonScoreIntervalStrategy implements ConfidenceIntervalStrategy {
  calculateTargetConfidenceInterval(
    ratio: number,
    numRecords: number,
    confidence = DEFAULT_CONFIDENCE,
  ): ConfidenceInterval {
    return interval(ratio, numRecords, confidence, (z) => {
      const share = z ** 2 / numRecords;
      const factor = 1 / (1 + share);
      const center = ratio + share / 2;
      const variance = (ratio * (1 - ratio)) / numRecords + share / (4 * numRecords);
      const error = z * Math.sqrt(variance);
      return {
        lowerBound: roundToCents([factor * (center - error)], 'towards zero'),
        upperBound: roundToCents([factor * (center + error)], 'away from zero'),
      };
    });
  }

  toString(): string {
    return caseClass('WilsonScoreIntervalStrategy');
  }
}

/** Adds numbers by their decimal digits and rounds the sum to two of them. */
function roundToCents(
  numbers: readonly number[],
  direction: 'towards zero' | 'away from zero',
): number {
  const decimals = numbers.map((number) => parseDecimal(String(number))!);
  const scale = Math.max(2, ...decimals.map((decimal) => decimal.scale));
  const sum = decimals.reduce((total, d) => total + d.unscaled * pow10(scale - d.scale), 0n);
  const cent = pow10(scale - 2);
  const cents = sum / cent;
  const isExact = sum % cent === 0n;
  const away = isExact || direction === 'towards zero' ? 0n : sum < 0n ? -1n : 1n;
  return Number(cents + away) / 100;
}
