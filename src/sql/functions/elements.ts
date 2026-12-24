import { SqlError } from '../../errors.ts';
import { type DataType, isFloating, sqlTypeName } from '../../types/data-type.ts';
import { type Cell, MapCell } from '../../vector/vector.ts';
import { isOrderable } from '../aggregates.ts';
import { cellKey, compareCells } from '../compare.ts';

/** Java arrays, and with them Spark's, cannot be longer. */
export const MAX_LENGTH = 2_147_483_632;

type Key = ReturnType<typeof cellKey>;

/** Tells whether two values of a type are equal; NaN equals NaN and -0 equals 0. */
export function equality(type: DataType): (a: Cell, b: Cell) => boolean {
  switch (type.name) {
    case 'array':
    case 'map':
    case 'struct':
    case 'binary':
    case 'interval':
      return (a, b) => compareCells(a, b, type) === 0;
    case 'float':
    case 'double':
      return (a, b) => a === b || (a !== a && b !== b);
    default:
      return (a, b) => a === b;
  }
}

/** Gives values of a type a key for sets. Other than in comparisons, -0 is not the same as 0. */
export function setKey(type: DataType): (cell: Cell) => Key {
  return isFloating(type) ? (cell) => (Object.is(cell, -0) ? '-0' : (cell as number)) : cellKey;
}

export function checkOrderable(name: string, type: DataType): void {
  if (!isOrderable(type)) {
    throw new SqlError(`${name} cannot compare values of type ${sqlTypeName(type)}`);
  }
}

export function checkLength(length: number): void {
  if (length > MAX_LENGTH) {
    throw new SqlError(`An array cannot have ${length} elements`);
  }
}

/** Puts keys and values into maps, which can have neither NULL nor the same key twice. */
export function mapMaker(
  key: DataType,
): (keys: readonly Cell[], values: readonly Cell[]) => MapCell {
  const keyOf = setKey(key);
  return (keys, values) => {
    if (keys.length !== values.length) {
      throw new SqlError(`A map cannot have ${keys.length} keys and ${values.length} values`);
    }
    if (keys.includes(null)) {
      throw new SqlError('A map key cannot be NULL');
    }
    if (keys.length > 1 && new Set(keys.map(keyOf)).size < keys.length) {
      throw new SqlError('A map cannot have the same key twice');
    }
    return new MapCell(keys, values);
  };
}
