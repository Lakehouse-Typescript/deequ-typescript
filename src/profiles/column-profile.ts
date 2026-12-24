import type { DataTypeInstance } from '../analyzers/data-type.ts';
import type { Distribution } from '../metrics/distribution.ts';
import type { BucketDistribution } from '../metrics/kll.ts';
import { JsonDouble, type JsonValue, writeJson } from '../repository/json.ts';

/** What the values of a column are, going by its type or, for texts, by what they look like. */
export type ProfiledDataType = Lowercase<DataTypeInstance>;

/** What is known about every column. */
export interface ColumnProfileFields {
  /** The name of the column, in backticks if SQL needs them. */
  readonly column: string;
  /** The share of rows with a value. */
  readonly completeness: number;
  readonly approximateNumDistinctValues: number;
  readonly dataType: ProfiledDataType;
  /** Whether the type was read off the values of a text column. */
  readonly isDataTypeInferred: boolean;
  /** How many values look like each type, for columns whose type was inferred. */
  readonly typeCounts?: Readonly<Record<ProfiledDataType, number>>;
  /** How often each value occurs, for columns with few distinct values. */
  readonly histogram?: Distribution;
}

export interface StandardColumnProfile extends ColumnProfileFields {
  readonly kind: 'standard';
}

/** The profile of a text column. The lengths count a NULL as an empty text. */
export interface StringColumnProfile extends ColumnProfileFields {
  readonly kind: 'string';
  readonly minLength?: number;
  readonly maxLength?: number;
}

/** The profile of a column of numbers. Statistics are missing when there are no numbers. */
export interface NumericColumnProfile extends ColumnProfileFields {
  readonly kind: 'numeric';
  readonly kll?: BucketDistribution;
  readonly zerosCount?: number;
  readonly mean?: number;
  readonly maximum?: number;
  readonly minimum?: number;
  readonly range?: number;
  readonly interquartileRange?: number;
  readonly sum?: number;
  readonly stdDev?: number;
  readonly variance?: number;
  readonly skewness?: number;
  readonly kurtosis?: number;
  /** The values that cut the numbers into a hundred parts of equal size, with KLL profiling. */
  readonly approxPercentiles?: readonly number[];
}

/** What a profiler found out about a column. Check `kind` to get to the statistics. */
export type ColumnProfile = StandardColumnProfile | StringColumnProfile | NumericColumnProfile;

/** The statistics of a numeric profile in the order of the JSON. */
const STATISTICS = [
  'mean',
  'maximum',
  'minimum',
  'range',
  'interquartileRange',
  'sum',
  'stdDev',
  'variance',
  'skewness',
  'kurtosis',
] as const;

/** The profiles of the columns of a dataset. */
export class ColumnProfiles<Column extends string = string> {
  /** The profiles by the names of the columns, in the order of the dataset. */
  readonly profiles: ReadonlyMap<Column, ColumnProfile>;
  readonly numRecords: number;

  constructor(profiles: ReadonlyMap<Column, ColumnProfile>, numRecords: number) {
    this.profiles = profiles;
    this.numRecords = numRecords;
  }

  get(column: Column): ColumnProfile | undefined {
    return this.profiles.get(column);
  }

  /** The profiles as JSON in the format of Deequ. */
  profilesAsJson(): string {
    return profilesToJson(this.profiles.values());
  }
}

export function profilesToJson(profiles: Iterable<ColumnProfile>): string {
  return writeJson({ columns: Array.from(profiles, profileToJson) }, true);
}

function profileToJson(profile: ColumnProfile): JsonValue {
  const { histogram } = profile;
  return {
    column: profile.column,
    dataType: profile.dataType[0].toUpperCase() + profile.dataType.slice(1),
    isDataTypeInferred: String(profile.isDataTypeInferred),
    completeness: new JsonDouble(profile.completeness),
    approximateNumDistinctValues: profile.approximateNumDistinctValues,
    histogram:
      histogram &&
      Array.from(histogram.values, ([value, { absolute, ratio }]) => ({
        value,
        count: absolute,
        ratio: new JsonDouble(ratio),
      })),
    ...(profile.kind === 'numeric' && numericToJson(profile)),
  };
}

function numericToJson(profile: NumericColumnProfile): Readonly<Record<string, JsonValue>> {
  const doubles = (values: readonly number[]) => values.map((value) => new JsonDouble(value));
  const statistics = STATISTICS.map((name) => [name, profile[name]] as const).filter(
    ([, value]) => value !== undefined,
  );
  const { kll } = profile;
  return {
    zerosCount: profile.zerosCount,
    ...Object.fromEntries(statistics.map(([name, value]) => [name, new JsonDouble(value!)])),
    kll: kll && {
      buckets: kll.buckets.map(({ lowValue, highValue, count }) => ({
        low_value: new JsonDouble(lowValue),
        high_value: new JsonDouble(highValue),
        count,
      })),
      sketch: {
        parameters: {
          c: new JsonDouble(kll.parameters[0]),
          k: new JsonDouble(kll.parameters[1]),
        },
        data: writeJson(kll.data.map(doubles)),
      },
    },
    approxPercentiles: doubles(profile.approxPercentiles ?? []),
  };
}
