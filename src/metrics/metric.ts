import { DeequError, toError } from '../errors.ts';
import type { RowLevelColumn } from './row-level.ts';

/** What a metric describes: the whole dataset, one column or several columns. */
export type Entity = 'Dataset' | 'Column' | 'Multicolumn';

export interface MetricSuccess<T> {
  readonly success: true;
  readonly value: T;
  readonly error?: undefined;
}

export interface MetricFailure {
  readonly success: false;
  readonly value?: undefined;
  readonly error: DeequError;
}

/** The value of a computation, or the reason why there is none. */
export type Outcome<T> = MetricSuccess<T> | MetricFailure;

export interface MetricFields<Kind extends string, T> {
  /** Which kind of value the metric has. */
  readonly kind: Kind;
  readonly entity: Entity;
  /** What was measured, such as `Completeness`. */
  readonly name: string;
  /** Where it was measured: a column, several columns joined by commas, or `*`. */
  readonly instance: string;
  /** Returns the value, or throws the error of a failed metric. */
  get(): T;
  /** The metric as a list of single numbers. */
  flatten(): DoubleMetric[];
}

/** A named measurement. Check `success` before reading `value`. */
export type MetricOf<Kind extends string, T> = MetricFields<Kind, T> & Outcome<T>;

/** A single number. */
export type DoubleMetric = MetricOf<'double', number> & {
  /** What the metric says about single rows, for row-level results. */
  readonly rowLevelColumn?: RowLevelColumn;
};

/** Several numbers of one analyzer, each with a key. */
export type KeyedDoubleMetric = MetricOf<'keyed-double', ReadonlyMap<string, number>>;

/** Several numbers of a custom aggregation, each with a key. */
export type AttributeDoubleMetric = MetricOf<'attribute-double', ReadonlyMap<string, number>>;

/** Any metric, including those of analyzers from outside this package. */
export type Metric<T = unknown> = MetricOf<string, T>;

export function succeeded<T>(value: T): MetricSuccess<T> {
  return { success: true, value };
}

export function failed(error: unknown): MetricFailure {
  return { success: false, error: metricError(error) };
}

/** Runs a computation and keeps what it returns or throws. */
export function attempt<T>(compute: () => T): Outcome<T> {
  try {
    return succeeded(compute());
  } catch (error) {
    return failed(error);
  }
}

/** Wraps an error from outside this package. */
export function metricError(error: unknown): DeequError {
  if (error instanceof DeequError) {
    return error;
  }
  const cause = toError(error);
  return new DeequError('METRIC_CALCULATION', cause.message, { cause });
}

class MetricValue<Kind extends string, T> {
  readonly kind: Kind;
  readonly entity: Entity;
  readonly name: string;
  readonly instance: string;
  readonly success: boolean;
  readonly value?: T;
  readonly error?: DeequError;
  readonly #flatten: (value: T) => DoubleMetric[];
  readonly #failureName: string;

  constructor(
    kind: Kind,
    entity: Entity,
    name: string,
    instance: string,
    outcome: Outcome<T>,
    flatten: (value: T) => DoubleMetric[],
    failureName: string,
  ) {
    this.kind = kind;
    this.entity = entity;
    this.name = name;
    this.instance = instance;
    this.success = outcome.success;
    if (outcome.success) {
      this.value = outcome.value;
    } else {
      this.error = outcome.error;
    }
    this.#flatten = flatten;
    this.#failureName = failureName;
  }

  get(): T {
    if (!this.success) {
      throw this.error;
    }
    return this.value as T;
  }

  flatten(): DoubleMetric[] {
    return this.success
      ? this.#flatten(this.value as T)
      : [doubleMetric(this.entity, this.#failureName, this.instance, failed(this.error))];
  }
}

/**
 * Creates a metric of any kind.
 *
 * @param flatten turns the value into single numbers
 * @param failureName the name of the flattened metric when there is no value
 */
export function createMetric<Kind extends string, T>(
  kind: Kind,
  entity: Entity,
  name: string,
  instance: string,
  outcome: Outcome<T>,
  flatten: (value: T) => DoubleMetric[],
  failureName = name,
): MetricOf<Kind, T> {
  return new MetricValue(
    kind,
    entity,
    name,
    instance,
    outcome,
    flatten,
    failureName,
  ) as unknown as MetricOf<Kind, T>;
}

class DoubleMetricValue extends MetricValue<'double', number> {
  readonly rowLevelColumn?: RowLevelColumn;

  constructor(
    entity: Entity,
    name: string,
    instance: string,
    outcome: Outcome<number>,
    rowLevelColumn: RowLevelColumn | undefined,
  ) {
    super('double', entity, name, instance, outcome, () => [], name);
    if (rowLevelColumn !== undefined) {
      this.rowLevelColumn = rowLevelColumn;
    }
  }

  override flatten(): DoubleMetric[] {
    return [this as unknown as DoubleMetric];
  }
}

export function doubleMetric(
  entity: Entity,
  name: string,
  instance: string,
  outcome: Outcome<number>,
  rowLevelColumn?: RowLevelColumn,
): DoubleMetric {
  return new DoubleMetricValue(
    entity,
    name,
    instance,
    outcome,
    rowLevelColumn,
  ) as unknown as DoubleMetric;
}

export function keyedDoubleMetric(
  entity: Entity,
  name: string,
  instance: string,
  outcome: Outcome<ReadonlyMap<string, number>>,
): KeyedDoubleMetric {
  return createMetric('keyed-double', entity, name, instance, outcome, (values) =>
    [...values].map(([key, value]) =>
      doubleMetric(entity, `${name}-${key}`, instance, succeeded(value)),
    ),
  );
}

export function attributeDoubleMetric(
  entity: Entity,
  name: string,
  instance: string,
  outcome: Outcome<ReadonlyMap<string, number>>,
): AttributeDoubleMetric {
  return createMetric('attribute-double', entity, name, instance, outcome, (values) =>
    [...values].map(([key, value]) =>
      doubleMetric(entity, `${name}.${key}`, instance, succeeded(value)),
    ),
  );
}
