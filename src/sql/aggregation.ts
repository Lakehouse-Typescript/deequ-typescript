import { DistinctFilter, Grouper } from '../data/grouping.ts';
import type { DataType } from '../types/data-type.ts';
import type { Needed } from '../vector/batch.ts';
import { type Batch, constantVector, type Vector } from '../vector/vector.ts';
import type { Accumulator } from './accumulators.ts';
import type { Aggregate } from './aggregates.ts';
import { columnsOf, type Expression, type Scope, selection } from './expression.ts';
import { Evaluation, Plan } from './plan.ts';

/** One aggregate of a query and the column its results go to. */
export interface AggregateColumn {
  readonly aggregate: Aggregate;
  readonly distinct: boolean;
  readonly filter?: Expression;
  readonly column: number;
}

export interface Grouping {
  readonly keys: readonly { readonly expression: Expression; readonly column: number }[];
  /** For ROLLUP, CUBE and GROUPING SETS: the positions in `keys` of each set. */
  readonly sets?: readonly (readonly number[])[];
  /** The column for the number that tells the grouping sets apart. */
  readonly idColumn?: number;
  readonly aggregates: readonly AggregateColumn[];
}

/** Groups the rows and computes the aggregates of every group. */
export class AggregatePlan extends Plan {
  readonly #grouping: Grouping;

  constructor(input: Plan, grouping: Grouping, types: readonly DataType[]) {
    super([input], expressionsOf(grouping, grouping.aggregates), types);
    this.#grouping = grouping;
  }

  needs(needed: Needed): readonly Needed[] {
    return [columnsOf(expressionsOf(this.#grouping, this.#aggregatesFor(needed)))];
  }

  #aggregatesFor(needed: Needed): AggregateColumn[] {
    return this.#grouping.aggregates.filter(({ column }) => needed.has(column));
  }

  async *run(needed: Needed): AsyncGenerator<Batch, void, undefined> {
    const { keys, sets, idColumn } = this.#grouping;
    const aggregates = this.#aggregatesFor(needed);
    const evaluation = new Evaluation(expressionsOf(this.#grouping, aggregates));
    const types = keys.map((key) => key.expression.type);
    const positions = sets ?? [[...keys.keys()]];
    // Without GROUP BY there is one group, even without rows.
    const isGrouped = keys.length > 0 || sets !== undefined;
    const groupings = positions.map((set) => new GroupedRows(types, set, aggregates, isGrouped));
    for await (const batch of this.inputs[0].run(evaluation.columns)) {
      const scope = await evaluation.open(batch);
      const vectors = keys.map((key) => scope.evaluate(key.expression));
      for (const grouping of groupings) {
        grouping.add(scope, vectors);
      }
    }
    for (const [i, set] of positions.entries()) {
      const result = groupings[i].results(keys.map((key) => key.column));
      if (idColumn !== undefined) {
        const id = groupingId(set, keys.length);
        result.vectors[idColumn] = constantVector(this.types[idColumn], id, result.length);
      }
      if (result.length > 0) {
        yield result;
      }
    }
  }
}

function expressionsOf(
  { keys }: Grouping,
  aggregates: readonly AggregateColumn[],
): readonly Expression[] {
  return [
    ...keys.map((key) => key.expression),
    ...aggregates.flatMap(({ aggregate, filter }) =>
      filter ? [...aggregate.args, filter] : aggregate.args,
    ),
  ];
}

/** One bit per key, the first key highest; 1 for keys that are not part of the set. */
function groupingId(set: readonly number[], count: number): number {
  let id = 0;
  for (let key = 0; key < count; key++) {
    id = id * 2 + (set.includes(key) ? 0 : 1);
  }
  return id;
}

/** The groups of one grouping set. */
class GroupedRows {
  readonly #types: readonly DataType[];
  readonly #set: readonly number[];
  readonly #grouper: Grouper | undefined;
  readonly #aggregates: readonly AggregateColumn[];
  readonly #accumulators: readonly Accumulator[];
  /** Aggregates over the same DISTINCT values share one filter. */
  readonly #distinct = new Map<string, DistinctFilter>();
  #zeros = new Int32Array(0);

  constructor(
    types: readonly DataType[],
    set: readonly number[],
    aggregates: readonly AggregateColumn[],
    isGrouped: boolean,
  ) {
    this.#types = types;
    this.#set = [...new Set(set)];
    this.#grouper = isGrouped ? new Grouper(this.#set.map((k) => types[k])) : undefined;
    this.#aggregates = aggregates;
    this.#accumulators = aggregates.map(({ aggregate }) => aggregate.create());
  }

  add(scope: Scope, keys: readonly Vector[]): void {
    const { length } = scope;
    const groups = this.#groupsOf(keys, length);
    const size = this.#grouper?.size ?? 1;
    const distinct = new Map<string, Int32Array>();
    for (const [i, { aggregate, filter, distinct: isDistinct }] of this.#aggregates.entries()) {
      let included = groups;
      if (filter) {
        included = maskGroups(groups, selection(scope.evaluate(filter)));
      }
      if (isDistinct) {
        const key = [filter, ...aggregate.args].map((part) => part?.key).join();
        const known = distinct.get(key);
        included = known ?? this.#firsts(key, aggregate, included, scope);
        distinct.set(key, included);
      }
      const accumulator = this.#accumulators[i];
      accumulator.reserve(size);
      const args = aggregate.args.map((arg) => scope.evaluate(arg));
      accumulator.add(args, included, 0, length);
    }
  }

  #groupsOf(keys: readonly Vector[], length: number): Int32Array {
    if (this.#grouper) {
      return this.#grouper.add(
        this.#set.map((k) => keys[k]),
        length,
      );
    }
    if (this.#zeros.length < length) {
      this.#zeros = new Int32Array(length);
    }
    return this.#zeros.subarray(0, length);
  }

  #firsts(key: string, { args }: Aggregate, groups: Int32Array, scope: Scope): Int32Array {
    let filter = this.#distinct.get(key);
    if (filter === undefined) {
      filter = new DistinctFilter(
        args.map((arg) => arg.type),
        this.#grouper !== undefined,
      );
      this.#distinct.set(key, filter);
    }
    return filter.firsts(
      groups,
      args.map((arg) => scope.evaluate(arg)),
    );
  }

  results(columns: readonly number[]): { length: number; vectors: Vector[] } {
    const length = this.#grouper?.size ?? 1;
    const vectors: Vector[] = [];
    for (const [k, column] of columns.entries()) {
      if (!this.#set.includes(k)) {
        vectors[column] = constantVector(this.#types[k], null, length);
      }
    }
    const keys = this.#grouper?.keys() ?? [];
    for (const [i, k] of this.#set.entries()) {
      vectors[columns[k]] = keys[i];
    }
    for (const [i, { column }] of this.#aggregates.entries()) {
      vectors[column] = this.#accumulators[i].results(length);
    }
    return { length, vectors };
  }
}

/** The groups with -1 for all rows that are not selected. */
export function maskGroups(groups: Int32Array, selected: Uint8Array): Int32Array {
  const masked = new Int32Array(groups.length);
  for (let i = 0; i < groups.length; i++) {
    masked[i] = selected[i] === 1 ? groups[i] : -1;
  }
  return masked;
}
