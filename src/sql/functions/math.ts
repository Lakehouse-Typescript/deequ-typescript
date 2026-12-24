import { XorShiftRandom } from '../../data/random.ts';
import { SqlError } from '../../errors.ts';
import {
  BINARY,
  BOOLEAN,
  BYTE,
  type DataType,
  DOUBLE,
  INTEGER,
  INTERVAL,
  intervalKind,
  type IntervalType,
  isIntegral,
  LONG,
  STRING,
} from '../../types/data-type.ts';
import {
  type Cell,
  cellAt,
  type IntervalCell,
  type NumberVector,
  NumberVector as Numbers,
  type Vector,
  VectorBuilder,
  vectorOf,
  wideCell,
} from '../../vector/vector.ts';
import type { ArithmeticOperator } from '../arithmetic.ts';
import { negate } from '../arithmetic.ts';
import { doubleToLong, wrapLong } from '../cast.ts';
import type { Expected } from '../coercion.ts';
import { boundedDecimal } from '../decimal.ts';
import {
  constantValue,
  Expression,
  Literal,
  RowExpression,
  type Scope,
  VectorExpression,
  VolatileExpression,
} from '../expression.ts';
import { dayTimeMicros, intervalSize, negateInterval } from '../interval.ts';
import { unify } from './conditional.ts';
import { toHex } from './digest.ts';
import { cbrt, hypot } from './java-math.ts';
import { pow } from './java-pow.ts';
import { type FunctionContext, FunctionLibrary, implicitCast } from './library.ts';
import { type RoundingMode, roundedType, roundVector } from './rounding.ts';
import { trimBlanks } from './text.ts';

const library = new FunctionLibrary();
export { library as mathFunctions };

/** Applies a function to every number of a column. */
function mapDoubles(vector: Vector, compute: (value: number) => number): Vector {
  const { values, length, nulls } = vector as NumberVector;
  const result = new Float64Array(length);
  for (let i = 0; i < length; i++) {
    result[i] = compute(values[i]);
  }
  return new Numbers(DOUBLE, result, nulls);
}

function defineUnary(
  names: string | readonly string[],
  compute: (value: number) => number,
  /** Inputs up to this one give NULL. */
  lowerLimit?: number,
): void {
  const name = typeof names === 'string' ? names : names[0];
  library.define(names, {
    arity: [1, 1],
    build: ([value], context) => {
      const arg = implicitCast(name, value, DOUBLE, 0, context.zone);
      return new VectorExpression(name, [arg], DOUBLE, ([vector]) => {
        const result = mapDoubles(vector, compute);
        return lowerLimit === undefined
          ? result
          : nullsUpTo(result as NumberVector, (vector as NumberVector).values, lowerLimit);
      });
    },
  });
}

function nullsUpTo(result: NumberVector, inputs: Float64Array, limit: number): Vector {
  let { nulls } = result;
  let isCopied = false;
  for (let i = 0; i < inputs.length; i++) {
    if (inputs[i] <= limit && nulls?.[i] !== 1) {
      if (!isCopied) {
        nulls = nulls === null ? new Uint8Array(inputs.length) : nulls.slice();
        isCopied = true;
      }
      (nulls as Uint8Array)[i] = 1;
    }
  }
  return new Numbers(result.type, result.values, nulls);
}

defineUnary('sqrt', Math.sqrt);
defineUnary('cbrt', cbrt);
// Java is off by one in the last digit here.
defineUnary('exp', (x) => (x === 1 ? 2.7182818284590455 : Math.exp(x)));
defineUnary('expm1', Math.expm1);
defineUnary('ln', Math.log, 0);
defineUnary('log2', (x) => Math.log(x) / Math.LN2, 0);
defineUnary('log10', Math.log10, 0);
defineUnary('log1p', Math.log1p, -1);
defineUnary('rint', rint);
defineUnary('sin', Math.sin);
defineUnary('cos', Math.cos);
defineUnary('tan', Math.tan);
defineUnary('sec', (x) => 1 / Math.cos(x));
defineUnary('csc', (x) => 1 / Math.sin(x));
defineUnary('cot', (x) => 1 / Math.tan(x));
defineUnary('asin', Math.asin);
defineUnary('acos', Math.acos);
defineUnary('atan', Math.atan);
defineUnary('sinh', Math.sinh);
defineUnary('cosh', (x) => (Math.abs(x) === 1 ? 1.543080634815244 : Math.cosh(x)));
defineUnary('tanh', Math.tanh);
defineUnary('asinh', (x) =>
  x === Number.NEGATIVE_INFINITY ? x : Math.log(x + Math.sqrt(x * x + 1)),
);
defineUnary('acosh', (x) => Math.log(x + Math.sqrt(x * x - 1)));
defineUnary('atanh', (x) => 0.5 * (Math.log1p(x) - Math.log1p(-x)));
defineUnary('degrees', (x) => x * 57.29577951308232);
defineUnary('radians', (x) => x * 0.017453292519943295);

/** Rounds to the nearest whole number, halves to the even one. */
function rint(value: number): number {
  const floor = Math.floor(value);
  const rest = value - floor;
  if (rest === 0 || value !== value) {
    return value;
  }
  const result = rest > 0.5 || (rest === 0.5 && floor % 2 !== 0) ? floor + 1 : floor;
  return result === 0 && value < 0 ? -0 : result;
}

library.define('pi', { arity: [0, 0], build: () => new Literal(DOUBLE, Math.PI) });
library.define('e', { arity: [0, 0], build: () => new Literal(DOUBLE, Math.E) });

library.scalar(['pow', 'power'], [DOUBLE, DOUBLE], DOUBLE, pow);
library.scalar('atan2', [DOUBLE, DOUBLE], DOUBLE, (y: number, x: number) => {
  if (x < 0 && Number.isFinite(y) && Math.abs(y / x) >= 2 ** 61) {
    // Java adds the rounding error of half a turn, which other implementations leave out.
    return Math.sign(y) * 1.5707963267948968;
  }
  return Math.atan2(y + 0, x + 0);
});
library.scalar('hypot', [DOUBLE, DOUBLE], DOUBLE, hypot);

library.define('log', {
  arity: [1, 2],
  build: (args, context) => {
    if (args.length === 1) {
      return context.call('ln', args);
    }
    const [base, value] = args.map((arg, i) => implicitCast('log', arg, DOUBLE, i, context.zone));
    return new RowExpression('log', [base, value], DOUBLE, (b: number, v: number) =>
      b <= 0 || v <= 0 ? null : Math.log(v) / Math.log(b),
    );
  },
});

library.define(['sign', 'signum'], {
  arity: [1, 1],
  build: ([value], context) => {
    const arg = implicitCast('sign', value, [DOUBLE, 'ansi-interval'], 0, context.zone);
    return new VectorExpression('sign', [arg], DOUBLE, ([vector]) =>
      mapDoubles(arg.type.name === 'interval' ? intervalSizes(vector) : vector, Math.sign),
    );
  },
});

/** Intervals as numbers of months or microseconds. */
function intervalSizes(vector: Vector): Vector {
  const type = vector.type as IntervalType;
  const values = new Float64Array(vector.length);
  for (let i = 0; i < vector.length; i++) {
    const cell = cellAt(vector, i) as IntervalCell | null;
    values[i] = cell === null ? 0 : Number(intervalSize(cell, type));
  }
  return new Numbers(DOUBLE, values, vector.nulls);
}

library.define('abs', {
  arity: [1, 1],
  build: ([value], context) => {
    const arg = implicitCast('abs', value, ['numeric', 'ansi-interval'], 0, context.zone);
    if (arg.type.name === 'interval') {
      return new RowExpression('abs', [arg], arg.type, (cell: IntervalCell) =>
        cell.months < 0 || dayTimeMicros(cell) < 0n ? negateInterval(cell) : cell,
      );
    }
    return new VectorExpression('abs', [arg], arg.type, ([vector]) => absolute(vector));
  },
});

function absolute(vector: Vector): Vector {
  const { type, length, nulls } = vector;
  if (vector.kind !== 'number') {
    const builder = new VectorBuilder(type, length);
    for (let i = 0; i < length; i++) {
      const cell = cellAt(vector, i) as number | bigint | null;
      const turns = cell !== null && cell < 0 && cell !== -(2n ** 63n);
      builder.append(turns ? wideCell(-BigInt(cell)) : cell);
    }
    return builder.build();
  }
  // The smallest value of a type has no positive counterpart and stays.
  const least = { byte: -128, short: -32_768, integer: -2_147_483_648 }[type.name as 'byte'];
  const values = new Float64Array(length);
  for (let i = 0; i < length; i++) {
    const value = vector.values[i];
    values[i] = value === least ? value : Math.abs(value);
  }
  return new Numbers(type, values, nulls);
}

const ANY_INTERVAL: Expected = ['ansi-interval', INTERVAL];

library.define('negative', {
  arity: [1, 1],
  build: ([value], context) => {
    const arg = implicitCast('negative', value, ['numeric', ANY_INTERVAL], 0, context.zone);
    return arg.type.name === 'interval'
      ? new RowExpression('negative', [arg], arg.type, negateInterval)
      : new VectorExpression('negative', [arg], arg.type, ([vector]) => negate(vector));
  },
});

library.define('positive', {
  arity: [1, 1],
  build: ([value], context) =>
    implicitCast('positive', value, ['numeric', ANY_INTERVAL], 0, context.zone),
});

for (const [names, mode] of [
  [['ceil', 'ceiling'], 'ceiling'],
  [['floor'], 'floor'],
] as const) {
  library.define(names, {
    arity: [1, 2],
    build: (args, context) =>
      args.length === 1
        ? wholeNumber(names[0], args[0], mode, context)
        : roundToScale(names[0], args[0], args[1], mode, context),
  });
}

function wholeNumber(
  name: string,
  value: Expression,
  mode: 'ceiling' | 'floor',
  context: FunctionContext,
): Expression {
  const arg = implicitCast(name, value, [DOUBLE, 'decimal', LONG], 0, context.zone);
  if (arg.type.name === 'long') {
    return arg;
  }
  if (arg.type.name === 'decimal') {
    const { precision, scale } = arg.type;
    const type = scale === 0 ? arg.type : boundedDecimal(precision - scale + 1, 0);
    return new VectorExpression(name, [arg], type, ([vector]) =>
      roundVector(vector, 0, mode, type),
    );
  }
  const compute = mode === 'floor' ? Math.floor : Math.ceil;
  return new VectorExpression(name, [arg], LONG, ([vector]) => {
    const { values, length, nulls } = vector as NumberVector;
    const result = new Float64Array(length);
    for (let i = 0; i < length; i++) {
      const whole = compute(values[i]);
      if (!Number.isSafeInteger(whole)) {
        return doublesToLongs(vector as NumberVector, compute);
      }
      result[i] = whole + 0;
    }
    return new Numbers(LONG, result, nulls);
  });
}

function doublesToLongs(vector: NumberVector, compute: (value: number) => number): Vector {
  const builder = new VectorBuilder(LONG, vector.length);
  for (let i = 0; i < vector.length; i++) {
    const cell = cellAt(vector, i) as number | null;
    builder.append(cell === null ? null : doubleToLong(compute(cell)));
  }
  return builder.build();
}

function roundToScale(
  name: string,
  value: Expression,
  scale: Expression,
  mode: 'ceiling' | 'floor',
  context: FunctionContext,
): Expression {
  const digits = scale.foldable && scale.type.name === 'integer' ? constantValue(scale) : null;
  if (digits === null) {
    throw new SqlError(`The scale of ${name} must be a constant integer`);
  }
  const arg = implicitCast(name, value, 'decimal', 0, context.zone);
  return rounded(`${name}_scale`, arg, digits as number, mode);
}

function rounded(name: string, arg: Expression, scale: number, mode: RoundingMode): Expression {
  const type = roundedType(arg.type, scale);
  return new VectorExpression(name, [arg], type, ([vector]) =>
    roundVector(vector, scale, mode, type),
  );
}

for (const [name, mode] of [
  ['round', 'half-up'],
  ['bround', 'half-even'],
] as const) {
  library.define(name, {
    arity: [1, 2],
    build: ([value, scale = new Literal(INTEGER, 0)], context) => {
      const arg = implicitCast(name, value, 'numeric', 0, context.zone);
      const digits = implicitCast(name, scale, INTEGER, 1, context.zone);
      if (!digits.foldable) {
        throw new SqlError(`The scale of ${name} must be a constant`);
      }
      const count = constantValue(digits) as number | null;
      return count === null
        ? new Literal(roundedType(arg.type, 0), null)
        : rounded(name, arg, count, mode);
    },
  });
}

library.define('mod', {
  arity: [2, 2],
  build: ([left, right], context) => context.arithmetic('%', left, right),
});
library.define('pmod', {
  arity: [2, 2],
  build: ([left, right], context) => context.arithmetic('pmod', left, right),
});

const RANGES = {
  byte: [-128, 127],
  short: [-32_768, 32_767],
  integer: [-2_147_483_648, 2_147_483_647],
  long: [-(2n ** 63n), 2n ** 63n - 1n],
} as const;

for (const [name, op] of [
  ['try_add', '+'],
  ['try_subtract', '-'],
  ['try_multiply', '*'],
  ['try_divide', '/'],
] as const) {
  library.define(name, {
    arity: [2, 2],
    build: (args, context) => {
      const plain = context.arithmetic(op, args[0], args[1]);
      const { type } = plain;
      const isWhole = args.every((arg) => isIntegral(arg.type) || arg.type.name === 'null');
      if (args.some((arg) => arg.type.name === 'interval')) {
        return new TryExpression(plain);
      }
      if (!isIntegral(type) || !isWhole) {
        return plain;
      }
      return new RowExpression(
        name,
        unify(name, args, context),
        type,
        integerOperation(op, RANGES[type.name]),
      );
    },
  });
}

/** Gives NULL for the rows for which an expression fails. */
class TryExpression extends Expression {
  readonly type: DataType;
  readonly children: readonly [Expression];
  readonly key: string;

  constructor(child: Expression) {
    super();
    this.type = child.type;
    this.children = [child];
    this.key = `try(${child.key})`;
  }

  compute(scope: Scope): Vector {
    try {
      return scope.evaluate(this.children[0]);
    } catch (error) {
      if (!(error instanceof SqlError) || scope.length === 0) {
        throw error;
      }
    }
    const cells = Array.from({ length: scope.length }, (_, row) => {
      try {
        return cellAt(scope.select([row]).evaluate(this.children[0]), 0);
      } catch (error) {
        if (error instanceof SqlError) {
          return null;
        }
        throw error;
      }
    });
    return vectorOf(this.type, cells);
  }
}

/** Calculates with integers; results outside the range give NULL. */
function integerOperation(
  op: ArithmeticOperator,
  [least, most]: readonly [number | bigint, number | bigint],
): (a: number | bigint, b: number | bigint) => Cell {
  return (a, b) => {
    let result: number | bigint = Number.NaN;
    if (typeof a === 'number' && typeof b === 'number') {
      // Without the addition, 0 times a negative number would be a negative zero.
      result = op === '+' ? a + b : op === '-' ? a - b : a * b + 0;
    }
    if (!Number.isSafeInteger(result)) {
      const [x, y] = [BigInt(a), BigInt(b)];
      result = wideCell(op === '+' ? x + y : op === '-' ? x - y : x * y);
    }
    return result < least || result > most ? null : result;
  };
}

for (const [names, draw] of [
  [['rand', 'random'], (random: XorShiftRandom) => random.nextDouble()],
  [['randn'], (random: XorShiftRandom) => random.nextGaussian()],
] as const) {
  library.define(names, {
    arity: [0, 1],
    build: (args, context) => {
      const seed = seedOf(names[0], args[0], context);
      return new VolatileExpression(names[0], [], DOUBLE, () => {
        const random = new XorShiftRandom(seed);
        return () => draw(random);
      });
    },
  });
}

function seedOf(
  name: string,
  seed: Expression | undefined,
  { zone }: FunctionContext,
): number | bigint {
  if (!seed) {
    return Math.floor(Math.random() * 2 ** 53);
  }
  const arg = implicitCast(name, seed, { exactly: [INTEGER, LONG] }, 0, zone);
  if (!arg.foldable) {
    throw new SqlError(`The seed of ${name} must be a constant`);
  }
  return (constantValue(arg) as number | bigint | null) ?? 0;
}

library.scalar('factorial', [INTEGER], LONG, (n) => FACTORIALS[n] ?? null);

const FACTORIALS: readonly (number | bigint)[] = factorials(20);

function factorials(most: number): (number | bigint)[] {
  let product = 1n;
  const list: (number | bigint)[] = [1];
  for (let n = 1; n <= most; n++) {
    product *= BigInt(n);
    list.push(wideCell(product));
  }
  return list;
}

library.scalar('bin', [LONG], STRING, (value) =>
  value >= 0 ? value.toString(2) : BigInt.asUintN(64, BigInt(value)).toString(2),
);

library.scalarFor('hex', [[LONG, BINARY, STRING]], STRING, ([type]) => {
  switch (type.name) {
    case 'long':
      return (value) =>
        (value >= 0 ? value : BigInt.asUintN(64, BigInt(value))).toString(16).toUpperCase();
    case 'binary':
      return hexOfBytes;
    default:
      return (text) => hexOfBytes(TO_UTF8.encode(text));
  }
});

const TO_UTF8 = new TextEncoder();

function hexOfBytes(bytes: Uint8Array): string {
  return toHex(bytes).toUpperCase();
}

library.scalar('unhex', [STRING], BINARY, unhex);

/** Reads hexadecimal digits; NULL if there is any other character. */
export function unhex(text: string): Uint8Array | null {
  if (!/^[0-9a-fA-F]*$/.test(text)) {
    return null;
  }
  const digits = text.length % 2 === 0 ? text : `0${text}`;
  const bytes = new Uint8Array(digits.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(digits.slice(2 * i, 2 * i + 2), 16);
  }
  return bytes;
}

library.scalar('conv', [STRING, INTEGER, INTEGER], STRING, (text, from, to) =>
  convertBase(trimBlanks(text, 'both'), from, to),
);

const MAX_UNSIGNED = 2n ** 64n - 1n;

/** Writes a number with another base. A negative target base gives a signed result. */
function convertBase(text: string, from: number, to: number): string | null {
  const base = Math.abs(to);
  if (from < 2 || from > 36 || base < 2 || base > 36 || text === '') {
    return null;
  }
  let isNegative = text[0] === '-';
  let value = 0n;
  for (let i = isNegative ? 1 : 0; i < text.length; i++) {
    const digit = /[0-9a-zA-Z]/.test(text[i]) ? Number.parseInt(text[i], from) : Number.NaN;
    if (digit !== digit) {
      break;
    }
    value = value * BigInt(from) + BigInt(digit);
    if (value > MAX_UNSIGNED) {
      value = MAX_UNSIGNED;
      break;
    }
  }
  const isHigh = value >= 2n ** 63n;
  if (isNegative && to > 0) {
    value = isHigh ? MAX_UNSIGNED : BigInt.asUintN(64, -value);
  }
  if (to < 0 && isHigh) {
    value = BigInt.asUintN(64, -value);
    isNegative = true;
  }
  const digits = value.toString(base).toUpperCase();
  return isNegative && to < 0 ? `-${digits}` : digits;
}

for (const [name, shiftInt, shiftLong] of [
  ['shiftleft', (a: number, n: number) => a << n, (a: bigint, n: bigint) => a << n],
  ['shiftright', (a: number, n: number) => a >> n, (a: bigint, n: bigint) => a >> n],
  [
    'shiftrightunsigned',
    (a: number, n: number) => (a >>> n) | 0,
    (a: bigint, n: bigint) => BigInt.asUintN(64, a) >> n,
  ],
] as const) {
  library.scalarFor(name, [[INTEGER, LONG], INTEGER], ([type]) => type, ([type]) =>
    type.name === 'integer'
      ? shiftInt
      : (value, n) => wideCell(BigInt.asIntN(64, shiftLong(BigInt(value), BigInt(n & 63)))),
  );
}

library.scalar('bit_count', [{ exactly: ['integral', BOOLEAN] }], INTEGER, (value) => {
  let count = 0;
  for (let bits = BigInt.asUintN(64, BigInt(value)); bits !== 0n; bits >>= 32n) {
    count += countBits(Number(bits & 0xffff_ffffn));
  }
  return count;
});

function countBits(word: number): number {
  let bits = word - ((word >>> 1) & 0x5555_5555);
  bits = (bits & 0x3333_3333) + ((bits >>> 2) & 0x3333_3333);
  return Math.imul((bits + (bits >>> 4)) & 0x0f0f_0f0f, 0x0101_0101) >>> 24;
}

library.scalarFor(['bit_get', 'getbit'], ['integral', INTEGER], BYTE, ([type]) => {
  const size = { byte: 8, short: 16, integer: 32, long: 64 }[type.name as 'byte'];
  return (value, position) => {
    if (position < 0 || position >= size) {
      throw new SqlError(`Invalid bit position ${position}, expected 0 to ${size - 1}`);
    }
    return Number((BigInt(value) >> BigInt(position)) & 1n);
  };
});

library.define('width_bucket', {
  arity: [4, 4],
  build: (given, context) => {
    const expected: Expected = [DOUBLE, 'ansi-interval'];
    const args = given.map((arg, i) =>
      implicitCast('width_bucket', arg, i < 3 ? expected : LONG, i, context.zone),
    );
    const kinds = args
      .slice(0, 3)
      .map(({ type }) => (type.name === 'interval' ? intervalKind(type) : type.name));
    if (kinds.some((kind) => kind !== kinds[0])) {
      throw new SqlError('The first three arguments of width_bucket need the same type');
    }
    const size = (cell: number | IntervalCell): number =>
      typeof cell === 'number' ? cell : Number(intervalSize(cell, args[0].type as IntervalType));
    return new RowExpression('width_bucket', args, LONG, (value, min, max, count) =>
      bucketOf(size(value), size(min), size(max), count),
    );
  },
});

function bucketOf(value: number, min: number, max: number, count: number | bigint): Cell {
  if (
    count <= 0 ||
    count === 2n ** 63n - 1n ||
    value !== value ||
    min === max ||
    !Number.isFinite(min) ||
    !Number.isFinite(max)
  ) {
    return null;
  }
  const [from, to, at] = min < max ? [min, max, value] : [-min, -max, -value];
  if (at < from) {
    return 0;
  }
  if (at >= to) {
    return wrapLong(BigInt(count) + 1n);
  }
  return wrapLong(BigInt(doubleToLong((Number(count) * (at - from)) / (to - from))) + 1n);
}
