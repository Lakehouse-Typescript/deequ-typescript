import type { Dataset } from '../data/dataset.ts';
import { Grouper } from '../data/grouping.ts';
import {
  type DoubleMetric,
  doubleMetric,
  type Entity,
  failed,
  type Outcome,
  succeeded,
} from '../metrics/metric.ts';
import type { RowOutcome } from '../metrics/row-level.ts';
import { type Expression, Scope, VectorExpression } from '../sql/expression.ts';
import { BOOLEAN } from '../types/data-type.ts';
import { BooleanVector, cellAt, type Vector } from '../vector/vector.ts';
import {
  emptyState,
  entityFrom,
  type Scan,
  type ScanPool,
  ScanShareableAnalyzer,
  SharedScan,
  type WhereOptions,
} from './analyzer.ts';
import { FrequenciesAndNumRows, GroupTotals } from './frequencies.ts';
import { type FilteredRowOutcome, optionsText, type RowLevelOptions } from './options.ts';
import {
  atLeastOne,
  exactlyNColumns,
  hasColumn,
  isNotNested,
  type Precondition,
} from './preconditions.ts';
import { filteredOutcome } from './rows.ts';
import { caseClass, identity, list, option } from './scala-text.ts';
import { columnOf, nameOf, RowFilter } from './scan.ts';

/** Counts the combinations of values in some columns, without rows that only have NULLs. */
class FrequencyScan extends SharedScan implements Scan<FrequenciesAndNumRows> {
  readonly #names: readonly string[];
  readonly #columns: readonly Expression[];
  readonly #filter: RowFilter;
  readonly #grouper: Grouper;
  readonly #counts = new GroupTotals();
  #numRows = 0;
  #state: FrequenciesAndNumRows | undefined;

  constructor(names: readonly string[], columns: readonly Expression[], filter: RowFilter) {
    super();
    this.#names = names;
    this.#columns = columns;
    this.#filter = filter;
    this.#grouper = new Grouper(columns.map((column) => column.type));
  }

  protected collect(scope: Scope): void {
    const keys = this.#columns.map((column) => scope.evaluate(column));
    const selected = withoutEmptyRows(keys, this.#filter.selected(scope));
    const groups = this.#grouper.add(keys, scope.length, selected);
    this.#counts.add(groups, this.#grouper.size);
    this.#numRows += selected === undefined ? scope.length : selected.reduce((a, b) => a + b, 0);
  }

  result(): FrequenciesAndNumRows {
    this.#state ??= new FrequenciesAndNumRows(
      this.#columns.map(({ type }, i) => ({ name: this.#names[i], type, nullable: true })),
      this.#grouper.keys(),
      this.#counts.take(this.#grouper.size),
      this.#numRows,
    );
    return this.#state;
  }
}

/** Takes the rows out of a selection in which every key is NULL. */
function withoutEmptyRows(
  keys: readonly Vector[],
  selected: Uint8Array | undefined,
): Uint8Array | undefined {
  if (keys.some((key) => key.nulls === null)) {
    return selected;
  }
  const result = new Uint8Array(keys[0].length);
  for (const { nulls } of keys) {
    for (let i = 0; i < result.length; i++) {
      result[i] |= nulls![i] ^ 1;
    }
  }
  if (selected !== undefined) {
    for (let i = 0; i < result.length; i++) {
      result[i] &= selected[i];
    }
  }
  return result;
}

/** Base class of the analyzers that work on how often the values of some columns occur. */
export abstract class FrequencyBasedAnalyzer<
  Column extends string = string,
> extends ScanShareableAnalyzer<FrequenciesAndNumRows, DoubleMetric, Column> {
  /** The name of the metric. */
  readonly name: string;
  readonly columns: readonly Column[];
  override readonly where?: string;

  constructor(name: string, columns: Column | readonly Column[], options: WhereOptions = {}) {
    super();
    this.name = name;
    this.columns = typeof columns === 'string' ? [columns] : columns;
    this.where = options.where;
  }

  override get key(): string {
    // Scala prints both a header named "last, first" and two columns as List(last, first).
    // Keep ordinary Deequ keys while retaining the actual boundaries for ambiguous names.
    const text = this.toString();
    return this.columns.some((name) => name === '' || name.includes(','))
      ? JSON.stringify([text, this.columns, this.where])
      : text;
  }

  /** The analyzers with the same text here share their state. */
  get grouping(): string {
    return JSON.stringify([[...this.columns].sort(), this.where]);
  }

  protected get entity(): Entity {
    return entityFrom(this.columns);
  }

  protected get instance(): string {
    return this.columns.join(',');
  }

  override preconditions(): Precondition[] {
    return [
      atLeastOne(this.columns),
      ...this.columns.map(hasColumn),
      ...this.columns.map(isNotNested),
    ];
  }

  protected groupingColumns(_data: Dataset<any>): readonly string[] {
    return this.columns;
  }

  scan(data: Dataset<any>, pool: ScanPool): Scan<FrequenciesAndNumRows> {
    const grouping = this.groupingColumns(data);
    const columns = grouping.map((column) => columnOf(data, column));
    const filter = new RowFilter(data, this.where);
    const keys = columns.map((column) => column.key).sort();
    const key = `frequencies ${JSON.stringify([keys, filter.condition?.key])}`;
    const names = grouping.map((column) => nameOf(data, column));
    return pool.share(key, () => new FrequencyScan(names, columns, filter));
  }

  /** The metric for data with at least one row; undefined when it is not defined. */
  protected abstract compute(state: FrequenciesAndNumRows): number | undefined;

  computeMetricFrom(state: FrequenciesAndNumRows | undefined): DoubleMetric {
    const value = state === undefined ? undefined : this.compute(state);
    return value === undefined
      ? this.toFailureMetric(emptyState(this))
      : this.metric(succeeded(value));
  }

  toFailureMetric(error: unknown): DoubleMetric {
    return this.metric(failed(error));
  }

  protected metric(outcome: Outcome<number>): DoubleMetric {
    return doubleMetric(this.entity, this.name, this.instance, outcome);
  }

  toString(): string {
    return caseClass(this.name, list(this.columns), option(this.where));
  }
}

function countOnce(counts: Float64Array): number {
  let unique = 0;
  for (let i = 0; i < counts.length; i++) {
    unique += counts[i] === 1 ? 1 : 0;
  }
  return unique;
}

/**
 * Tests how often the values of a row occur among the selected rows. Counting them takes a pass
 * over the data of its own.
 */
async function testCounts(
  input: Dataset<any>,
  names: readonly string[],
  where: string | undefined,
  holds: (count: number) => boolean,
): Promise<Expression> {
  const data = input.readingUsedColumns();
  const columns = names.map((name) => columnOf(data, name));
  const filter = new RowFilter(data, where);
  const grouper = new Grouper(columns.map((column) => column.type));
  const totals = new GroupTotals();
  for await (const batch of data.batches()) {
    const scope = new Scope(batch);
    const keys = columns.map((column) => scope.evaluate(column));
    const groups = grouper.add(keys, scope.length, filter.selected(scope));
    totals.add(groups, grouper.size);
  }
  const counts = totals.take(grouper.size);
  return new VectorExpression(
    `count of equal rows ${identity(grouper)}`,
    columns,
    BOOLEAN,
    (keys, length) => {
      const groups = grouper.find(keys, length);
      const values = new Uint8Array(length);
      for (let i = 0; i < length; i++) {
        values[i] = holds(groups[i] < 0 ? 0 : counts[groups[i]]) ? 1 : 0;
      }
      return new BooleanVector(BOOLEAN, values);
    },
  );
}

/** Shared by the analyzers that also tell which rows are unique. */
abstract class RowLevelFrequencyAnalyzer<
  Column extends string,
> extends FrequencyBasedAnalyzer<Column> {
  readonly filteredRow?: FilteredRowOutcome;

  constructor(
    name: string,
    columns: Column | readonly Column[],
    options: WhereOptions & RowLevelOptions = {},
  ) {
    super(name, columns, options);
    this.filteredRow = options.filteredRow;
  }

  /** Whether a row is fine whose values occur the given number of times. */
  protected acceptsCount(count: number): boolean {
    return count === 1;
  }

  /** @internal */
  override rowLevelColumn(): RowOutcome {
    return {
      kind: 'outcome',
      resolve: async (data) => {
        const names = this.groupingColumns(data);
        const accepts = (count: number) => this.acceptsCount(count);
        const outcome = await testCounts(data, names, this.where, accepts);
        return filteredOutcome(data, outcome, this, 'keep');
      },
    };
  }

  override toString(): string {
    return caseClass(this.name, list(this.columns), option(this.where), optionsText(this));
  }
}

/**
 * The share of rows whose combination of values occurs only once, among the rows with a value in
 * at least one of the columns.
 */
export class Uniqueness<Column extends string = string> extends RowLevelFrequencyAnalyzer<Column> {
  constructor(columns: Column | readonly Column[], options?: WhereOptions & RowLevelOptions) {
    super('Uniqueness', columns, options);
  }

  protected compute({ counts, numRows }: FrequenciesAndNumRows): number | undefined {
    return counts.length === 0 ? undefined : countOnce(counts) / numRows;
  }
}

/** The share of distinct combinations of values that occur only once; NULLs alone are none. */
export class UniqueValueRatio<
  Column extends string = string,
> extends RowLevelFrequencyAnalyzer<Column> {
  constructor(columns: Column | readonly Column[], options?: WhereOptions & RowLevelOptions) {
    super('UniqueValueRatio', columns, options);
  }

  protected compute({ counts }: FrequenciesAndNumRows): number | undefined {
    return counts.length === 0 ? undefined : countOnce(counts) / counts.length;
  }
}

/**
 * Counts the rows whose combination of values occurs more than once. Without columns whole rows
 * are compared.
 */
export class DuplicateRowCount<
  Column extends string = string,
> extends RowLevelFrequencyAnalyzer<Column> {
  constructor(columns: Column | readonly Column[] = [], options?: WhereOptions & RowLevelOptions) {
    super('DuplicateRowCount', columns, options);
  }

  protected override get entity(): Entity {
    return this.columns.length === 0 ? 'Dataset' : super.entity;
  }

  protected override get instance(): string {
    return this.columns.length === 0 ? '*' : super.instance;
  }

  override preconditions(): Precondition[] {
    return this.columns.length === 0 ? [] : super.preconditions();
  }

  protected override groupingColumns(data: Dataset<any>): readonly string[] {
    return this.columns.length === 0 ? data.columns : this.columns;
  }

  protected override acceptsCount(count: number): boolean {
    return count <= 1;
  }

  protected compute({ counts }: FrequenciesAndNumRows): number {
    let rows = 0;
    for (let i = 0; i < counts.length; i++) {
      rows += counts[i] > 1 ? counts[i] : 0;
    }
    return rows;
  }
}

/**
 * The number of distinct combinations of values, divided by the number of rows with a value in at
 * least one of the columns.
 */
export class Distinctness<Column extends string = string> extends FrequencyBasedAnalyzer<Column> {
  constructor(columns: Column | readonly Column[], options?: WhereOptions) {
    super('Distinctness', columns, options);
  }

  protected compute({ counts, numRows }: FrequenciesAndNumRows): number | undefined {
    return counts.length === 0 ? undefined : counts.length / numRows;
  }
}

/** The number of distinct combinations of values; NULLs alone are none. */
export class CountDistinct<Column extends string = string> extends FrequencyBasedAnalyzer<Column> {
  constructor(columns: Column | readonly Column[]) {
    super('CountDistinct', columns);
  }

  protected compute({ counts }: FrequenciesAndNumRows): number {
    return counts.length;
  }

  override toString(): string {
    return caseClass('CountDistinct', list(this.columns));
  }
}

/** How evenly the values of a column are distributed, in nats: 0 when all are the same. */
export class Entropy<Column extends string = string> extends FrequencyBasedAnalyzer<Column> {
  readonly column: Column;

  constructor(column: Column, options?: WhereOptions) {
    super('Entropy', column, options);
    this.column = column;
  }

  protected compute({ counts, numRows }: FrequenciesAndNumRows): number | undefined {
    if (counts.length === 0) {
      return undefined;
    }
    let entropy = 0;
    for (let i = 0; i < counts.length; i++) {
      const share = counts[i] / numRows;
      entropy += share === 0 ? 0 : -share * Math.log(share);
    }
    return entropy;
  }

  override toString(): string {
    return caseClass('Entropy', this.column, option(this.where));
  }
}

/** How much the value of one column says about the value of another, in nats. */
export class MutualInformation<
  Column extends string = string,
> extends FrequencyBasedAnalyzer<Column> {
  constructor(columns: readonly Column[], options?: WhereOptions) {
    super('MutualInformation', columns, options);
  }

  protected override get entity(): Entity {
    return 'Multicolumn';
  }

  override preconditions(): Precondition[] {
    return [exactlyNColumns(this.columns, 2), ...super.preconditions()];
  }

  protected compute(state: FrequenciesAndNumRows): number | undefined {
    const { counts, numRows } = state;
    const [first, second] = this.columns.map((column) => marginal(state, column));
    let sum: number | undefined;
    for (let i = 0; i < counts.length; i++) {
      // Rows in which one of the two values is NULL only count towards the total.
      if (first.isNull(i) || second.isNull(i)) {
        continue;
      }
      const joint = counts[i] / numRows;
      const independent = (first.count(i) / numRows) * (second.count(i) / numRows);
      sum = (sum ?? 0) + joint * Math.log(joint / independent);
    }
    return sum;
  }
}

/** How often the value of one column occurs in all, for each combination of values. */
function marginal(state: FrequenciesAndNumRows, column: string) {
  const vector = state.key(column);
  const type = vector.type;
  const grouper = new Grouper([type]);
  const groups = grouper.add([vector], state.size);
  const totals = new GroupTotals();
  totals.add(groups, grouper.size, state.counts);
  const counts = totals.take(grouper.size);
  return {
    isNull: (i: number) => cellAt(vector, i) === null,
    count: (i: number) => counts[groups[i]],
  };
}
