import type { Dataset } from '../data/dataset.ts';
import { type Expression, VectorExpression } from '../sql/expression.ts';
import { BOOLEAN } from '../types/data-type.ts';
import { BooleanVector } from '../vector/vector.ts';
import type { FilteredRowOutcome } from './options.ts';

/**
 * Restricts the outcome of single rows to those for which the `where` condition is true.
 *
 * @param unknown what becomes of rows for which the condition is NULL: they have no outcome
 *   (`null`), count as left out (`filtered`) or keep their outcome (`keep`). Deequ differs here
 *   from analyzer to analyzer.
 */
export function filteredOutcome(
  data: Dataset<any>,
  outcome: Expression,
  options: { readonly where?: string; readonly filteredRow?: FilteredRowOutcome },
  unknown: 'null' | 'filtered' | 'keep',
): Expression {
  const { where, filteredRow = 'true' } = options;
  if (where === undefined) {
    return outcome;
  }
  return new VectorExpression(
    `outcome of selected rows (${filteredRow}, ${unknown})`,
    [data.resolveCondition(where), outcome],
    BOOLEAN,
    ([condition, value], length) => {
      const isSelected = condition as BooleanVector;
      const outcomes = value as BooleanVector;
      const values = new Uint8Array(length);
      const nulls = new Uint8Array(length);
      for (let i = 0; i < length; i++) {
        const isUnknown = isSelected.nulls !== null && isSelected.nulls[i] === 1;
        if (isUnknown ? unknown === 'keep' : isSelected.values[i] === 1) {
          values[i] = outcomes.values[i];
          nulls[i] = outcomes.nulls === null ? 0 : outcomes.nulls[i];
        } else if (filteredRow === 'null' || (isUnknown && unknown === 'null')) {
          nulls[i] = 1;
        } else {
          values[i] = 1;
        }
      }
      return new BooleanVector(BOOLEAN, values, nulls);
    },
  );
}
