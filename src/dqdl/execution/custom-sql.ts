import { castPairs, findColumns } from '../../comparison/columns.ts';
import { RowMatcher } from '../../comparison/row-matcher.ts';
import { messageOf } from '../../errors.ts';
import { ColumnReference, type Expression, Literal, Scope } from '../../sql/expression.ts';
import { type QueryResult, runQuery } from '../../sql/query.ts';
import { quoted } from '../../sql/quote.ts';
import { BOOLEAN } from '../../types/data-type.ts';
import {
  type Evaluation,
  failed,
  type Planner,
  ratioEvaluation,
  type RuleContext,
} from './plan.ts';
import { parameter, thresholdAssertion } from './rule-parts.ts';

/** A `CustomSql` rule whose statement returns the rows that are fine. */
export const customSqlRowsPlan: Planner = (rule, context) => {
  const statement = parameter(rule, 'CustomSqlStatement');
  return {
    async evaluate() {
      const { data, sources } = context;
      const total = await data.count();
      if (total === 0) {
        return failed('Custom SQL rule could not be evaluated due to data frame being empty');
      }
      let result: QueryResult;
      try {
        result = await runQuery(statement, {
          tables: { ...sources, primary: data },
          timeZone: data.timeZone,
        });
      } catch (error) {
        return allRowsFailed(`Error executing SQL statement: ${messageOf(error)}`);
      }
      const known = new Set(data.columns);
      const unknown = result.schema.names.filter((name) => !known.has(name));
      if (unknown.length === result.schema.length) {
        return allRowsFailed(
          'The output from CustomSQL must contain at least one column that matches the ' +
            'input dataset. Ensure that matching columns are returned from the SQL.',
        );
      }
      if (unknown.length > 0) {
        return allRowsFailed(
          'The columns returned from the SQL statement should only belong to the primary ' +
            `table. Columns not found: ${unknown.join(', ')}`,
        );
      }
      try {
        const isReturned = matchRows(context, result);
        const count = await data.filter(isReturned).count();
        return {
          ...ratioEvaluation(
            'Dataset.*.CustomSQL.Compliance',
            count / total,
            thresholdAssertion(rule),
          ),
          rowOutcome: async () => isReturned,
        };
      } catch (error) {
        return allRowsFailed(
          `Error evaluating Custom SQL row-level rule: ${messageOf(error)}`,
        );
      }
    },
  };
};

/** Whether a row of the data is among those of a query, by the columns that the query has. */
function matchRows({ data }: RuleContext, { schema, batch }: QueryResult): Expression {
  const left = findColumns(data, schema.names.map(quoted)).found;
  const right = schema.fields.map(({ name, type }, i) => new ColumnReference(i, name, type));
  const pairs = castPairs(data, { left, right }, '<=>');
  return new RowMatcher(pairs, [], new Scope(batch)).hasPartner();
}

function allRowsFailed(reason: string): Evaluation {
  return { ...failed(reason), rowOutcome: async () => new Literal(BOOLEAN, false) };
}
