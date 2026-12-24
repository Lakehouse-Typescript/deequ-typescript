import type { Constraint, ConstraintResult } from '../../src/constraints/constraint.ts';
import type { Dataset } from '../../src/data/dataset.ts';
import { AnalyzerContext } from '../../src/runners/analyzer-context.ts';

/** Computes the metric that a constraint needs and applies the constraint to it. */
export async function calculate(
  constraint: Constraint,
  data: Dataset<any>,
): Promise<ConstraintResult> {
  const analyzer = constraint.analyzer!;
  return constraint.evaluate(new AnalyzerContext([[analyzer, await analyzer.calculate(data)]]));
}
