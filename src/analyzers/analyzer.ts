import type { Dataset } from '../data/dataset.ts';
import { DeequError } from '../errors.ts';
import {
  type DoubleMetric,
  doubleMetric,
  type Entity,
  failed,
  type Metric,
  succeeded,
} from '../metrics/metric.ts';
import type { RowLevelColumn } from '../metrics/row-level.ts';
import { Scope } from '../sql/expression.ts';
import { hasColumn, isNumeric, type Precondition } from './preconditions.ts';
import { caseClass, option } from './scala-text.ts';
import type { DoubleValuedState, State, StateCodec } from './state.ts';

/** Where analyzers find the states of earlier data. */
export interface StateLoader {
  /** The state an analyzer had saved, or undefined. */
  load<S>(analyzer: Analyzer<S>): S | undefined | Promise<S | undefined>;
}

/** Where analyzers save their states. */
export interface StatePersister {
  persist<S>(analyzer: Analyzer<S>, state: S): void | Promise<void>;
}

export interface CalculateOptions {
  /** States of earlier data that the metric covers too. */
  readonly aggregateWith?: StateLoader;
  /** Receives the state from which the metric was computed. */
  readonly saveStatesWith?: StatePersister;
}

/** Options that most analyzers take. */
export interface WhereOptions {
  /** An SQL condition; the analyzer only looks at rows for which it is true. */
  readonly where?: string;
}

/**
 * Computes a metric in two steps: a state from the data, then the metric from the state. States of
 * several datasets can be merged between the two steps. `Column` is the names of the columns it
 * reads; an `Analyzer` without type arguments fits every dataset.
 */
export abstract class Analyzer<
  S = any,
  M extends Metric = Metric,
  Column extends string = any,
> {
  /** The columns the analyzer reads by name. */
  abstract readonly columns: readonly Column[];
  readonly where?: string;
  /** How states are written to files; analyzers without it keep their states in memory only. */
  readonly stateCodec?: StateCodec<S>;

  /** Reads the data; undefined when there is nothing to compute a metric from. */
  abstract computeStateFrom(data: Dataset<any>): Promise<S | undefined>;

  abstract computeMetricFrom(state: S | undefined): M;

  /** The metric that reports an error. */
  abstract toFailureMetric(error: unknown): M;

  /** Identifies the analyzer; two analyzers with the same text compute the same metric. */
  abstract toString(): string;

  /** Tells analyzers apart that print the same text but differ, for example in a function. */
  get key(): string {
    return this.toString();
  }

  preconditions(): readonly Precondition[] {
    return [];
  }

  /** Combines the states of two datasets. */
  mergeStates(a: S, b: S): S {
    return (a as State<S>).sum(b);
  }

  /** Computes the metric. Errors end up in the metric; this method does not throw. */
  async calculate(data: Dataset<any>, options: CalculateOptions = {}): Promise<M> {
    try {
      for (const check of this.preconditions()) {
        check(data.schema);
      }
      return await this.calculateMetric(await this.computeStateFrom(data), options);
    } catch (error) {
      return this.toFailureMetric(error);
    }
  }

  /** Merges a state with earlier ones, saves the result and computes the metric from it. */
  async calculateMetric(state: S | undefined, options: CalculateOptions = {}): Promise<M> {
    const loaded = await options.aggregateWith?.load<S>(this);
    const merged =
      state !== undefined && loaded !== undefined
        ? this.mergeStates(state, loaded)
        : (state ?? loaded);
    if (merged !== undefined) {
      await options.saveStatesWith?.persist<S>(this, merged);
    }
    return this.computeMetricFrom(merged);
  }

  /** Merges the states of two places into a third. */
  async aggregateStateTo(
    sourceA: StateLoader,
    sourceB: StateLoader,
    target: StatePersister,
  ): Promise<void> {
    const a = await sourceA.load<S>(this);
    const b = await sourceB.load<S>(this);
    const merged = a !== undefined && b !== undefined ? this.mergeStates(a, b) : (a ?? b);
    if (merged !== undefined) {
      await target.persist<S>(this, merged);
    }
  }
}

/** Collects a state during a pass over the data. */
export interface Scan<S> {
  /** Takes in one batch. */
  update(scope: Scope): void;
  /** The state after the last batch; undefined when there was nothing to compute. */
  result(): S | undefined;
}

/** Something that several analyzers collect alike, such as the numbers of a column. */
export abstract class SharedScan {
  #scope: Scope | undefined;
  #failure: { readonly error: unknown } | undefined;

  /** Takes in a batch, once however many analyzers ask for it. */
  update(scope: Scope): void {
    if (this.#failure === undefined && this.#scope !== scope) {
      this.#scope = scope;
      try {
        this.collect(scope);
      } catch (error) {
        this.#failure = { error };
      }
    }
    if (this.#failure !== undefined) {
      throw this.#failure.error;
    }
  }

  protected abstract collect(scope: Scope): void;
}

/** The shared parts of the analyzers that read the data in one pass. */
export class ScanPool {
  readonly #scans = new Map<string, SharedScan>();

  /** Returns what was created for the key before, or creates it. */
  share<T extends SharedScan>(key: string, create: () => T): T {
    let scan = this.#scans.get(key) as T | undefined;
    if (scan === undefined) {
      scan = create();
      this.#scans.set(key, scan);
    }
    return scan;
  }
}

/** An analyzer that can share its pass over the data with others. */
export abstract class ScanShareableAnalyzer<
  S = any,
  M extends Metric = Metric,
  Column extends string = string,
> extends Analyzer<S, M, Column> {
  /** Resolves the columns and starts collecting. */
  abstract scan(data: Dataset<any>, pool: ScanPool): Scan<S>;

  async computeStateFrom(data: Dataset<any>): Promise<S | undefined> {
    const source = data.readingUsedColumns();
    const scan = this.scan(source, new ScanPool());
    for await (const batch of source.batches()) {
      scan.update(new Scope(batch));
    }
    return scan.result();
  }
}

/** A scan-shareable analyzer whose metric is a single number computed by the state. */
export abstract class StandardScanShareableAnalyzer<
  S extends DoubleValuedState<S>,
  Column extends string = string,
> extends ScanShareableAnalyzer<S, DoubleMetric, Column> {
  /** The name of the metric. */
  readonly name: string;
  readonly instance: string;
  readonly entity: Entity;

  constructor(name: string, instance: string, entity: Entity = 'Column') {
    super();
    this.name = name;
    this.instance = instance;
    this.entity = entity;
  }

  /** What the metric says about single rows, if anything. */
  protected rowLevelColumn(): RowLevelColumn | undefined {
    return undefined;
  }

  computeMetricFrom(state: S | undefined): DoubleMetric {
    return state === undefined
      ? this.emptyMetric()
      : doubleMetric(
          this.entity,
          this.name,
          this.instance,
          succeeded(state.metricValue()),
          this.rowLevelColumn(),
        );
  }

  /** The metric for data without any value to look at. */
  protected emptyMetric(rowLevelColumn?: RowLevelColumn): DoubleMetric {
    const outcome = failed(emptyState(this));
    return doubleMetric(this.entity, this.name, this.instance, outcome, rowLevelColumn);
  }

  toFailureMetric(error: unknown): DoubleMetric {
    return doubleMetric(this.entity, this.name, this.instance, failed(error));
  }
}

export function emptyState(analyzer: Analyzer): DeequError {
  return new DeequError(
    'EMPTY_STATE',
    `Empty state for analyzer ${analyzer}, all input values were NULL.`,
  );
}

/** `Column` for one column and `Multicolumn` for several. */
export function entityFrom(columns: readonly string[]): Entity {
  return columns.length === 1 ? 'Column' : 'Multicolumn';
}

/** A standard analyzer of a single column of numbers. */
export abstract class NumericColumnAnalyzer<
  S extends DoubleValuedState<S>,
  Column extends string = string,
> extends StandardScanShareableAnalyzer<S, Column> {
  readonly column: Column;
  readonly columns: readonly Column[];
  override readonly where?: string;

  constructor(name: string, column: Column, options: WhereOptions = {}) {
    super(name, column);
    this.column = column;
    this.columns = [column];
    this.where = options.where;
  }

  override preconditions(): Precondition[] {
    return [hasColumn(this.column), isNumeric(this.column)];
  }

  toString(): string {
    return caseClass(this.name, this.column, option(this.where));
  }
}
