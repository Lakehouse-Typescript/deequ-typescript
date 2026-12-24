import type { DataType } from '../types/data-type.ts';
import { type Cell, IntervalCell, MapCell } from '../vector/vector.ts';

/** Orders strings by their UTF-8 bytes, which is by code point, as Spark does. */
export function compareStrings(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x !== y) {
      const isSurrogate = x >= 0xd800 && x <= 0xdfff;
      if (isSurrogate !== (y >= 0xd800 && y <= 0xdfff) && x >= 0xd800 && y >= 0xd800) {
        return isSurrogate ? 1 : -1;
      }
      return x < y ? -1 : 1;
    }
  }
  return a.length < b.length ? -1 : 1;
}

/** Orders numbers with NaN above everything and -0 equal to 0. */
export function compareNumbers(a: number | bigint, b: number | bigint): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  if (a == b) {
    return 0;
  }
  const aIsNaN = a !== a;
  return aIsNaN === (b !== b) ? 0 : aIsNaN ? 1 : -1;
}

/** The order of two byte arrays, byte by byte without signs. */
export function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    if (a[i] !== b[i]) {
      return a[i] < b[i] ? -1 : 1;
    }
  }
  return Math.sign(a.length - b.length);
}

/** Orders two cells of the same type; NULL comes first. */
export function compareCells(a: Cell, b: Cell, type: DataType): number {
  if (a === null || b === null) {
    return a === b ? 0 : a === null ? -1 : 1;
  }
  switch (type.name) {
    case 'string':
      return compareStrings(a as string, b as string);
    case 'boolean':
      return Number(a) - Number(b);
    case 'binary':
      return compareBytes(a as Uint8Array, b as Uint8Array);
    case 'array': {
      const [x, y] = [a as readonly Cell[], b as readonly Cell[]];
      for (let i = 0; i < Math.min(x.length, y.length); i++) {
        const order = compareCells(x[i], y[i], type.element);
        if (order !== 0) {
          return order;
        }
      }
      return Math.sign(x.length - y.length);
    }
    case 'struct': {
      const [x, y] = [a as readonly Cell[], b as readonly Cell[]];
      for (const [i, field] of type.fields.entries()) {
        const order = compareCells(x[i], y[i], field.type);
        if (order !== 0) {
          return order;
        }
      }
      return 0;
    }
    case 'map': {
      const [x, y] = [a as MapCell, b as MapCell];
      for (let i = 0; i < Math.min(x.keys.length, y.keys.length); i++) {
        const order =
          compareCells(x.keys[i], y.keys[i], type.key) ||
          compareCells(x.values[i], y.values[i], type.value);
        if (order !== 0) {
          return order;
        }
      }
      return Math.sign(x.keys.length - y.keys.length);
    }
    case 'interval':
      return compareNumbers(intervalSize(a as IntervalCell), intervalSize(b as IntervalCell));
    default:
      return compareNumbers(a as number | bigint, b as number | bigint);
  }
}

function intervalSize(value: IntervalCell): bigint {
  return BigInt(value.months) * 2_629_746_000_000n + BigInt(value.days) * 86_400_000_000n +
    value.microseconds;
}

/**
 * A primitive that is the same for equal cells, for use as a Map or Set key. Numbers of every
 * kind, strings and booleans are their own keys.
 */
export function cellKey(cell: Cell): string | number | bigint | boolean | null {
  if (typeof cell === 'object' && cell !== null) {
    return nestedKey(cell);
  }
  return cell;
}

function nestedKey(cell: Cell): string {
  if (cell === null) {
    return 'n';
  }
  switch (typeof cell) {
    case 'string':
      return `s${cell.length}:${cell}`;
    case 'number':
      return `d${cell === 0 ? 0 : cell};`;
    case 'bigint':
      return `d${cell};`;
    case 'boolean':
      return cell ? 't' : 'f';
  }
  if (cell instanceof Uint8Array) {
    let text = `b${cell.length}:`;
    for (const byte of cell) {
      text += String.fromCharCode(byte);
    }
    return text;
  }
  if (cell instanceof MapCell) {
    return `m${cell.keys.length}{${cell.keys.map(nestedKey).join('')}|${cell.values.map(nestedKey).join('')}}`;
  }
  if (cell instanceof IntervalCell) {
    return `i${cell.months},${cell.days},${cell.microseconds};`;
  }
  return `a${cell.length}[${cell.map(nestedKey).join('')}]`;
}
