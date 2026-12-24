import { DataSynchronization } from '../../comparison/data-synchronization.ts';
import { ReferentialIntegrity } from '../../comparison/referential-integrity.ts';
import { RowCountMatch } from '../../comparison/row-count-match.ts';
import type { ComparisonResult, DatasetMatchFailed } from '../../comparison/result.ts';
import { SchemaMatch } from '../../comparison/schema-match.ts';
import { pathParts } from '../../data/column-path.ts';
import type { Dataset } from '../../data/dataset.ts';
import { messageOf } from '../../errors.ts';
import { runQuery } from '../../sql/query.ts';
import { sqlName } from '../../sql/quote.ts';
import { cellAt } from '../../vector/vector.ts';
import {
  type Evaluation,
  failed,
  type Planner,
  ratioEvaluation,
  type RuleContext,
  unsupported,
} from './plan.ts';
import { numberAssertion, parameter } from './rule-parts.ts';

const OUTCOME = '__dq_outcome';

/** Finds a dataset by its name; undefined when there is none. */
function source({ sources }: RuleContext, name: string): Dataset<any> | undefined {
  return Object.hasOwn(sources, name) ? sources[name] : undefined;
}

function comparison(metricName: string, result: ComparisonResult): Evaluation {
  const passed = result.status === 'succeeded';
  return {
    passed,
    reason: passed ? undefined : result.errorMessage,
    metrics: { [metricName]: result.ratio },
  };
}

/** `RowCountMatch`: compares the numbers of rows. */
export const rowCountMatchPlan: Planner = (rule, context) => {
  const alias = parameter(rule, 'ReferenceDatasetAlias');
  const assertion = numberAssertion(rule);
  return {
    async evaluate() {
      const reference = source(context, alias);
      return reference === undefined
        ? failed(`Reference dataset '${alias}' not found in additional data sources`)
        : comparison(
            `Dataset.${alias}.RowCountMatch`,
            await RowCountMatch.matchRowCounts(context.data, reference, assertion),
          );
    },
  };
};

/** `SchemaMatch`: compares the columns. */
export const schemaMatchPlan: Planner = (rule, context) => {
  const alias = parameter(rule, 'ReferenceDatasetAlias');
  const assertion = numberAssertion(rule);
  return {
    async evaluate() {
      const reference = source(context, alias);
      return reference === undefined
        ? failed(`Reference dataset '${alias}' not found`)
        : comparison(
            `Dataset.${alias}.SchemaMatch`,
            await SchemaMatch.matchSchema(context.data, reference, assertion),
          );
    },
  };
};

/** `ReferentialIntegrity`: the share of rows whose values exist in another dataset. */
export const referentialIntegrityPlan: Planner = (rule, context) => {
  const columns = names(parameter(rule, 'PrimaryDatasetColumns'));
  const target = parameter(rule, 'ReferenceDatasetColumns');
  const [, alias, list] =
    /^(.+)\.\{(.+)\}$/s.exec(target) ?? /^(.+)\.([^.]+)$/s.exec(target) ?? [];
  if (alias === undefined) {
    throw unsupported('Could not parse ReferenceDatasetColumns parameter');
  }
  const assertion = numberAssertion(rule);
  return {
    async evaluate() {
      const { data } = context;
      const reference = source(context, alias);
      if (reference === undefined) {
        return failed(`${alias} not found in additional sources`);
      }
      const result = await ReferentialIntegrity.subsetCheckRowLevel(
        data,
        columns,
        reference,
        names(list),
        { outcomeColumnName: OUTCOME },
      );
      return result.status === 'failed'
        ? failed(result.errorMessage)
        : ratioEvaluation(
            `Column.${alias}.ReferentialIntegrity`,
            await shareOfTrue(result.data),
            assertion,
          );
    },
  };
};

function names(list: string): string[] {
  return list.split(',').map((name) => name.trim());
}

async function shareOfTrue(data: Dataset<any>): Promise<number> {
  const total = await data.count();
  return (await data.where(OUTCOME).count()) / total;
}

/** `DatasetMatch`: the share of rows with a partner in another dataset. */
export const datasetMatchPlan: Planner = (rule, context) => {
  const { data } = context;
  const alias = parameter(rule, 'ReferenceDatasetAlias');
  const keys = columnMappings(parameter(rule, 'KeyColumnMappings'));
  if (keys === undefined) {
    throw unsupported('Could not parse KeyColumnMappings');
  }
  const compared = columnMappings(rule.parameters.MatchColumnMappings ?? '');
  const assertion = numberAssertion(rule);
  return {
    async evaluate() {
      const reference = source(context, alias);
      if (reference === undefined) {
        return failed(`${alias} not found in additional sources`);
      }
      const others = data.columns.filter((name) => !Object.hasOwn(keys, name));
      const compCols =
        compared ??
        (others.length === 0
          ? undefined
          : Object.fromEntries(others.map((name) => [name, name])));
      const result = await DataSynchronization.columnMatchRowLevel(data, reference, keys, {
        compCols,
        outcomeColumnName: OUTCOME,
      });
      if (result.status === 'failed') {
        return failed((result as DatasetMatchFailed).errorMessage);
      }
      return (await data.count()) === 0
        ? failed('Cannot evaluate: primary DataFrame is empty')
        : ratioEvaluation(
            `Dataset.${alias}.DatasetMatch`,
            await shareOfTrue(result.data),
            assertion,
          );
    },
  };
};

/** Reads `id->key,name`; a name alone stands for the same column in both datasets. */
function columnMappings(text: string): Record<string, string> | undefined {
  if (text === '') {
    return undefined;
  }
  return Object.fromEntries(
    text.split(',').map((mapping) => {
      const parts = mapping.trim().split('->');
      return [parts[0].trim(), parts[parts.length === 2 ? 1 : 0].trim()];
    }),
  );
}

interface Aggregate {
  readonly functionName: string;
  readonly alias: string;
  readonly column: string;
}

/** `AggregateMatch`: the ratio of two sums or averages, such as of two datasets. */
export const aggregateMatchPlan: Planner = (rule, context) => {
  const first = aggregate(parameter(rule, 'AggregateExpression1'));
  const second = aggregate(parameter(rule, 'AggregateExpression2'));
  const assertion = numberAssertion(rule);
  const instance =
    first.column === second.column ? first.column : `${first.column},${second.column}`;
  return {
    async evaluate() {
      const values: number[] = [];
      for (const { functionName, alias, column } of [first, second]) {
        const data = alias === 'primary' ? context.data : source(context, alias);
        if (data === undefined) {
          return failed(`${alias} not found in additional sources`);
        }
        const name = pathParts(data.schema, column).map(sqlName).join('.');
        const sql = `SELECT CAST(${functionName}(${name}) AS DOUBLE) FROM data`;
        try {
          const { batch } = await runQuery(sql, { tables: { data }, timeZone: data.timeZone });
          values.push((cellAt(batch.vectors[0], 0) as number | null) ?? 0);
        } catch (error) {
          return failed(`Exception: ${messageOf(error)}`);
        }
      }
      const [a, b] = values;
      const ratio = b === 0 ? (a === 0 ? 1 : 0) : a / b;
      return ratioEvaluation(`Column.${instance}.AggregateMatch`, ratio, assertion);
    },
  };
};

function aggregate(expression: string): Aggregate {
  const [, functionName, target] = /^(sum|avg)\((.*)\)$/i.exec(expression) ?? [];
  if (functionName === undefined) {
    throw unsupported(
      `AggregateMatch takes 'sum(column)' or 'avg(source.column)', not '${expression}'`,
    );
  }
  const dot = target.lastIndexOf('.');
  return {
    functionName,
    alias: dot < 0 ? 'primary' : target.slice(0, dot),
    column: target.slice(dot + 1),
  };
}

