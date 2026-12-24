import type { DataType } from '../types/data-type.ts';
import {
  BigIntVector,
  BooleanVector,
  type Cell,
  kindOf,
  type Nulls,
  NumberVector,
  ObjectVector,
  StringVector,
  type Vector,
} from './vector.ts';

/** Joins vectors of one type end to end. */
export function concatVectors(type: DataType, vectors: readonly Vector[]): Vector {
  if (vectors.length === 1) {
    return vectors[0];
  }
  const length = vectors.reduce((sum, vector) => sum + vector.length, 0);
  const nulls = concatNulls(vectors, length);
  let at = 0;
  switch (kindOf(type)) {
    case 'number': {
      if (vectors.some((vector) => vector.kind === 'bigint')) {
        const values = new Array<bigint>(length);
        for (const vector of vectors as readonly (NumberVector | BigIntVector)[]) {
          for (let i = 0; i < vector.length; i++) {
            values[at++] = BigInt(vector.values[i]);
          }
        }
        return new BigIntVector(type, values, nulls);
      }
      const values = new Float64Array(length);
      for (const vector of vectors as readonly NumberVector[]) {
        values.set(vector.values, at);
        at += vector.length;
      }
      return new NumberVector(type, values, nulls);
    }
    case 'boolean': {
      const values = new Uint8Array(length);
      for (const vector of vectors as readonly BooleanVector[]) {
        values.set(vector.values, at);
        at += vector.length;
      }
      return new BooleanVector(type, values, nulls);
    }
    case 'string':
      return new StringVector(
        type,
        concatArrays(vectors as readonly StringVector[], length),
        nulls,
      );
    default:
      return new ObjectVector(
        type,
        concatArrays<Cell>(vectors as readonly ObjectVector[], length),
        nulls,
      );
  }
}

function concatNulls(vectors: readonly Vector[], length: number): Nulls {
  if (vectors.every((vector) => vector.nulls === null)) {
    return null;
  }
  const nulls = new Uint8Array(length);
  let at = 0;
  for (const vector of vectors) {
    if (vector.nulls !== null) {
      nulls.set(vector.nulls, at);
    }
    at += vector.length;
  }
  return nulls;
}

function concatArrays<Value>(
  vectors: readonly { readonly values: readonly Value[] }[],
  length: number,
): Value[] {
  const joined = new Array<Value>(length);
  let at = 0;
  for (const { values } of vectors) {
    for (let i = 0; i < values.length; i++) {
      joined[at++] = values[i];
    }
  }
  return joined;
}
