import { identity } from '../../analyzers/scala-text.ts';
import type { Dataset } from '../../data/dataset.ts';
import { type Expression, VectorExpression } from '../../sql/expression.ts';
import { arrayOf, BINARY, STRING } from '../../types/data-type.ts';
import {
  type BooleanVector,
  ObjectVector,
  StringVector,
  type Vector,
} from '../../vector/vector.ts';

/**
 * The columns that tell for each row which rules it passes. They take the place of columns that
 * have the same names.
 */
export interface RowLevelColumns {
  readonly DataQualityRulesPass: string[];
  readonly DataQualityRulesFail: string[];
  /** The rules that say nothing about the row, or about single rows at all. */
  readonly DataQualityRulesSkip: string[];
  /** Whether the row fails no rule. */
  readonly DataQualityEvaluationResult: 'Passed' | 'Failed';
}

const FAIL = 0;
const PASS = 1;
const SKIP = 2;

/** The outcomes of a row, in the order of the rules. Rows with the same ones share an array. */
type Combination = Uint8Array;

/**
 * Adds the {@link RowLevelColumns} to the data.
 * @param rules the text of each rule with its outcome for every row, if it has one
 */
export function withRowOutcomes<Row extends object>(
  data: Dataset<Row>,
  rules: ReadonlyMap<string, Expression | undefined>,
): Dataset<Omit<Row, keyof RowLevelColumns> & RowLevelColumns> {
  const judged = [...rules].filter(([, outcome]) => outcome !== undefined);
  const places = new Map(judged.map(([rule], i) => [rule, i]));
  const combination = new VectorExpression(
    `outcomes ${identity(rules)}`,
    judged.map(([, outcome]) => outcome as Expression),
    BINARY,
    (outcomes, length, type) =>
      new ObjectVector(type, combinationsOf(outcomes as BooleanVector[], length)),
  );
  const listOf = (wanted: number): Expression =>
    new VectorExpression(`rules ${wanted}`, [combination], arrayOf(STRING), ([rows], _, type) => {
      const list = (outcomes: Combination): string[] =>
        [...rules.keys()].filter((rule) => {
          const place = places.get(rule);
          return (place === undefined ? SKIP : outcomes[place]) === wanted;
        });
      return new ObjectVector(type, forEach(rows, list));
    });
  const result = new VectorExpression('result', [combination], STRING, ([rows], _, type) => {
    const describe = (outcomes: Combination): string =>
      outcomes.includes(FAIL) ? 'Failed' : 'Passed';
    return new StringVector(type, forEach(rows, describe));
  });
  return data.withColumns([
    { name: 'DataQualityRulesPass', expression: listOf(PASS) },
    { name: 'DataQualityRulesFail', expression: listOf(FAIL) },
    { name: 'DataQualityRulesSkip', expression: listOf(SKIP) },
    { name: 'DataQualityEvaluationResult', expression: result },
  ]) as Dataset<any>;
}

/** Collects the outcomes of every row. */
function combinationsOf(outcomes: readonly BooleanVector[], length: number): Combination[] {
  // Rows have the same number if they had the same outcomes so far.
  const numbers = new Int32Array(length);
  let count = Math.min(length, 1);
  for (const vector of outcomes) {
    const next = new Int32Array(count * 3).fill(-1);
    count = 0;
    for (let row = 0; row < length; row++) {
      const key = numbers[row] * 3 + outcomeAt(vector, row);
      if (next[key] < 0) {
        next[key] = count++;
      }
      numbers[row] = next[key];
    }
  }
  const combinations: Combination[] = [];
  for (let row = 0; row < length; row++) {
    combinations[numbers[row]] ??= Uint8Array.from(outcomes, (vector) => outcomeAt(vector, row));
  }
  return Array.from(numbers, (number) => combinations[number]);
}

function outcomeAt({ values, nulls }: BooleanVector, row: number): number {
  return nulls !== null && nulls[row] === 1 ? SKIP : values[row];
}

/** Describes the combination of every row, each combination once. */
function forEach<Result>(rows: Vector, describe: (outcomes: Combination) => Result): Result[] {
  const results = new Map<Combination, Result>();
  return ((rows as ObjectVector).values as Combination[]).map((outcomes) => {
    let result = results.get(outcomes);
    if (result === undefined) {
      result = describe(outcomes);
      results.set(outcomes, result);
    }
    return result;
  });
}
