import { identity } from '../analyzers/scala-text.ts';
import { type ConstraintResult, isEmptyByFilter } from '../constraints/constraint.ts';
import type { Dataset } from '../data/dataset.ts';
import type { RowValue } from '../metrics/row-level.ts';
import { logical } from '../sql/bind.ts';
import { type Expression, Literal, selection, VectorExpression } from '../sql/expression.ts';
import { BOOLEAN } from '../types/data-type.ts';
import { BooleanVector, type NumberVector } from '../vector/vector.ts';

/** Whether each row meets a constraint; undefined when the constraint cannot tell. */
async function rowOutcome(
  data: Dataset<any>,
  { constraint: { analyzer, rowLevel }, metric }: ConstraintResult,
): Promise<Expression | undefined> {
  if (rowLevel === undefined) {
    return undefined;
  }
  // Without a selected row there is no number, but the other rows still have their outcome.
  const judgesRows = metric?.success || isEmptyByFilter(analyzer, metric);
  const column = judgesRows ? analyzer?.rowLevelColumn() : undefined;
  if (column?.kind === 'outcome') {
    return column.resolve(data);
  }
  if (column !== undefined && rowLevel.assertion !== undefined) {
    return assertedValue(data, column, rowLevel.assertion);
  }
  return rowLevel.whenMissing === 'fail' ? new Literal(BOOLEAN, false) : undefined;
}

/** Whether each row meets all constraints of a check that can tell; undefined when none can. */
export async function checkOutcome(
  data: Dataset<any>,
  results: readonly ConstraintResult[],
): Promise<Expression | undefined> {
  const outcomes = await Promise.all(results.map((result) => rowOutcome(data, result)));
  return outcomes.reduce((a, b) => (a && b ? logical('and', a, b) : (a ?? b)), undefined);
}

/** Applies an assertion to the number of each row. */
function assertedValue(
  data: Dataset<any>,
  column: RowValue,
  assertion: (value: number) => boolean,
): Expression {
  const { whenNull, whenFiltered } = column;
  const filter = column.resolveFilter(data);
  const children = filter === undefined ? [column.resolve(data)] : [column.resolve(data), filter];
  return new VectorExpression(
    `outcome of assertion ${identity(assertion)}, ${whenNull} or ${whenFiltered}`,
    children,
    BOOLEAN,
    ([numbers, condition], length) => {
      const { values, nulls } = numbers as NumberVector;
      const selected = condition && selection(condition);
      const outcomes = new Uint8Array(length);
      const isUnknown = new Uint8Array(length);
      for (let i = 0; i < length; i++) {
        const isSelected = selected === undefined || selected[i] === 1;
        const hasValue = nulls === null || nulls[i] === 0;
        const outcome = !isSelected
          ? whenFiltered
          : hasValue
            ? assertion(values[i])
            : whenNull;
        outcomes[i] = outcome ? 1 : 0;
        isUnknown[i] = outcome === null ? 1 : 0;
      }
      return new BooleanVector(BOOLEAN, outcomes, isUnknown);
    },
  );
}
