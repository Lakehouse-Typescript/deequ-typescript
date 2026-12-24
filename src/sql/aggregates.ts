import { SqlError } from '../errors.ts';
import { TABLE_9 } from '../stats/hll-table-9.ts';
import { type BiasTable, DEFAULT_PRECISION, HyperLogLog } from '../stats/hyperloglog.ts';
import type { CoMoments, Moments } from '../stats/moments.ts';
import {
  arrayOf,
  BOOLEAN,
  type DataType,
  DATE,
  DOUBLE,
  intervalOf,
  type IntervalType,
  LONG,
  sqlTypeName,
  TIMESTAMP,
  TIMESTAMP_NTZ,
} from '../types/data-type.ts';
import { type Cell, IntervalCell, mergeNulls, withNulls } from '../vector/vector.ts';
import {
  type Accumulator,
  BitAccumulator,
  CoMomentsStatistic,
  CountAccumulator,
  CountIfAccumulator,
  DecimalAverageAccumulator,
  DigestAccumulator,
  DistinctEstimateAccumulator,
  DoubleAverageAccumulator,
  DoubleSumAccumulator,
  ExactSumAccumulator,
  ExtremeAccumulator,
  ExtremeByAccumulator,
  IntervalAccumulator,
  ListAccumulator,
  ModeAccumulator,
  MomentsStatistic,
  PositionAccumulator,
  SetAccumulator,
  SortedAccumulator,
  TrySumAccumulator,
  WeightedAccumulator,
} from './accumulators.ts';
import { sumType } from './arithmetic.ts';
import type { CallExpr } from './ast.ts';
import type { Binder } from './bind.ts';
import { castCell } from './cast.ts';
import type { Expected } from './coercion.ts';
import { type TimeZone, UTC } from './datetime.ts';
import { boundedDecimal } from './decimal.ts';
import {
  castTo,
  constantValue,
  type Expression,
  Literal,
  VectorExpression,
} from './expression.ts';
import { implicitCast } from './functions/library.ts';
import { dayTime } from './temporal.ts';

/** An aggregate function with resolved arguments. */
export interface Aggregate {
  /** What the accumulators read, in this order. */
  readonly args: readonly Expression[];
  readonly type: DataType;
  readonly create: () => Accumulator;
}

/** The call of an aggregate function as written, with its arguments resolved. */
export interface AggregateCall {
  readonly name: string;
  readonly args: readonly Expression[];
  readonly distinct: boolean;
  readonly ignoreNulls: boolean;
  /** The ORDER BY of `WITHIN GROUP`. */
  readonly order?: { readonly value: Expression; readonly descending: boolean };
  readonly zone: TimeZone;
}

interface Definition {
  readonly arity: readonly [number, number];
  readonly build: (call: AggregateCall) => Aggregate;
  readonly canIgnoreNulls?: boolean;
  readonly isOrdered?: boolean;
}

const INTERVALS = [intervalOf('year-month'), intervalOf('day'), intervalOf('day-time')];
const SUMMABLE: Expected = ['numeric', ...INTERVALS];

const DEFINITIONS = new Map<string, Definition>();

function define(names: readonly string[], definition: Definition): void {
  for (const name of names) {
    DEFINITIONS.set(name, definition);
  }
}

/** Whether a function is an aggregate; the name is in lower case. */
export function isAggregate(name: string): boolean {
  return DEFINITIONS.has(name);
}

export function aggregateNames(): string[] {
  return [...DEFINITIONS.keys()];
}

/** Finds the types of an aggregate call and prepares it to run. */
export function bindAggregate(call: AggregateCall): Aggregate {
  const { name, args } = call;
  const { arity, build, canIgnoreNulls, isOrdered } = DEFINITIONS.get(name)!;
  if (args.length < arity[0] || args.length > arity[1]) {
    throw new SqlError(`${name} does not take ${args.length} arguments`);
  }
  if (call.ignoreNulls && !canIgnoreNulls) {
    throw new SqlError(`${name} does not support IGNORE NULLS`);
  }
  if ((call.order !== undefined) !== (isOrdered === true)) {
    throw new SqlError(
      isOrdered ? `${name} needs WITHIN GROUP (ORDER BY ...)` : `${name} has no WITHIN GROUP`,
    );
  }
  return build(call);
}

/** Resolves the arguments of a call; the `*` of `count(*)` stands for a constant. */
export function bindArguments({ name, args }: CallExpr, binder: Binder): Expression[] {
  return args.map((arg) => {
    if (arg.kind !== 'star') {
      return binder.bind(arg);
    }
    if (name !== 'count' || arg.qualifier.length > 0) {
      throw new SqlError(`${name}(${[...arg.qualifier, '*'].join('.')}) is not possible`);
    }
    return new Literal(LONG, 1);
  });
}

function cast({ name, args, zone }: AggregateCall, position: number, to: Expected): Expression {
  return implicitCast(name, args[position], to, position, zone);
}

function checkOrdered(name: string, type: DataType): void {
  if (!isOrderable(type)) {
    throw new SqlError(`${name} cannot compare values of type ${sqlTypeName(type)}`);
  }
}

/** Whether values of a type have an order. */
export function isOrderable(type: DataType): boolean {
  switch (type.name) {
    case 'map':
      return false;
    case 'interval':
      return type.unit !== 'calendar';
    case 'array':
      return isOrderable(type.element);
    case 'struct':
      return type.fields.every((field) => isOrderable(field.type));
    default:
      return true;
  }
}

/** Refuses values with maps, which Spark cannot compare. */
export function checkComparable(clause: string, types: readonly DataType[]): void {
  const type = types.find(containsMap);
  if (type) {
    throw new SqlError(`${clause} cannot compare values of type ${sqlTypeName(type)}`);
  }
}

/** Whether a type is a map or has one inside. */
export function containsMap(type: DataType): boolean {
  switch (type.name) {
    case 'map':
      return true;
    case 'array':
      return containsMap(type.element);
    case 'struct':
      return type.fields.some((field) => containsMap(field.type));
    default:
      return false;
  }
}

define(['count'], {
  arity: [1, Number.POSITIVE_INFINITY],
  build: ({ args, distinct }) => ({
    args: distinct
      ? args
      : args.filter((arg) => !(arg instanceof Literal && arg.value !== null)),
    type: LONG,
    create: () => new CountAccumulator(),
  }),
});

define(['regr_count'], {
  arity: [2, 2],
  build: (call) => ({
    args: [cast(call, 0, DOUBLE), cast(call, 1, DOUBLE)],
    type: LONG,
    create: () => new CountAccumulator(),
  }),
});

define(['count_if'], {
  arity: [1, 1],
  build: (call) => ({
    args: [cast(call, 0, BOOLEAN)],
    type: LONG,
    create: () => new CountIfAccumulator(),
  }),
});

/** The argument of a sum or average, for which Spark also takes timestamps, as seconds. */
function summable(call: AggregateCall): Expression {
  const [arg] = call.args;
  return arg.type.name === 'timestamp'
    ? castTo(arg, DOUBLE, call.zone)
    : cast(call, 0, SUMMABLE);
}

define(['sum', 'try_sum'], {
  arity: [1, 1],
  build: (call) => {
    const arg = summable(call);
    const { type } = arg;
    if (type.name === 'interval') {
      return { args: [arg], type, create: () => new IntervalAccumulator(type, false) };
    }
    const result = sumType(type);
    if (result.name === 'double') {
      const values = castTo(arg, DOUBLE, call.zone);
      return { args: [values], type: result, create: () => new DoubleSumAccumulator() };
    }
    const isTry = call.name === 'try_sum' && result.name === 'long';
    return {
      args: [arg],
      type: result,
      create: () => (isTry ? new TrySumAccumulator() : new ExactSumAccumulator(result)),
    };
  },
});

define(['avg', 'mean', 'try_avg'], {
  arity: [1, 1],
  build: (call) => average(summable(call), call.zone),
});

function average(arg: Expression, zone: TimeZone): Aggregate {
  const { type } = arg;
  if (type.name === 'interval') {
    const result = intervalOf(type.unit === 'year-month' ? 'year-month' : 'day-time');
    return { args: [arg], type: result, create: () => new IntervalAccumulator(result, true) };
  }
  if (type.name === 'decimal') {
    const result = boundedDecimal(type.precision + 4, type.scale + 4);
    const { precision } = boundedDecimal(type.precision + 10, type.scale);
    return {
      args: [arg],
      type: result,
      create: () => new DecimalAverageAccumulator(type, result, precision),
    };
  }
  const values = castTo(arg, DOUBLE, zone);
  return { args: [values], type: DOUBLE, create: () => new DoubleAverageAccumulator() };
}

/** The averages of either column over the rows that have a value in both. */
for (const [name, position] of [
  ['regr_avgy', 0],
  ['regr_avgx', 1],
] as const) {
  define([name], {
    arity: [2, 2],
    build: (call) => {
      const [value, other] = [cast(call, position, 'numeric'), cast(call, 1 - position, 'numeric')];
      const paired = new VectorExpression('paired', [value, other], value.type, ([v, o]) =>
        withNulls(v, mergeNulls(v.nulls, o.nulls, v.length)),
      );
      return average(paired, call.zone);
    },
  });
}

for (const [name, isMax] of [
  ['min', false],
  ['max', true],
] as const) {
  define([name], {
    arity: [1, 1],
    build: ({ args: [arg] }) => {
      checkOrdered(name, arg.type);
      return { args: [arg], type: arg.type, create: () => new ExtremeAccumulator(arg.type, isMax) };
    },
  });
  define([`${name}_by`], {
    arity: [2, 2],
    build: ({ args: [value, order] }) => {
      checkOrdered(`${name}_by`, order.type);
      return {
        args: [value, order],
        type: value.type,
        create: () => new ExtremeByAccumulator(value.type, order.type, isMax),
      };
    },
  });
}

for (const [names, isMax] of [
  [['bool_and', 'every'], false],
  [['bool_or', 'any', 'some'], true],
] as const) {
  define(names, {
    arity: [1, 1],
    build: (call) => ({
      args: [cast(call, 0, BOOLEAN)],
      type: BOOLEAN,
      create: () => new ExtremeAccumulator(BOOLEAN, isMax),
    }),
  });
}

for (const [names, isLast] of [
  [['first', 'first_value', 'any_value'], false],
  [['last', 'last_value'], true],
] as const) {
  define(names, {
    arity: [1, 2],
    canIgnoreNulls: true,
    build: ({ name, args: [value, option], ignoreNulls }) => {
      if (option && !(option instanceof Literal && typeof option.value === 'boolean')) {
        throw new SqlError(`The second argument of ${name} must be true or false`);
      }
      const skipsNulls = ignoreNulls || (option as Literal | undefined)?.value === true;
      return {
        args: [value],
        type: value.type,
        create: () => new PositionAccumulator(value.type, isLast, skipsNulls),
      };
    },
  });
}

for (const op of ['and', 'or', 'xor'] as const) {
  define([`bit_${op}`], {
    arity: [1, 1],
    build: (call) => {
      const arg = cast(call, 0, { exactly: 'integral' });
      return { args: [arg], type: arg.type, create: () => new BitAccumulator(arg.type, op) };
    },
  });
}

/** Division as Spark does it: NULL instead of infinity or NaN when the divisor is 0. */
function ratio(dividend: number, divisor: number): number | null {
  return divisor === 0 ? null : dividend / divisor;
}

const MOMENTS: readonly [readonly string[], (moments: Moments) => number | null][] = [
  [['stddev', 'std', 'stddev_samp'], ({ n, m2 }) => (n === 1 ? null : Math.sqrt(m2 / (n - 1)))],
  [['variance', 'var_samp'], ({ n, m2 }) => (n === 1 ? null : m2 / (n - 1))],
  [['stddev_pop'], ({ n, m2 }) => Math.sqrt(m2 / n)],
  [['var_pop'], ({ n, m2 }) => m2 / n],
  [
    ['skewness'],
    ({ n, m2, m3 }) => ratio(Math.sqrt(n) * m3, Math.sqrt(m2 * m2 * m2)),
  ],
  [
    ['kurtosis'],
    ({ n, m2, m4 }) => {
      const share = ratio(n * m4, m2 * m2);
      return share === null ? null : share - 3;
    },
  ],
];

for (const [names, evaluate] of MOMENTS) {
  define(names, {
    arity: [1, 1],
    build: (call) => ({
      args: [cast(call, 0, DOUBLE)],
      type: DOUBLE,
      create: () => new MomentsStatistic(evaluate),
    }),
  });
}

const CO_MOMENTS: readonly [string, (moments: CoMoments) => number | null][] = [
  ['covar_pop', ({ n, ck }) => ck / n],
  ['covar_samp', ({ n, ck }) => (n === 1 ? null : ck / (n - 1))],
  ['corr', ({ n, ck, xMk, yMk }) => (n === 1 ? null : ratio(ck, Math.sqrt(xMk * yMk)))],
];

for (const [name, evaluate] of CO_MOMENTS) {
  define([name], {
    arity: [2, 2],
    build: (call) => ({
      args: [cast(call, 0, DOUBLE), cast(call, 1, DOUBLE)],
      type: DOUBLE,
      create: () => new CoMomentsStatistic(evaluate),
    }),
  });
}

/** The regression functions take the dependent column first; x is the second argument. */
const REGRESSION: readonly [string, (moments: CoMoments) => number | null][] = [
  ['regr_slope', ({ ck, xMk }) => ratio(ck, xMk)],
  ['regr_intercept', ({ ck, xMk, xAvg, yAvg }) => (xMk === 0 ? null : yAvg - (ck / xMk) * xAvg)],
  ['regr_sxx', ({ xMk }) => xMk],
  ['regr_syy', ({ yMk }) => yMk],
];

for (const [name, evaluate] of REGRESSION) {
  define([name], {
    arity: [2, 2],
    build: (call) => ({
      args: [cast(call, 1, DOUBLE), cast(call, 0, DOUBLE)],
      type: DOUBLE,
      create: () => new CoMomentsStatistic(evaluate),
    }),
  });
}

for (const [name, evaluate] of [
  ['regr_sxy', ({ ck }: CoMoments) => ck],
  [
    'regr_r2',
    ({ ck, xMk, yMk }: CoMoments) => {
      if (xMk === 0 || yMk === 0) {
        return xMk === 0 ? null : 1;
      }
      const correlation = ratio(ck, Math.sqrt(xMk * yMk));
      return correlation === null ? null : correlation * correlation;
    },
  ],
] as const) {
  define([name], {
    arity: [2, 2],
    build: (call) => ({
      args: [cast(call, 0, DOUBLE), cast(call, 1, DOUBLE)],
      type: DOUBLE,
      create: () => new CoMomentsStatistic(evaluate),
    }),
  });
}

define(['collect_list', 'array_agg'], {
  arity: [1, 1],
  build: ({ args: [arg] }) => ({
    args: [arg],
    type: arrayOf(arg.type),
    create: () => new ListAccumulator(arg.type),
  }),
});

define(['collect_set'], {
  arity: [1, 1],
  build: ({ args: [arg] }) => {
    checkComparable('collect_set', [arg.type]);
    return {
      args: [arg],
      type: arrayOf(arg.type),
      create: () => new SetAccumulator(arg.type),
    };
  },
});

define(['mode'], {
  arity: [1, 1],
  build: ({ args: [arg] }) => ({
    args: [arg],
    type: arg.type,
    create: () => new ModeAccumulator(arg.type),
  }),
});

/** Reads the value with a rank from 0 among sorted values. */
type RankReader = (rank: number) => number;

function continuousPercentile(at: RankReader, count: number, fraction: number): number {
  const position = (count - 1) * fraction;
  const lower = Math.floor(position);
  const higher = Math.ceil(position);
  const [low, high] = [at(lower), at(higher)];
  return low === high ? low : (higher - position) * low + (position - lower) * high;
}

function discretePercentile(at: RankReader, count: number, fraction: number): number {
  return at(Math.max(Math.ceil(count * fraction), 1) - 1);
}

/** The constant fractions of a percentile call, and whether they were given as an array. */
export function fractionsOf(
  name: string,
  given: Expression,
  zone: TimeZone,
): { readonly fractions: readonly number[]; readonly isArray: boolean } {
  const isArray = given.type.name === 'array';
  const arg = implicitCast(name, given, isArray ? arrayOf(DOUBLE) : DOUBLE, 1, zone);
  const value = arg.foldable ? constantValue(arg) : undefined;
  if (value === undefined) {
    throw new SqlError(`The percentage of ${name} must be a constant`);
  }
  const fractions = (isArray ? value : [value]) as readonly (number | null)[] | null;
  if (fractions === null || !fractions.every((f) => f !== null && f >= 0 && f <= 1)) {
    throw new SqlError(`The percentage of ${name} must be between 0.0 and 1.0`);
  }
  return { fractions: fractions as readonly number[], isArray };
}

function percentile(
  call: AggregateCall,
  given: Expression,
  percentage: Expression,
  compute: typeof continuousPercentile,
  descending = false,
): Aggregate {
  const { name, zone } = call;
  const { fractions, isArray } = fractionsOf(name, percentage, zone);
  const arg = implicitCast(name, given, SUMMABLE, 0, zone);
  const { type } = arg;
  const isInterval = type.name === 'interval';
  const single = isInterval
    ? intervalOf(type.unit === 'year-month' ? 'year-month' : 'day-time')
    : DOUBLE;
  const cellOf = (value: number) => (isInterval ? intervalCell(value, type) : value);
  const read = (at: RankReader, count: number): Cell => {
    const cells = fractions.map((fraction) => cellOf(compute(at, count, fraction)));
    return isArray ? cells : cells[0];
  };
  const values = isInterval ? arg : castTo(arg, DOUBLE, zone);
  const result = isArray ? arrayOf(single) : single;
  if (call.args.length === 3) {
    const weight = implicitCast(name, call.args[2], 'integral', 2, zone);
    return {
      args: [values, weight],
      type: result,
      create: () =>
        new WeightedAccumulator(result, (sorted, ends) =>
          read((rank) => sorted[firstAtLeast(ends, rank + 1)], ends[ends.length - 1]),
        ),
    };
  }
  return {
    args: [values],
    type: result,
    create: () =>
      new SortedAccumulator(result, (sorted) => {
        const last = sorted.length - 1;
        return read((rank) => sorted[descending ? last - rank : rank], sorted.length);
      }),
  };
}

function intervalCell(size: number, { unit }: IntervalType): IntervalCell {
  const whole = Math.trunc(size);
  return unit === 'year-month' ? new IntervalCell(whole, 0, 0n) : dayTime(whole);
}

function firstAtLeast(ascending: Float64Array, wanted: number): number {
  let [low, high] = [0, ascending.length - 1];
  while (low < high) {
    const middle = (low + high) >> 1;
    if (ascending[middle] >= wanted) {
      high = middle;
    } else {
      low = middle + 1;
    }
  }
  return low;
}

define(['percentile'], {
  arity: [2, 3],
  build: (call) => percentile(call, call.args[0], call.args[1], continuousPercentile),
});

define(['median'], {
  arity: [1, 1],
  build: (call) => percentile(call, call.args[0], new Literal(DOUBLE, 0.5), continuousPercentile),
});

for (const [name, compute] of [
  ['percentile_cont', continuousPercentile],
  ['percentile_disc', discretePercentile],
] as const) {
  define([name], {
    arity: [1, 1],
    isOrdered: true,
    build: (call) => {
      const { value, descending } = call.order!;
      return percentile(call, value, call.args[0], compute, descending);
    },
  });
}

const DEFAULT_ACCURACY = 10_000;
const MAX_INTEGER = 2 ** 31 - 1;

/** What `percentile_approx` takes as its first argument. */
const DIGESTIBLE: Expected = ['numeric', DATE, TIMESTAMP, TIMESTAMP_NTZ, ...INTERVALS];

function accuracyOf({ name, args, zone }: AggregateCall): number {
  if (args.length < 3) {
    return DEFAULT_ACCURACY;
  }
  const arg = implicitCast(name, args[2], 'integral', 2, zone);
  const accuracy = arg.foldable ? Number(constantValue(arg)) : 0;
  if (!(accuracy > 0 && accuracy <= MAX_INTEGER)) {
    throw new SqlError(`The accuracy of ${name} must be a constant between 1 and ${MAX_INTEGER}`);
  }
  return accuracy;
}

/** Turns a value of a digest back into a value of the column. */
function digestCell(value: number, type: DataType, zone: TimeZone): Cell {
  switch (type.name) {
    case 'interval':
      return intervalCell(value, type);
    case 'date':
    case 'timestamp':
    case 'timestamp_ntz':
      return Math.trunc(value);
    default:
      return castCell(value, DOUBLE, type, zone);
  }
}

define(['percentile_approx', 'approx_percentile'], {
  arity: [2, 3],
  build: (call) => {
    const { name, args, zone } = call;
    const arg = cast(call, 0, DIGESTIBLE);
    const { fractions, isArray } = fractionsOf(name, args[1], zone);
    const relativeError = 1 / accuracyOf(call);
    const { type } = arg;
    const result = isArray ? arrayOf(type) : type;
    const read = (percentiles: readonly number[]): Cell => {
      const cells = percentiles.map((value) => digestCell(value, type, zone));
      return isArray ? cells : cells[0];
    };
    return {
      args: [arg],
      type: result,
      create: () => new DigestAccumulator(result, fractions, relativeError, read),
    };
  },
});

const DEFAULT_DEVIATION = 0.05;
/** The estimates of HyperLogLog++ up to which empty registers are counted, from precision 4. */
const THRESHOLDS = [
  10, 20, 40, 80, 220, 400, 900, 1800, 3100, 6500, 15_500, 20_000, 50_000, 120_000, 350_000,
];
const MAX_PRECISION = 24;

/** The bias grows with the number of registers, so one table serves for all precisions. */
function biasTable(precision: number): BiasTable | undefined {
  if (precision === DEFAULT_PRECISION) {
    return TABLE_9;
  }
  const threshold = THRESHOLDS[precision - 4];
  const scale = 2 ** (precision - DEFAULT_PRECISION);
  return threshold === undefined
    ? undefined
    : {
        threshold,
        estimates: TABLE_9.estimates.map((estimate) => estimate * scale),
        biases: TABLE_9.biases.map((bias) => bias * scale),
      };
}

/** The deviation given as a literal; Spark does not take any other constant. */
function deviationOf(arg: Expression | undefined): number {
  if (arg === undefined) {
    return DEFAULT_DEVIATION;
  }
  const { name } = arg.type;
  if (!(arg instanceof Literal) || (name !== 'double' && name !== 'decimal')) {
    throw new SqlError('The second argument of approx_count_distinct must be a fraction');
  }
  return Number(castCell(arg.value, arg.type, DOUBLE, UTC));
}

define(['approx_count_distinct'], {
  arity: [1, 2],
  build: ({ args: [arg, option] }) => {
    const precision = Math.ceil(2 * Math.log2(1.106 / deviationOf(option)));
    if (!(precision >= 4 && precision <= MAX_PRECISION)) {
      throw new SqlError('The deviation of approx_count_distinct must be between 0.0003 and 0.39');
    }
    const table = biasTable(precision);
    return {
      args: [arg],
      type: LONG,
      create: () => new DistinctEstimateAccumulator(() => new HyperLogLog(precision, table)),
    };
  },
});
