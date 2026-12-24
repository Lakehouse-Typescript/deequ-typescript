import { identity } from '../../analyzers/scala-text.ts';
import type { Dataset } from '../../data/dataset.ts';
import { type Expression, VectorExpression } from '../../sql/expression.ts';
import { arrayOf, INTEGER, STRING } from '../../types/data-type.ts';
import {
  type BooleanVector,
  type NumberVector,
  ObjectVector,
  StringVector,
  type Vector,
} from '../../vector/vector.ts';

/** The columns that tell for each row which rules it passes. */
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

/**
 * Adds the {@link RowLevelColumns} to the data.
 * @param rules the text of each rule with its outcome for every row, if it has one
 */
export function withRowOutcomes<Row extends object>(
  data: Dataset<Row>,
  rules: ReadonlyMap<string, Expression | undefined>,
): Dataset<Omit<Row, keyof RowLevelColumns> & RowLevelColumns> {
  const combinations = new Combinations();
  const judged = [...rules].filter(([, outcome]) => outcome !== undefined);
  const id = new VectorExpression(
    `outcomes ${identity(combinations)}`,
    judged.map(([, outcome]) => outcome as Expression),
    INTEGER,
    (outcomes, length) => combinations.idsOf(outcomes as BooleanVector[], length),
  );
  const position = new Map(judged.map(([rule], i) => [rule, i]));
  /** The rules that have an outcome in a combination. */
  const rulesWith = (combination: readonly number[], outcome: number): string[] =>
    [...rules.keys()].filter((rule) => {
      const i = position.get(rule);
      return (i === undefined ? SKIP : combination[i]) === outcome;
    });
  const listOf = (outcome: number): Expression =>
    new VectorExpression(`rules ${outcome}`, [id], arrayOf(STRING), ([ids], _, type) => {
      return new ObjectVector(
        type,
        combinations.lookUp(ids, (combination) => rulesWith(combination, outcome)),
      );
    });
  const result = new VectorExpression('result', [id], STRING, ([ids], _, type) => {
    return new StringVector(
      type,
      combinations.lookUp(ids, (combination) => (combination.includes(FAIL) ? 'Failed' : 'Passed')),
    );
  });
  return data.withColumns([
    { name: 'DataQualityRulesPass', expression: listOf(PASS) },
    { name: 'DataQualityRulesFail', expression: listOf(FAIL) },
    { name: 'DataQualityRulesSkip', expression: listOf(SKIP) },
    { name: 'DataQualityEvaluationResult', expression: result },
  ]) as Dataset<any>;
}

/** Numbers the combinations of outcomes that occur, of which there are few even in big data. */
class Combinations {
  /** The outcomes of each combination; those of the first rules only have a number too. */
  readonly #outcomes: (readonly number[])[] = [[]];
  /** At three times a combination plus an outcome, the combination with that outcome added. */
  readonly #longer: number[] = [];

  idsOf(outcomes: readonly BooleanVector[], length: number): Vector {
    const ids = new Float64Array(length);
    for (const { values, nulls } of outcomes) {
      for (let i = 0; i < length; i++) {
        const outcome = nulls !== null && nulls[i] === 1 ? SKIP : values[i];
        ids[i] = this.#longer[ids[i] * 3 + outcome] ?? this.#add(ids[i], outcome);
      }
    }
    return { kind: 'number', type: INTEGER, length, nulls: null, values: ids };
  }

  #add(id: number, outcome: number): number {
    const added = this.#outcomes.length;
    this.#outcomes.push([...this.#outcomes[id], outcome]);
    this.#longer[id * 3 + outcome] = added;
    return added;
  }

  /** Describes the combination of every row, each combination once. */
  lookUp<Result>(ids: Vector, describe: (combination: readonly number[]) => Result): Result[] {
    const results = new Map<number, Result>();
    return Array.from((ids as NumberVector).values, (id) => {
      let result = results.get(id);
      if (result === undefined) {
        result = describe(this.#outcomes[id]);
        results.set(id, result);
      }
      return result;
    });
  }
}
