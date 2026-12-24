import type { Dataset } from '../data/dataset.ts';
import { formatDouble } from '../sql/format.ts';
import { compareRatio, type ComparisonResult } from './result.ts';

/** Compares how many rows two datasets have. */
export const RowCountMatch = {
  /**
   * Checks the number of rows in `primary` divided by the number in `reference`. The ratio is
   * infinite for an empty reference and NaN when both are empty.
   */
  async matchRowCounts(
    primary: Dataset<any>,
    reference: Dataset<any>,
    assertion: (ratio: number) => boolean,
  ): Promise<ComparisonResult> {
    const ratio = (await primary.count()) / (await reference.count());
    return compareRatio(
      ratio,
      assertion,
      () => `Value: ${formatDouble(ratio)} does not meet the constraint requirement.`,
    );
  },
};
