import { XorShiftRandom } from '../../data/random.ts';
import { SqlError } from '../../errors.ts';
import {
  arrayOf,
  type ArrayType,
  BOOLEAN,
  type DataType,
  INTEGER,
  isIntegral,
  LONG,
  type MapType,
  mapOf,
  sqlTypeName,
  STRING,
  structOf,
} from '../../types/data-type.ts';
import type { Cell, MapCell } from '../../vector/vector.ts';
import type { Expr } from '../ast.ts';
import type { Expected } from '../coercion.ts';
import { tightestCommonType, widerCommonTypeWithoutString } from '../coercion.ts';
import { compareCells } from '../compare.ts';
import type { TimeZone } from '../datetime.ts';
import {
  castTo,
  type Expression,
  Literal,
  RowExpression,
  VolatileExpression,
} from '../expression.ts';
import { unify } from './conditional.ts';
import { checkOrderable, equality, setKey } from './elements.ts';
import { FunctionLibrary, implicitCast, implicitCasts } from './library.ts';
import { checkArrayLength, joinArrays, joinTexts } from './limits.ts';

/** Functions for arrays. */
const library = new FunctionLibrary();
export { library as collectionFunctions };

type Cells = readonly Cell[];
type Finder = (a: DataType, b: DataType) => DataType | undefined;

const widerWithoutString: Finder = (a, b) => widerCommonTypeWithoutString([a, b]);

function elementOf(type: DataType): DataType {
  return (type as ArrayType).element;
}

function wrongType(name: string, type: DataType): SqlError {
  return new SqlError(`${name} cannot take a value of type ${sqlTypeName(type)}`);
}

library.define('array', {
  arity: [0, Number.POSITIVE_INFINITY],
  build: (given, context) => {
    const args = unify('array', given, context);
    const type = arrayOf(args[0]?.type ?? { name: 'null' });
    return new RowExpression('array', args, type, (...cells: Cell[]) => cells, {
      acceptsNull: true,
    });
  },
});

for (const [names, ofNull] of [
  [['size', 'cardinality'], -1],
  [['array_size'], null],
] as const) {
  const accepted: Expected = ofNull === null ? 'array' : { exactly: ['array', 'map'] };
  library.scalar(
    names,
    [accepted],
    INTEGER,
    (cell: Cells | MapCell | null) => {
      if (cell === null) {
        return ofNull;
      }
      return Array.isArray(cell) ? cell.length : (cell as MapCell).keys.length;
    },
    { acceptsNull: true },
  );
}

/** Brings an array and a value for its elements to a common type. */
function withElement(
  name: string,
  array: Expression,
  value: Expression,
  zone: TimeZone,
  find: Finder = tightestCommonType,
): [Expression, Expression] {
  if (array.type.name !== 'array') {
    throw wrongType(name, array.type);
  }
  const element = find(array.type.element, value.type);
  if (!element) {
    throw new SqlError(
      `${name} cannot use ${sqlTypeName(value.type)} with ${sqlTypeName(array.type)}`,
    );
  }
  return [castTo(array, arrayOf(element), zone), castTo(value, element, zone)];
}

function withKnownElement(
  name: string,
  array: Expression,
  value: Expression,
  zone: TimeZone,
  find?: Finder,
): [Expression, Expression] {
  if (value.type.name === 'null' && find) {
    throw wrongType(name, value.type);
  }
  const args = withElement(name, array, value, zone, find);
  checkOrderable(name, args[1].type);
  return args;
}

library.define('array_contains', {
  arity: [2, 2],
  build: ([array, value], { zone }) => {
    const args = withKnownElement('array_contains', array, value, zone, widerWithoutString);
    const equal = equality(args[1].type);
    return new RowExpression('array_contains', args, BOOLEAN, (cells: Cells, wanted: Cell) =>
      cells.some((cell) => cell !== null && equal(cell, wanted))
        ? true
        : cells.includes(null)
          ? null
          : false,
    );
  },
});

library.define('array_position', {
  arity: [2, 2],
  build: ([array, value], { zone }) => {
    const args = withKnownElement('array_position', array, value, zone);
    const equal = equality(args[1].type);
    return new RowExpression(
      'array_position',
      args,
      LONG,
      (cells: Cells, wanted: Cell) =>
        cells.findIndex((cell) => cell !== null && equal(cell, wanted)) + 1,
    );
  },
});

library.define('array_remove', {
  arity: [2, 2],
  build: ([array, value], { zone }) => {
    const args = withKnownElement('array_remove', array, value, zone);
    const equal = equality(args[1].type);
    return new RowExpression('array_remove', args, args[0].type, (cells: Cells, wanted: Cell) =>
      cells.filter((cell) => cell === null || !equal(cell, wanted)),
    );
  },
});

for (const [name, join] of [
  ['array_append', (cells: Cells, value: Cell) => [...cells, value]],
  ['array_prepend', (cells: Cells, value: Cell) => [value, ...cells]],
] as const) {
  library.define(name, {
    arity: [2, 2],
    build: ([array, value], { zone }) => {
      const args = withElement(name, array, value, zone);
      return new RowExpression(
        name,
        args,
        args[0].type,
        (cells: Cells | null, cell: Cell) => cells && join(cells, cell),
        { acceptsNull: true },
      );
    },
  });
}

function isShortIntegral(type: DataType): boolean {
  return isIntegral(type) && type.name !== 'long';
}

library.define('array_insert', {
  arity: [3, 3],
  build: ([array, position, value], { zone }) => {
    if (!isShortIntegral(position.type)) {
      throw wrongType('The position of array_insert', position.type);
    }
    const [cells, cell] = withElement('array_insert', array, value, zone);
    return new RowExpression(
      'array_insert',
      [cells, castTo(position, INTEGER, zone), cell],
      cells.type,
      insertAt,
      { acceptsNull: true },
    );
  },
});

/** Puts a value at a position, counted from 1 or from -1 at the end, with NULLs in any gap. */
function insertAt(cells: Cells | null, position: number | null, value: Cell): Cells | null {
  if (cells === null || position === null) {
    return null;
  }
  if (position === 0) {
    throw new SqlError('The position in array_insert starts at 1, or at -1 from the end');
  }
  const { length } = cells;
  const index = position > 0 ? position - 1 : length + position + 1;
  checkArrayLength('array_insert', Math.max(length + 1, Math.abs(position)));
  if (index > length) {
    return [...cells, ...new Array<Cell>(index - length).fill(null), value];
  }
  if (index < 0) {
    return [value, ...new Array<Cell>(-index).fill(null), ...cells];
  }
  return [...cells.slice(0, index), value, ...cells.slice(index)];
}

library.scalar('array_compact', ['array'], ([type]) => type, (cells: Cells) =>
  cells.filter((cell) => cell !== null),
);

library.scalar(
  'array_repeat',
  ['any', { exactly: INTEGER }],
  ([type]) => arrayOf(type),
  (value: Cell, count: number | null) => {
    if (count === null) {
      return null;
    }
    checkArrayLength('array_repeat', count);
    return new Array<Cell>(Math.max(count, 0)).fill(value);
  },
  { acceptsNull: true },
);

library.define('array_distinct', {
  arity: [1, 1],
  build: (given, { zone }) => {
    const [array] = implicitCasts('array_distinct', given, ['array'], zone);
    const element = elementOf(array.type);
    checkOrderable('array_distinct', element);
    const keyOf = setKey(element);
    return new RowExpression('array_distinct', [array], array.type, (cells: Cells) =>
      distinct(cells, keyOf),
    );
  },
});

type KeyOf = ReturnType<typeof setKey>;

function distinct(cells: Cells, keyOf: KeyOf, known: ReadonlySet<unknown> = new Set()): Cells {
  const seen = new Set(known);
  return cells.filter((cell) => {
    const { size } = seen;
    return seen.add(keyOf(cell)).size > size;
  });
}

/** Brings two arrays to a common type. */
function twoArrays(
  name: string,
  [left, right]: readonly Expression[],
  zone: TimeZone,
): [Expression, Expression] {
  if (left.type.name !== 'array' || right.type.name !== 'array') {
    throw wrongType(name, (left.type.name === 'array' ? right : left).type);
  }
  const element = tightestCommonType(left.type.element, right.type.element);
  if (!element) {
    throw new SqlError(
      `${name} cannot use ${sqlTypeName(left.type)} with ${sqlTypeName(right.type)}`,
    );
  }
  checkOrderable(name, element);
  const type = arrayOf(element);
  return [castTo(left, type, zone), castTo(right, type, zone)];
}

for (const [name, combine] of [
  ['array_union', (a: Cells, b: Cells, keyOf: KeyOf) => distinct([...a, ...b], keyOf)],
  ['array_except', (a: Cells, b: Cells, keyOf: KeyOf) => distinct(a, keyOf, new Set(b.map(keyOf)))],
  [
    'array_intersect',
    (a: Cells, b: Cells, keyOf: KeyOf) => {
      const known = new Set(b.map(keyOf));
      return distinct(a, keyOf).filter((cell) => known.has(keyOf(cell)));
    },
  ],
] as const) {
  library.define(name, {
    arity: [2, 2],
    build: (given, { zone }) => {
      const args = twoArrays(name, given, zone);
      const { type } = args[0];
      const keyOf = setKey(elementOf(type));
      return new RowExpression(name, args, type, (a: Cells, b: Cells) => combine(a, b, keyOf));
    },
  });
}

library.define('arrays_overlap', {
  arity: [2, 2],
  build: (given, { zone }) => {
    const args = twoArrays('arrays_overlap', given, zone);
    const keyOf = setKey(elementOf(args[0].type));
    return new RowExpression('arrays_overlap', args, BOOLEAN, (a: Cells, b: Cells) => {
      if (a.length === 0 || b.length === 0) {
        return false;
      }
      const known = new Set(b.map(keyOf));
      return a.some((cell) => cell !== null && known.has(keyOf(cell)))
        ? true
        : a.includes(null) || b.includes(null)
          ? null
          : false;
    });
  },
});

library.define('array_join', {
  arity: [2, 3],
  build: ([array, ...texts], { zone }) => {
    const args = [
      implicitCast('array_join', array, arrayOf(STRING), 0, zone),
      ...texts.map((text, i) =>
        implicitCast('array_join', text, { exactly: STRING }, i + 1, zone),
      ),
    ];
    return new RowExpression(
      'array_join',
      args,
      STRING,
      (cells: readonly (string | null)[], delimiter: string, ofNull?: string) =>
        joinTexts(
          'array_join',
          ofNull === undefined
            ? cells.filter((cell) => cell !== null)
            : cells.map((cell) => cell ?? ofNull),
          delimiter,
        ),
    );
  },
});

for (const [name, sign] of [
  ['array_min', -1],
  ['array_max', 1],
] as const) {
  library.define(name, {
    arity: [1, 1],
    build: (given, { zone }) => {
      const [array] = implicitCasts(name, given, ['array'], zone);
      const type = elementOf(array.type);
      checkOrderable(name, type);
      return new RowExpression(name, [array], type, (cells: Cells) => {
        let best: Cell = null;
        for (const cell of cells) {
          if (cell !== null && (best === null || compareCells(cell, best, type) * sign > 0)) {
            best = cell;
          }
        }
        return best;
      });
    },
  });
}

library.define('sort_array', {
  arity: [1, 2],
  build: ([given, ascending], { zone }) => {
    const array = implicitCast('sort_array', given, 'array', 0, zone);
    const element = elementOf(array.type);
    checkOrderable('sort_array', element);
    const order = ascending ?? new Literal(BOOLEAN, true, true);
    if (!(order instanceof Literal && order.isWritten && typeof order.value === 'boolean')) {
      throw new SqlError('The second argument of sort_array must be true or false');
    }
    const sign = order.value ? 1 : -1;
    return new RowExpression('sort_array', [array], array.type, (cells: Cells) =>
      cells.toSorted((a, b) => sign * compareCells(a, b, element)),
    );
  },
});

library.define('shuffle', {
  arity: [1, 1],
  build: (given, { zone }) => {
    const [array] = implicitCasts('shuffle', given, ['array'], zone);
    const seed = Math.floor(Math.random() * 2 ** 53);
    return new VolatileExpression('shuffle', [array], array.type, () => {
      const random = new XorShiftRandom(seed);
      return (cells: Cells) => shuffled(cells, random);
    });
  },
});

function shuffled(cells: Cells, random: XorShiftRandom): Cells {
  const result = [...cells];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(random.nextDouble() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

library.scalar(
  'slice',
  ['array', INTEGER, INTEGER],
  ([type]) => type,
  (cells: Cells, start: number, length: number) => {
    if (start === 0) {
      throw new SqlError('The start of a slice is at least 1, or at most -1 from the end');
    }
    if (length < 0) {
      throw new SqlError(`The length of a slice cannot be ${length}`);
    }
    const from = start < 0 ? start + cells.length : start - 1;
    return from < 0 ? [] : cells.slice(from, from + length);
  },
);

library.define('flatten', {
  arity: [1, 1],
  build: ([array]) => {
    const { type } = array;
    if (type.name !== 'array' || type.element.name !== 'array') {
      throw wrongType('flatten', type);
    }
    return new RowExpression(
      'flatten',
      [array],
      type.element,
      (cells: readonly (Cells | null)[]) =>
        cells.includes(null) ? null : joinArrays('flatten', cells as Cells[]),
    );
  },
});

library.define('get', {
  arity: [2, 2],
  build: ([array, index], { zone }) => {
    if (array.type.name !== 'array') {
      throw wrongType('get', array.type);
    }
    const at = implicitCast('get', index, { exactly: 'integral' }, 1, zone);
    return new RowExpression(
      'get',
      [array, castTo(at, INTEGER, zone)],
      array.type.element,
      (cells: Cells, position: number) => cells[position] ?? null,
    );
  },
});

library.define(['element_at', 'try_element_at'], {
  arity: [2, 2],
  build: ([collection, index], { zone }) => {
    const { type } = collection;
    if (type.name === 'map') {
      return mapValue(collection, type, index, zone);
    }
    if (type.name !== 'array') {
      throw wrongType('element_at', type);
    }
    if (!isShortIntegral(index.type)) {
      throw wrongType('The position of element_at', index.type);
    }
    return new RowExpression(
      'element_at',
      [collection, castTo(index, INTEGER, zone)],
      type.element,
      (cells: Cells, position: number) => {
        if (position === 0) {
          throw new SqlError('The position in element_at starts at 1, or at -1 from the end');
        }
        return cells.at(position > 0 ? position - 1 : position) ?? null;
      },
    );
  },
});

function mapValue(map: Expression, type: MapType, index: Expression, zone: TimeZone): Expression {
  const key = tightestCommonType(type.key, index.type);
  if (!key) {
    throw new SqlError(`A key of ${sqlTypeName(type)} cannot be ${sqlTypeName(index.type)}`);
  }
  const equal = equality(key);
  return new RowExpression(
    'element_at',
    [castTo(map, mapOf(key, type.value), zone), castTo(index, key, zone)],
    type.value,
    ({ keys, values }: MapCell, wanted: Cell) =>
      values[keys.findIndex((cell) => equal(cell, wanted))] ?? null,
  );
}

library.define('arrays_zip', {
  arity: [0, Number.POSITIVE_INFINITY],
  special: (call, context) => {
    const args = implicitCasts(
      'arrays_zip',
      call.args.map((arg) => context.bind(arg)),
      call.args.map((): Expected => 'array'),
      context.zone,
    );
    const fields = args.map((arg, i) => ({
      name: nameOf(call.args[i]) ?? String(i),
      type: elementOf(arg.type),
      nullable: true,
    }));
    const type = arrayOf(structOf(fields));
    return new RowExpression('arrays_zip', args, type, (...arrays: Cells[]) => {
      const length = Math.max(0, ...arrays.map((cells) => cells.length));
      return Array.from({ length }, (_, i) => arrays.map((cells) => cells[i] ?? null));
    });
  },
});

/** The name of a column, a field or an alias; other expressions have none. */
export function nameOf(expr: Expr): string | undefined {
  switch (expr.kind) {
    case 'column':
      return expr.parts.at(-1);
    case 'alias':
    case 'field':
      return expr.name;
    case 'subscript':
      return expr.index.kind === 'literal' && typeof expr.index.value === 'string'
        ? expr.index.value
        : undefined;
    default:
      return undefined;
  }
}
