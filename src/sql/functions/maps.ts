import { SqlError } from '../../errors.ts';
import {
  arrayOf,
  type ArrayType,
  BOOLEAN,
  type DataType,
  mapOf,
  type MapType,
  NULL,
  sqlTypeName,
  STRING,
  structOf,
} from '../../types/data-type.ts';
import type { Cell, MapCell } from '../../vector/vector.ts';
import { containsMap } from '../aggregates.ts';
import { widerCommonTypeWithoutString } from '../coercion.ts';
import { castTo, constantValue, type Expression, RowExpression } from '../expression.ts';
import { JavaRegex } from '../java-regex.ts';
import { nameOf } from './collection.ts';
import { unify } from './conditional.ts';
import { checkOrderable, equality, mapMaker } from './elements.ts';
import { FunctionLibrary, implicitCasts } from './library.ts';
import { splitText } from './regex.ts';
import { remember } from './remember.ts';

/** Functions for maps and structs. */
const library = new FunctionLibrary();
export { library as mapFunctions };

type Cells = readonly Cell[];

const MANY = Number.POSITIVE_INFINITY;

/** Fails for types that cannot be the key of a map. */
export function checkKey(type: DataType): void {
  if (containsMap(type)) {
    throw new SqlError(`A map key cannot be ${sqlTypeName(type)}`);
  }
}

library.define('map', {
  arity: [0, MANY],
  build: (given, context) => {
    if (given.length % 2 !== 0) {
      throw new SqlError('map takes a value for each key');
    }
    const keys = unify('map', given.filter((_, i) => i % 2 === 0), context);
    const values = unify('map', given.filter((_, i) => i % 2 === 1), context);
    const type = mapOf(keys[0]?.type ?? NULL, values[0]?.type ?? NULL);
    checkKey(type.key);
    const make = mapMaker(type.key);
    const count = keys.length;
    return new RowExpression(
      'map',
      [...keys, ...values],
      type,
      (...cells: Cell[]) => make(cells.slice(0, count), cells.slice(count)),
      { acceptsNull: true },
    );
  },
});

library.define('map_from_arrays', {
  arity: [2, 2],
  build: (given, { zone }) => {
    const args = implicitCasts('map_from_arrays', given, ['array', 'array'], zone);
    const [key, value] = args.map((arg) => (arg.type as ArrayType).element);
    checkKey(key);
    return new RowExpression('map_from_arrays', args, mapOf(key, value), mapMaker(key));
  },
});

library.define('map_from_entries', {
  arity: [1, 1],
  build: ([entries]) => {
    const pair = entries.type.name === 'array' ? entries.type.element : undefined;
    if (pair?.name !== 'struct' || pair.fields.length !== 2) {
      throw new SqlError(
        `map_from_entries takes an array of pairs, not ${sqlTypeName(entries.type)}`,
      );
    }
    const [key, value] = pair.fields.map((field) => field.type);
    checkKey(key);
    const make = mapMaker(key);
    return new RowExpression(
      'map_from_entries',
      [entries],
      mapOf(key, value),
      (pairs: readonly (Cells | null)[]) =>
        pairs.includes(null)
          ? null
          : make((pairs as Cells[]).map((p) => p[0]), (pairs as Cells[]).map((p) => p[1])),
    );
  },
});

library.define('map_concat', {
  arity: [0, MANY],
  build: (given, context) => {
    const other = given.find((arg) => arg.type.name !== 'map');
    if (other) {
      throw new SqlError(`map_concat cannot take a value of type ${sqlTypeName(other.type)}`);
    }
    const args = unify('map_concat', given, context);
    const type = (args[0]?.type ?? mapOf(STRING, STRING)) as MapType;
    checkKey(type.key);
    const make = mapMaker(type.key);
    return new RowExpression('map_concat', args, type, (...maps: MapCell[]) =>
      make(maps.flatMap((map) => map.keys), maps.flatMap((map) => map.values)),
    );
  },
});

library.scalar(
  'map_keys',
  ['map'],
  ([type]) => arrayOf((type as MapType).key),
  (map: MapCell) => map.keys,
);

library.scalar(
  'map_values',
  ['map'],
  ([type]) => arrayOf((type as MapType).value),
  (map: MapCell) => map.values,
);

library.scalar(
  'map_entries',
  ['map'],
  ([type]) => {
    const { key, value } = type as MapType;
    return arrayOf(
      structOf([
        { name: 'key', type: key, nullable: false },
        { name: 'value', type: value, nullable: true },
      ]),
    );
  },
  ({ keys, values }: MapCell) => keys.map((key, i) => [key, values[i]]),
);

library.define('map_contains_key', {
  arity: [2, 2],
  build: ([map, key], { zone }) => {
    const { type } = map;
    const common =
      type.name === 'map' && key.type.name !== 'null'
        ? widerCommonTypeWithoutString([type.key, key.type])
        : undefined;
    if (type.name !== 'map' || !common) {
      throw new SqlError(
        `map_contains_key cannot use ${sqlTypeName(type)} with ${sqlTypeName(key.type)}`,
      );
    }
    checkOrderable('map_contains_key', common);
    const equal = equality(common);
    return new RowExpression(
      'map_contains_key',
      [castTo(map, mapOf(common, type.value), zone), castTo(key, common, zone)],
      BOOLEAN,
      ({ keys }: MapCell, wanted: Cell) => keys.some((cell) => equal(cell, wanted)),
    );
  },
});

library.scalarFor(
  'str_to_map',
  [{ exactly: STRING }, { exactly: STRING }, { exactly: STRING }],
  mapOf(STRING, STRING),
  () => {
    const split = remember((source) => {
      const regex = new JavaRegex(source);
      return (text: string, limit: number) => splitText(text, source, regex, limit);
    });
    const make = mapMaker(STRING);
    return (text: string, pairs = ',', between = ':') => {
      const entries = split(pairs)(text, -1).map((entry) => split(between)(entry, 2));
      return make(entries.map(([key]) => key), entries.map(([, value]) => value ?? null));
    };
  },
  { optional: 2 },
);

function structWith(names: readonly string[], values: readonly Expression[]): Expression {
  const fields = values.map(({ type }, i) => ({ name: names[i], type, nullable: true }));
  const type = structOf(fields);
  return new RowExpression(sqlTypeName(type), values, type, (...cells: Cell[]) => cells, {
    acceptsNull: true,
  });
}

library.define('struct', {
  arity: [0, MANY],
  special: ({ args }, context) =>
    structWith(
      args.map((arg, i) => nameOf(arg) ?? `col${i + 1}`),
      args.map((arg) => context.bind(arg)),
    ),
});

library.define('named_struct', {
  arity: [0, MANY],
  build: (args) => {
    if (args.length % 2 !== 0) {
      throw new SqlError('named_struct takes a value for each name');
    }
    const names = args
      .filter((_, i) => i % 2 === 0)
      .map((name) => {
        const text = name.foldable && name.type.name === 'string' ? constantValue(name) : null;
        if (text === null) {
          throw new SqlError('The names in named_struct must be constant strings');
        }
        return text as string;
      });
    return structWith(names, args.filter((_, i) => i % 2 === 1));
  },
});
