import { SqlError } from '../../errors.ts';
import {
  BOOLEAN,
  type DataType,
  DOUBLE,
  isFloating,
  sameType,
  sqlTypeName,
  STRING,
} from '../../types/data-type.ts';
import { type Cell, cellAt, constantVector, vectorOf } from '../../vector/vector.ts';
import { implicitType, widerCommonType, widerCommonTypeWithoutString } from '../coercion.ts';
import { compareCells } from '../compare.ts';
import { castTo, type Expression, Literal, VectorExpression } from '../expression.ts';
import { choice, firstValue } from '../lazy.ts';
import { caseWhen, isNull } from '../predicates.ts';
import { type FunctionContext, FunctionLibrary, implicitCast } from './library.ts';

const library = new FunctionLibrary();
export { library as conditionalFunctions };

const MANY = Number.POSITIVE_INFINITY;

/** Casts arguments to their common type. */
export function unify(
  name: string,
  args: readonly Expression[],
  context: FunctionContext,
  find: (types: readonly DataType[]) => DataType | undefined = widerCommonType,
): Expression[] {
  const types = args.map((arg) => arg.type);
  if (types.every((type) => sameType(type, types[0]))) {
    return [...args];
  }
  const type = find(types);
  if (!type) {
    const found = types.map(sqlTypeName).join(', ');
    throw new SqlError(`The arguments of ${name} have different types: ${found}`);
  }
  return args.map((arg) => castTo(arg, type, context.zone));
}

library.define(['coalesce', 'nvl', 'ifnull'], {
  arity: [1, MANY],
  build: (given, context) => firstValue(unify('coalesce', given, context)),
});

library.define('if', {
  arity: [3, 3],
  build: ([condition, yes, no], context) => {
    const [a, b] = unify('if', [yes, no], context);
    const test = implicitCast('if', condition, BOOLEAN, 0, context.zone);
    return choice('if', [test], [a, b], a.type);
  },
});

library.define('nvl2', {
  arity: [3, 3],
  build: ([value, yes, no], context) => {
    const [a, b] = unify('nvl2', [yes, no], context);
    const isGiven = new VectorExpression('isnotnull', [value], BOOLEAN, ([v]) => isNull(v, true));
    return choice('if', [isGiven], [a, b], a.type);
  },
});

library.define('nullif', {
  arity: [2, 2],
  build: ([left, right], context) => {
    const { type } = left;
    const equal = context.compare('=', left, right);
    return new VectorExpression('nullif', [equal, left], type, ([same, value], length) =>
      caseWhen([same], [constantVector(type, null, length), value], length, type),
    );
  },
});

library.define('equal_null', {
  arity: [2, 2],
  build: ([left, right], context) => context.compare('<=>', left, right),
});

for (const [name, negated] of [
  ['isnull', false],
  ['isnotnull', true],
] as const) {
  library.define(name, {
    arity: [1, 1],
    build: ([value]) =>
      new VectorExpression(name, [value], BOOLEAN, ([vector]) => isNull(vector, negated)),
  });
}

library.scalar('isnan', [[DOUBLE, { name: 'float' }]], BOOLEAN, (v) => v !== null && v !== v, {
  acceptsNull: true,
});

library.define('nanvl', {
  arity: [2, 2],
  build: ([left, right], context) => {
    const type = isFloating(left.type) && sameType(left.type, right.type) ? left.type : DOUBLE;
    const args = [left, right].map((arg, i) => implicitCast('nanvl', arg, type, i, context.zone));
    return new VectorExpression('nanvl', args, type, ([a, b], length) => {
      const cells = Array.from({ length }, (_, i) => {
        const cell = cellAt(a, i);
        return cell !== cell ? cellAt(b, i) : cell;
      });
      return vectorOf(type, cells);
    });
  },
});

for (const [name, sign] of [
  ['greatest', 1],
  ['least', -1],
] as const) {
  library.define(name, {
    arity: [2, MANY],
    build: (given, context) => {
      const args = unify(name, given, context, widerCommonTypeWithoutString);
      const { type } = args[0];
      return new VectorExpression(name, args, type, (vectors, length) =>
        vectorOf(
          type,
          Array.from({ length }, (_, i) => {
            let best: Cell = null;
            for (const vector of vectors) {
              const cell = cellAt(vector, i);
              if (cell !== null && (best === null || compareCells(cell, best, type) * sign > 0)) {
                best = cell;
              }
            }
            return best;
          }),
        ),
      );
    },
  });
}

library.define('typeof', {
  arity: [1, 1],
  build: ([value]) => new Literal(STRING, shownType(value.type)),
});

/** A type in lower case and without blanks, such as `map<string,int>`. */
function shownType(type: DataType): string {
  switch (type.name) {
    case 'array':
      return `array<${shownType(type.element)}>`;
    case 'map':
      return `map<${shownType(type.key)},${shownType(type.value)}>`;
    case 'struct':
      return `struct<${type.fields.map((f) => `${f.name}:${shownType(f.type)}`).join(',')}>`;
    default:
      return sqlTypeName(type).toLowerCase();
  }
}

library.define('concat', {
  arity: [0, MANY],
  build: (given, context) => {
    if (given.length === 0) {
      return new Literal(STRING, '');
    }
    const isArray = given.every((arg) => arg.type.name === 'array');
    if (isArray || given.every((arg) => arg.type.name === 'binary')) {
      const args = unify('concat', given, context);
      const { type } = args[0];
      return new VectorExpression('concat', args, type, (vectors, length) =>
        vectorOf(
          type,
          Array.from({ length }, (_, i) => {
            const cells = vectors.map((vector) => cellAt(vector, i));
            if (cells.includes(null)) {
              return null;
            }
            return type.name === 'array'
              ? (cells as Cell[][]).flat()
              : joinBytes(cells as Uint8Array[]);
          }),
        ),
      );
    }
    const args = given.map((arg, i) => {
      if (!implicitType(arg.type, STRING)) {
        throw new SqlError(`Argument ${i + 1} of concat cannot be ${sqlTypeName(arg.type)}`);
      }
      return castTo(arg, STRING, context.zone);
    });
    return new VectorExpression('concat', args, STRING, (vectors, length) =>
      vectorOf(
        STRING,
        Array.from({ length }, (_, i) => {
          let text = '';
          for (const vector of vectors) {
            const cell = cellAt(vector, i);
            if (cell === null) {
              return null;
            }
            text += cell as string;
          }
          return text;
        }),
      ),
    );
  },
});

function joinBytes(parts: readonly Uint8Array[]): Uint8Array {
  const joined = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    joined.set(part, at);
    at += part.length;
  }
  return joined;
}
