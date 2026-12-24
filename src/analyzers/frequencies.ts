import { Grouper } from '../data/grouping.ts';
import { DeequError } from '../errors.ts';
import { castVector } from '../sql/cast.ts';
import { widerTypeForTwo } from '../sql/coercion.ts';
import { UTC } from '../sql/datetime.ts';
import { type DataType, type Field, STRING } from '../types/data-type.ts';
import type { Vector } from '../vector/vector.ts';
import { quoted, unquoted } from './preconditions.ts';
import type { State } from './state.ts';

/** The name of the column with the counts where frequencies are stored as a table. */
export const COUNT_COLUMN = 'com_amazon_deequ_dq_metrics_count';

/** How often each combination of values occurs in some columns, and in how many rows in all. */
export class FrequenciesAndNumRows implements State<FrequenciesAndNumRows> {
  readonly columns: readonly Field[];
  /** The distinct combinations, as one vector per column. */
  readonly keys: readonly Vector[];
  readonly counts: Float64Array;
  readonly numRows: number;

  constructor(
    columns: readonly Field[],
    keys: readonly Vector[],
    counts: Float64Array,
    numRows: number,
  ) {
    this.columns = columns;
    this.keys = keys;
    this.counts = counts;
    this.numRows = numRows;
  }

  /** The number of distinct combinations. */
  get size(): number {
    return this.counts.length;
  }

  /** The values of one of the columns, one for each combination. */
  key(column: string): Vector {
    const name = unquoted(column);
    const vector = this.#keyNamed(name) ?? this.#keyNamed(name.toLowerCase(), true);
    if (vector === undefined) {
      throw new DeequError('INVALID_DATA', `The frequencies have no column ${column}`);
    }
    return vector;
  }

  #keyNamed(name: string, isLowerCase = false): Vector | undefined {
    const index = this.columns.findIndex(
      (field) => (isLowerCase ? field.name.toLowerCase() : field.name) === name,
    );
    return this.keys[index];
  }

  sum(other: FrequenciesAndNumRows): FrequenciesAndNumRows {
    const otherKeys = this.columns.map(({ name }) => other.key(quoted(name)));
    const columns = this.columns.map((column, i) => ({
      ...column,
      type: commonType(column.type, otherKeys[i].type),
    }));
    const grouper = new Grouper(columns.map((column) => column.type));
    const inCommonTypes = (keys: readonly Vector[]) =>
      keys.map((key, i) => castVector(key, columns[i].type, UTC));
    const ours = grouper.add(inCommonTypes(this.keys), this.size);
    const theirs = grouper.add(inCommonTypes(otherKeys), other.size);
    const counts = new Float64Array(grouper.size);
    ours.forEach((group, i) => {
      counts[group] += this.counts[i];
    });
    theirs.forEach((group, i) => {
      counts[group] += other.counts[i];
    });
    return new FrequenciesAndNumRows(
      columns,
      grouper.keys(),
      counts,
      this.numRows + other.numRows,
    );
  }
}

/** A type that keeps the values of both, for when a column changed its type between two states. */
function commonType(a: DataType, b: DataType): DataType {
  return widerTypeForTwo(a, b) ?? STRING;
}

/** Numbers per group that grow with the number of groups. */
export class GroupTotals {
  #values = new Float64Array(64);

  /** Adds an amount to the group of every row; rows of group -1 are left out. */
  add(groups: Int32Array, groupCount: number, amounts?: Float64Array): void {
    if (groupCount > this.#values.length) {
      const next = new Float64Array(Math.max(groupCount, this.#values.length * 2));
      next.set(this.#values);
      this.#values = next;
    }
    const values = this.#values;
    for (let i = 0; i < groups.length; i++) {
      if (groups[i] >= 0) {
        values[groups[i]] += amounts === undefined ? 1 : amounts[i];
      }
    }
  }

  /** The numbers of the first `groupCount` groups. */
  take(groupCount: number): Float64Array {
    return this.#values.length < groupCount
      ? new Float64Array(groupCount)
      : this.#values.subarray(0, groupCount);
  }
}
