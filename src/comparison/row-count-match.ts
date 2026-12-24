import { Dataset } from '../data/dataset.ts';
import { formatDouble } from '../sql/format.ts';
import type { Rows } from './columns.ts';
import { compareRatio, type ComparisonResult } from './result.ts';

/** Compares how many rows two datasets have. */
export const RowCountMatch = {
  /**
   * Checks the number of rows in `primary` divided by the number in `reference`. The ratio is
   * infinite for an empty reference and NaN when both are empty.
   */
  async matchRowCounts(
    primary: Rows<any>,
    reference: Rows<any>,
    assertion: (ratio: number) => boolean,
  ): Promise<ComparisonResult> {
    const ratio = (await Dataset.from(primary).count()) / (await Dataset.from(reference).count());
    return compareRatio(
      ratio,
      assertion,
      () => `Value: ${formatDouble(ratio)} does not meet the constraint requirement.`,
    );
  },
};
