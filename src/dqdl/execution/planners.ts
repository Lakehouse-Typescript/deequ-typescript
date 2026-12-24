import { JavaRegex } from '../../sql/java-regex.ts';
import { DeequError } from '../../errors.ts';
import type { DQRule } from '../model/rule.ts';
import { columnLengthPlan } from './column-length.ts';
import { columnValuesPlan } from './column-values.ts';
import { customSqlRowsPlan } from './custom-sql.ts';
import { type Planner, type RuleContext, type RulePlan, unsupported } from './plan.ts';
import {
  aggregateMatchPlan,
  datasetMatchPlan,
  referentialIntegrityPlan,
  rowCountMatchPlan,
  schemaMatchPlan,
} from './references.ts';
import { columnDataTypePlan, dataFreshnessPlan } from './row-conditions.ts';
import { parameter } from './rule-parts.ts';
import { customSqlValuePlan, simplePlanners } from './simple-rules.ts';

/** `ColumnNamesMatchPattern`: whether a pattern is found in the names of all columns. */
const columnNamesPlan: Planner = (rule, { data }) => {
  const source = parameter(rule, 'PatternToMatch');
  return {
    evaluate() {
      const pattern = patternOf(source);
      const { columns } = data;
      const others = columns.filter((name) => !pattern.test(name));
      const ratio = (columns.length - others.length) / columns.length;
      return {
        passed: others.length === 0,
        reason:
          others.length === 0
            ? undefined
            : `Columns that do not match the pattern: ${others.join(', ')}`,
        metrics: { 'Dataset.*.ColumnNamesPatternMatchRatio': ratio },
      };
    },
  };
};

function patternOf(source: string): JavaRegex {
  try {
    return new JavaRegex(source);
  } catch (cause) {
    const message = `Invalid regex pattern '${source}' for ColumnNamesMatchPattern rule`;
    throw new DeequError('INVALID_ARGUMENT', message, { cause });
  }
}

const PLANNERS: Readonly<Record<string, Planner>> = {
  ...simplePlanners,
  AggregateMatch: aggregateMatchPlan,
  ColumnDataType: columnDataTypePlan,
  ColumnLength: columnLengthPlan,
  ColumnNamesMatchPattern: columnNamesPlan,
  ColumnValues: columnValuesPlan,
  CustomSql: (rule, context) =>
    rule.condition?.kind === 'number'
      ? customSqlValuePlan(rule, context)
      : customSqlRowsPlan(rule, context),
  DataFreshness: dataFreshnessPlan,
  DatasetMatch: datasetMatchPlan,
  ReferentialIntegrity: referentialIntegrityPlan,
  RowCountMatch: rowCountMatchPlan,
  SchemaMatch: schemaMatchPlan,
};

/** Finds out how to evaluate a rule that has no nested rules. */
export function planRule(rule: DQRule, context: RuleContext): RulePlan {
  if (rule.ruleType === 'Composite') {
    throw unsupported('Composite rule must have at least one nested rule');
  }
  if (!Object.hasOwn(PLANNERS, rule.ruleType)) {
    throw unsupported(`No converter found for rule type: ${rule.ruleType}`);
  }
  return PLANNERS[rule.ruleType](rule, context);
}
