import { Dataset } from '../data/dataset.ts';
import { typeName } from '../types/data-type.ts';
import type { Schema } from '../types/schema.ts';
import type { Rows } from './columns.ts';
import { compareRatio, comparisonFailed, type ComparisonResult } from './result.ts';

/** Compares the columns of two datasets. */
export const SchemaMatch = {
  /**
   * Checks the share of columns that `reference` has under the same name, in the same case and
   * with the same type. The order of the columns and the element types of arrays, maps and structs
   * do not matter.
   */
  async matchSchema(
    primary: Rows<any>,
    reference: Rows<any>,
    assertion: (ratio: number) => boolean,
  ): Promise<ComparisonResult> {
    const types = typesByName(Dataset.from(primary).schema);
    const referenceTypes = typesByName(Dataset.from(reference).schema);
    if (types.size === 0 || referenceTypes.size === 0) {
      return comparisonFailed('One or both DataFrames have no columns');
    }
    if (types.size !== referenceTypes.size) {
      return comparisonFailed('Column counts do not match');
    }
    const matches = [...types].filter(([name, type]) => referenceTypes.get(name) === type).length;
    const ratio = matches / types.size;
    return compareRatio(
      ratio,
      assertion,
      () => `${(ratio * 100).toFixed(2)}% of columns passed the threshold`,
    );
  },
};

function typesByName(schema: Schema): Map<string, string> {
  return new Map(schema.fields.map(({ name, type }) => [name, typeName(type)]));
}
