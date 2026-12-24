import { SqlError } from '../errors.ts';
import { type DataType, isFloating } from '../types/data-type.ts';
import {
  BigIntVector,
  BooleanVector,
  type Cell,
  cellAt,
  mergeNulls,
  type Nulls,
  NumberVector,
  ObjectVector,
  StringVector,
  type Vector,
} from '../vector/vector.ts';
import { cellKey, compareCells, compareStrings } from './compare.ts';
import { booleanVector } from './expression.ts';
import { JavaRegex } from './java-regex.ts';

/** The operators that compare two values. */
export type ComparisonOperator = '=' | '!=' | '<' | '<=' | '>' | '>=';

/** Compares two columns of the same type. */
export function compare(op: ComparisonOperator, left: Vector, right: Vector): Vector {
  const { length } = left;
  const result = new Uint8Array(length);
  const nulls = mergeNulls(left.nulls, right.nulls, length);
  if (left.kind === 'number' && right.kind === 'number') {
    if (isFloating(left.type)) {
      compareFloating(op, left.values, right.values, result);
    } else {
      compareExact(op, left.values, right.values, result);
    }
  } else if (left.kind === 'boolean' && right.kind === 'boolean') {
    compareExact(op, left.values, right.values, result);
  } else if (left.kind === 'string' && right.kind === 'string') {
    compareTexts(op, left.values, right.values, result);
  } else {
    for (let i = 0; i < length; i++) {
      if (nulls === null || nulls[i] === 0) {
        const order = compareCells(cellAt(left, i), cellAt(right, i), left.type);
        result[i] = holds(op, order) ? 1 : 0;
      }
    }
  }
  return booleanVector(result, nulls);
}

/** Whether a comparison is true for values that are in this order. */
export function holds(op: ComparisonOperator, order: number): boolean {
  switch (op) {
    case '=':
      return order === 0;
    case '!=':
      return order !== 0;
    case '<':
      return order < 0;
    case '<=':
      return order <= 0;
    case '>':
      return order > 0;
    default:
      return order >= 0;
  }
}

function compareExact(
  op: ComparisonOperator,
  a: Float64Array | Uint8Array,
  b: Float64Array | Uint8Array,
  result: Uint8Array,
): void {
  const { length } = result;
  switch (op) {
    case '=':
      for (let i = 0; i < length; i++) {
        result[i] = a[i] === b[i] ? 1 : 0;
      }
      break;
    case '!=':
      for (let i = 0; i < length; i++) {
        result[i] = a[i] !== b[i] ? 1 : 0;
      }
      break;
    case '<':
      for (let i = 0; i < length; i++) {
        result[i] = a[i] < b[i] ? 1 : 0;
      }
      break;
    case '<=':
      for (let i = 0; i < length; i++) {
        result[i] = a[i] <= b[i] ? 1 : 0;
      }
      break;
    case '>':
      for (let i = 0; i < length; i++) {
        result[i] = a[i] > b[i] ? 1 : 0;
      }
      break;
    default:
      for (let i = 0; i < length; i++) {
        result[i] = a[i] >= b[i] ? 1 : 0;
      }
  }
}

/** NaN equals itself and is above every other number. */
function compareFloating(
  op: ComparisonOperator,
  a: Float64Array,
  b: Float64Array,
  result: Uint8Array,
): void {
  const { length } = result;
  switch (op) {
    case '=':
      for (let i = 0; i < length; i++) {
        result[i] = a[i] === b[i] || (a[i] !== a[i] && b[i] !== b[i]) ? 1 : 0;
      }
      break;
    case '!=':
      for (let i = 0; i < length; i++) {
        result[i] = a[i] === b[i] || (a[i] !== a[i] && b[i] !== b[i]) ? 0 : 1;
      }
      break;
    case '<':
      for (let i = 0; i < length; i++) {
        result[i] = a[i] < b[i] || (b[i] !== b[i] && a[i] === a[i]) ? 1 : 0;
      }
      break;
    case '<=':
      for (let i = 0; i < length; i++) {
        result[i] = a[i] <= b[i] || b[i] !== b[i] ? 1 : 0;
      }
      break;
    case '>':
      for (let i = 0; i < length; i++) {
        result[i] = a[i] > b[i] || (a[i] !== a[i] && b[i] === b[i]) ? 1 : 0;
      }
      break;
    default:
      for (let i = 0; i < length; i++) {
        result[i] = a[i] >= b[i] || a[i] !== a[i] ? 1 : 0;
      }
  }
}

function compareTexts(
  op: ComparisonOperator,
  a: readonly string[],
  b: readonly string[],
  result: Uint8Array,
): void {
  const { length } = result;
  if (op === '=' || op === '!=') {
    const [same, other] = op === '=' ? [1, 0] : [0, 1];
    for (let i = 0; i < length; i++) {
      result[i] = a[i] === b[i] ? same : other;
    }
    return;
  }
  for (let i = 0; i < length; i++) {
    result[i] = holds(op, compareStrings(a[i], b[i])) ? 1 : 0;
  }
}

/** `<=>`: like `=`, but two NULLs are equal and the result never is NULL. */
export function nullSafeEqual(left: Vector, right: Vector): Vector {
  const equal = compare('=', left, right) as BooleanVector;
  const { length, values } = equal;
  if (left.nulls === null && right.nulls === null) {
    return equal;
  }
  const result = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    const leftNull = left.nulls !== null && left.nulls[i] === 1;
    const rightNull = right.nulls !== null && right.nulls[i] === 1;
    result[i] = leftNull || rightNull ? (leftNull && rightNull ? 1 : 0) : values[i];
  }
  return booleanVector(result);
}

/** AND of two columns, which is false if one side is, even when the other is NULL. */
export function and(left: Vector, right: Vector): Vector {
  const [a, b] = [left as BooleanVector, right as BooleanVector];
  const { length } = a;
  const values = new Uint8Array(length);
  if (a.nulls === null && b.nulls === null) {
    for (let i = 0; i < length; i++) {
      values[i] = a.values[i] & b.values[i];
    }
    return booleanVector(values);
  }
  const nulls = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    const aNull = a.nulls !== null && a.nulls[i] === 1;
    const bNull = b.nulls !== null && b.nulls[i] === 1;
    const isFalse = (!aNull && a.values[i] === 0) || (!bNull && b.values[i] === 0);
    values[i] = isFalse || aNull || bNull ? 0 : 1;
    nulls[i] = !isFalse && (aNull || bNull) ? 1 : 0;
  }
  return booleanVector(values, nulls);
}

/** OR of two columns, which is true if one side is, even when the other is NULL. */
export function or(left: Vector, right: Vector): Vector {
  const [a, b] = [left as BooleanVector, right as BooleanVector];
  const { length } = a;
  const values = new Uint8Array(length);
  if (a.nulls === null && b.nulls === null) {
    for (let i = 0; i < length; i++) {
      values[i] = a.values[i] | b.values[i];
    }
    return booleanVector(values);
  }
  const nulls = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    const aNull = a.nulls !== null && a.nulls[i] === 1;
    const bNull = b.nulls !== null && b.nulls[i] === 1;
    const isTrue = (!aNull && a.values[i] === 1) || (!bNull && b.values[i] === 1);
    values[i] = isTrue ? 1 : 0;
    nulls[i] = !isTrue && (aNull || bNull) ? 1 : 0;
  }
  return booleanVector(values, nulls);
}

/** NOT of a column; NULL stays NULL. */
export function not(vector: Vector): Vector {
  const { values, nulls, length } = vector as BooleanVector;
  const result = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    result[i] = values[i] ^ 1;
  }
  return booleanVector(result, nulls);
}

/** Whether the values are NULL, or are not when negated. */
export function isNull(vector: Vector, negated: boolean): Vector {
  const { length, nulls } = vector;
  const result = new Uint8Array(length);
  if (nulls === null) {
    return booleanVector(negated ? result.fill(1) : result);
  }
  const flip = negated ? 1 : 0;
  for (let i = 0; i < length; i++) {
    result[i] = nulls[i] ^ flip;
  }
  return booleanVector(result);
}

/** `value IN (constants)`; the options have the type of the value. */
export function inConstants(vector: Vector, options: readonly Cell[]): Vector {
  const { length } = vector;
  const hasNull = options.includes(null);
  const keys = new Set(options.filter((option) => option !== null).map(cellKey));
  const result = new Uint8Array(length);
  let nulls: Uint8Array | null = null;
  const plain =
    vector.kind === 'string' || vector.kind === 'number'
      ? (vector.values as ArrayLike<string | number>)
      : undefined;
  const only = keys.size === 1 && plain ? [...keys][0] : undefined;
  for (let i = 0; i < length; i++) {
    const isNullRow = vector.nulls !== null && vector.nulls[i] === 1;
    let found = false;
    if (!isNullRow) {
      if (plain === undefined) {
        found = keys.has(cellKey(cellAt(vector, i)));
      } else {
        found = only === undefined || only !== only ? keys.has(plain[i]) : plain[i] === only;
      }
    }
    if (found) {
      result[i] = 1;
    } else if (isNullRow || hasNull) {
      nulls ??= new Uint8Array(length);
      nulls[i] = 1;
    }
  }
  return booleanVector(result, nulls);
}

/** Picks for every row the value of one vector; -1 gives NULL. */
export function choose(
  choices: Int32Array,
  vectors: readonly Vector[],
  type: DataType,
): Vector {
  const { length } = choices;
  let nulls: Uint8Array | null = null;
  for (let i = 0; i < length; i++) {
    const choice = choices[i];
    if (choice < 0 || (vectors[choice].nulls !== null && vectors[choice].nulls![i] === 1)) {
      nulls ??= new Uint8Array(length);
      nulls[i] = 1;
    }
  }
  const kind = vectors.some((v) => v.kind === 'bigint') ? 'bigint' : vectors[0].kind;
  switch (kind) {
    case 'number': {
      const values = new Float64Array(length);
      for (let i = 0; i < length; i++) {
        values[i] = choices[i] < 0 ? 0 : (vectors[choices[i]] as NumberVector).values[i];
      }
      return new NumberVector(type, values, nulls);
    }
    case 'boolean': {
      const values = new Uint8Array(length);
      for (let i = 0; i < length; i++) {
        values[i] = choices[i] < 0 ? 0 : (vectors[choices[i]] as BooleanVector).values[i];
      }
      return new BooleanVector(type, values, nulls);
    }
    case 'string': {
      const values = new Array<string>(length);
      for (let i = 0; i < length; i++) {
        values[i] = choices[i] < 0 ? '' : (vectors[choices[i]] as StringVector).values[i];
      }
      return new StringVector(type, values, nulls);
    }
    case 'bigint': {
      const values = new Array<bigint>(length);
      for (let i = 0; i < length; i++) {
        const vector = vectors[choices[i]] as BigIntVector | NumberVector | undefined;
        values[i] = vector === undefined ? 0n : BigInt(vector.values[i]);
      }
      return new BigIntVector(type, values, nulls);
    }
    default: {
      const values = new Array<Cell>(length);
      for (let i = 0; i < length; i++) {
        values[i] = choices[i] < 0 ? null : (vectors[choices[i]] as ObjectVector).values[i];
      }
      return new ObjectVector(type, values, nulls);
    }
  }
}

/** The value of the first branch whose condition holds; the last value is for all other rows. */
export function caseWhen(
  conditions: readonly Vector[],
  values: readonly Vector[],
  length: number,
  type: DataType,
): Vector {
  const choices = new Int32Array(length).fill(values.length > conditions.length ? conditions.length : -1);
  for (let c = conditions.length - 1; c >= 0; c--) {
    const { values: truth, nulls } = conditions[c] as BooleanVector;
    for (let i = 0; i < length; i++) {
      if (truth[i] === 1 && (nulls === null || nulls[i] === 0)) {
        choices[i] = c;
      }
    }
  }
  return choose(choices, values, type);
}

/** The first value of every row that is not NULL. */
export function coalesce(vectors: readonly Vector[], length: number, type: DataType): Vector {
  if (vectors[0].nulls === null) {
    return vectors[0];
  }
  const choices = new Int32Array(length).fill(-1);
  for (let v = vectors.length - 1; v >= 0; v--) {
    const nulls: Nulls = vectors[v].nulls;
    for (let i = 0; i < length; i++) {
      if (nulls === null || nulls[i] === 0) {
        choices[i] = v;
      }
    }
  }
  return choose(choices, vectors, type);
}

const REGEX_CHARS = /[\\^$.*+?()[\]{}|/]/g;

/** Turns a LIKE pattern into a test. */
export function likeMatcher(
  pattern: string,
  escape = '\\',
  ignoreCase = false,
): (text: string) => boolean {
  if (ignoreCase) {
    const test = likeMatcher(pattern.toLowerCase(), escape);
    return (text) => test(text.toLowerCase());
  }
  let source = '';
  let literal = '';
  let isPlain = true;
  for (let i = 0; i < pattern.length; i++) {
    let char = pattern[i];
    if (char === escape) {
      const next = pattern[i + 1];
      if (next === undefined) {
        throw new SqlError(`The LIKE pattern '${pattern}' ends with its escape character`);
      }
      if (next !== '_' && next !== '%' && next !== escape) {
        throw new SqlError(
          `The LIKE pattern '${pattern}' has an escape character before '${next}'`,
        );
      }
      i++;
      char = next;
    } else if (char === '%') {
      source += '[^]*';
      isPlain = false;
      continue;
    } else if (char === '_') {
      source += '[^]';
      isPlain = false;
      continue;
    }
    literal += char;
    source += char.replace(REGEX_CHARS, '\\$&');
  }
  if (isPlain) {
    return (text) => text === literal;
  }
  if (escape === '\\' && !pattern.includes('\\') && !pattern.includes('_')) {
    const inner = pattern.slice(1, -1);
    if (literal === pattern.slice(0, -1)) {
      return (text) => text.startsWith(literal);
    }
    if (literal === pattern.slice(1)) {
      return (text) => text.endsWith(literal);
    }
    if (literal === inner) {
      return (text) => text.includes(literal);
    }
  }
  const regex = new RegExp(`^(?:${source})$`, 'u');
  return (text) => regex.test(text);
}

/** Runs a test on every text, remembering results while values repeat. */
export function testTexts(vector: Vector, test: (text: string) => boolean): Vector {
  const { values, nulls, length } = vector as StringVector;
  const result = new Uint8Array(length);
  const seen = new Map<string, boolean>();
  for (let i = 0; i < length; i++) {
    if (nulls !== null && nulls[i] === 1) {
      continue;
    }
    const text = values[i];
    let outcome = seen.get(text);
    if (outcome === undefined) {
      outcome = test(text);
      if (seen.size < 256) {
        seen.set(text, outcome);
      }
    }
    result[i] = outcome ? 1 : 0;
  }
  return booleanVector(result, nulls);
}

/** Whether a regular expression finds anything in a text. */
export function regexMatcher(pattern: string): (text: string) => boolean {
  const regex = new JavaRegex(pattern);
  return (text) => regex.test(text);
}

