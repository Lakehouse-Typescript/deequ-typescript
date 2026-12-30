import type { Check, CheckResult } from '../checks/check.ts';
import { isEmptyByFilter, type ConstraintResult } from '../constraints/constraint.ts';

/** One entry in the standard OpenLineage dataQualityAssertions input facet. */
export type OpenLineageAssertion = {
  readonly assertion: string;
  readonly name: string;
  readonly success: boolean;
  readonly severity: 'error' | 'warn';
  readonly status: 'pass' | 'fail' | 'error' | 'skip';
  readonly column?: string;
  readonly description?: string;
  readonly actual?: string;
};

function verdict(result: ConstraintResult): OpenLineageAssertion['status'] {
  if (result.status === 'failure') {
    return result.evaluationError ? 'error' : 'fail';
  }
  // An empty filter satisfies the local check, but its assertion never ran.
  return isEmptyByFilter(result.constraint.analyzer, result.metric) ? 'skip' : 'pass';
}

function scope(column: string | undefined, name: string): string {
  return JSON.stringify([column, name]);
}

/** Assign names against the whole run so selecting checks keeps their case identities. */
export function lineageAssertions(
  results: Iterable<CheckResult>,
  forChecks: readonly Check<any, any>[],
): OpenLineageAssertion[] {
  const used = new Set<string>();
  const repeated = new Set<string>();
  const items = Array.from(results).flatMap(({ check, constraintResults }) =>
    constraintResults.map((result) => {
      const { columns } = result.constraint;
      const column = columns.length === 1 ? columns[0] : undefined;
      const name = check.description || result.metric?.name || 'constraint';
      const key = scope(column, name);
      if (used.has(key)) {
        repeated.add(key);
      }
      used.add(key);
      return { check, result, column, name, key };
    }),
  );

  const selected = new Set(forChecks);
  const suffixes = new Map<string, number>();
  const assertions: OpenLineageAssertion[] = [];
  for (const item of items) {
    const { check, result, column } = item;
    let { name } = item;
    if (repeated.has(item.key)) {
      const base = `${name} (${result.metric?.name ?? 'constraint'})`;
      const key = scope(column, base);
      let index = suffixes.get(key) ?? 1;
      name = base;
      while (used.has(scope(column, name))) {
        name = `${base} #${++index}`;
      }
      suffixes.set(key, index);
      used.add(scope(column, name));
    }
    if (selected.size && !selected.has(check)) {
      continue;
    }
    const status = verdict(result);
    assertions.push({
      assertion: String(result.constraint),
      name,
      severity: check.level === 'warning' ? 'warn' : 'error',
      success: status === 'pass',
      status,
      ...(column !== undefined && { column }),
      ...(result.actual !== undefined && { actual: result.actual }),
      ...(result.message && { description: result.message }),
    });
  }
  return assertions;
}
