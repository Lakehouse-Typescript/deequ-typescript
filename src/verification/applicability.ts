import type { Analyzer } from '../analyzers/analyzer.ts';
import type { Check } from '../checks/check.ts';
import { type Constraint, isEmptyByFilter } from '../constraints/constraint.ts';
import { Dataset } from '../data/dataset.ts';
import { XorShiftRandom } from '../data/random.ts';
import { DeequError } from '../errors.ts';
import type { Metric } from '../metrics/metric.ts';
import type { AnalyzerContext } from '../runners/analyzer-context.ts';
import { runAnalyzers } from '../runners/analysis-runner.ts';
import { type DataType, type Field, sqlTypeName } from '../types/data-type.ts';
import { Schema, type SchemaInput } from '../types/schema.ts';

/** Something that does not fit the columns. */
export interface ApplicabilityFailure {
  /** The name of the analyzer or constraint. */
  readonly name: string;
  readonly error: DeequError;
}

/** Whether analyzers can work with data of some schema. */
export interface AnalyzersApplicability {
  readonly isApplicable: boolean;
  readonly failures: readonly ApplicabilityFailure[];
}

/** Whether a check can work with data of some schema. */
export interface CheckApplicability extends AnalyzersApplicability {
  readonly constraintApplicabilities: ReadonlyMap<Constraint, boolean>;
}

const NUM_ROWS = 1000;

/** Tries a check on made-up data of the schema. */
export async function checkApplicability(
  check: Check<any, any>,
  schema: SchemaInput,
): Promise<CheckApplicability> {
  const metrics = await runAnalyzers(randomData(schema, NUM_ROWS), check.requiredAnalyzers());
  const constraints: readonly Constraint[] = check.constraints;
  return {
    ...summary(constraints.map((constraint) => [constraint, constraint.analyzer]), metrics),
    constraintApplicabilities: new Map(
      constraints.map((constraint) => {
        const metric = constraint.analyzer && metrics.metric<Metric>(constraint.analyzer);
        return [constraint, isApplicable(constraint.analyzer, metric)];
      }),
    ),
  };
}

/** Tries analyzers on made-up data of the schema. */
export async function analyzersApplicability(
  analyzers: readonly Analyzer[],
  schema: SchemaInput,
): Promise<AnalyzersApplicability> {
  const distinct = [...new Map(analyzers.map((analyzer) => [analyzer.key, analyzer])).values()];
  const metrics = await runAnalyzers(randomData(schema, NUM_ROWS), distinct);
  return summary(analyzers.map((analyzer) => [analyzer, analyzer]), metrics);
}

function summary(
  items: readonly (readonly [named: object, analyzer: Analyzer | undefined])[],
  metrics: AnalyzerContext,
): AnalyzersApplicability {
  const failures = items.flatMap(([named, analyzer]) => {
    const metric = analyzer && metrics.metric<Metric>(analyzer);
    return metric?.error === undefined || isApplicable(analyzer, metric)
      ? []
      : [{ name: String(named), error: metric.error }];
  });
  return { isApplicable: failures.length === 0, failures };
}

/** A `where` condition that selects none of the made-up rows says nothing about the columns. */
function isApplicable(analyzer: Analyzer | undefined, metric: Metric | undefined): boolean {
  return (metric?.success ?? true) || isEmptyByFilter(analyzer, metric);
}

/** Rows of random values; the same schema always gives the same rows. */
export function randomData(schema: SchemaInput, numRows: number): Dataset {
  const { fields } = Schema.from(schema);
  const random = new RandomValues();
  const columns = fields.map((field) => ({
    name: field.name,
    values: Array.from({ length: numRows }, () => random.field(field)),
  }));
  const rows = Array.from({ length: numRows }, (_, row) =>
    Object.fromEntries(columns.map(({ name, values }) => [name, values[row]])),
  );
  return Dataset.fromRows(rows, { schema: fields });
}

const ALPHANUMERIC = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const DAY = 86_400_000;

class RandomValues {
  readonly #random = new XorShiftRandom(1);

  /** One value in a hundred of a nullable column is missing. */
  field({ type, nullable }: Field): unknown {
    return nullable && this.#random.nextDouble() < 0.01 ? null : this.#value(type);
  }

  #integer(bits: number): number {
    return Math.floor((this.#random.nextDouble() - 0.5) * 2 ** bits);
  }

  #below(bound: number): number {
    return Math.floor(this.#random.nextDouble() * bound);
  }

  #digits(count: number): string {
    return Array.from({ length: count }, () => this.#below(10)).join('');
  }

  #value(type: DataType): unknown {
    switch (type.name) {
      case 'null':
        return null;
      case 'boolean':
        return this.#random.nextDouble() > 0.5;
      case 'byte':
        return this.#integer(8);
      case 'short':
        return this.#integer(16);
      case 'integer':
        return this.#integer(32);
      case 'long':
        return BigInt(this.#integer(32)) * 2n ** 32n + BigInt(this.#below(2 ** 32));
      case 'float':
        return Math.fround(this.#random.nextDouble());
      case 'double':
        return this.#random.nextDouble();
      case 'decimal': {
        const whole = this.#digits(type.precision - type.scale) || '0';
        return type.scale === 0 ? whole : `${whole}.${this.#digits(type.scale)}`;
      }
      case 'string':
        return this.#text(1 + this.#below(20));
      case 'binary':
        return Uint8Array.from({ length: 1 + this.#below(20) }, () => this.#below(256));
      case 'date':
        return this.#moment().toISOString().slice(0, 10);
      case 'timestamp':
        return this.#moment();
      case 'timestamp_ntz':
        return this.#moment().toISOString().slice(0, 19);
      case 'array':
        return Array.from({ length: this.#below(5) }, () => this.#value(type.element));
      case 'map':
        return new Map(
          Array.from({ length: this.#below(5) }, () => [
            this.#value(type.key),
            this.#value(type.value),
          ]),
        );
      case 'struct':
        return Object.fromEntries(type.fields.map((field) => [field.name, this.field(field)]));
      default:
        throw new DeequError(
          'UNSUPPORTED',
          `Applicability cannot be tested with columns of type ${sqlTypeName(type)}`,
        );
    }
  }

  #text(length: number): string {
    return Array.from({ length }, () => ALPHANUMERIC[this.#below(ALPHANUMERIC.length)]).join('');
  }

  /** A time in 2024. */
  #moment(): Date {
    return new Date(Date.UTC(2024, 0, 1) + this.#below(366 * DAY));
  }
}
