import { SqlError } from '../../errors.ts';
import {
  BINARY,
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
import { caseWhen, coalesce, isNull } from '../predicates.ts';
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
    throw new SqlError(`The arguments of ${name} have different types: ${types.map(sqlTypeName).join(', ')}`);
  }
  return args.map((arg) => castTo(arg, type, context.zone));
}

library.define(['coalesce', 'nvl', 'ifnull'], {
  arity: [1, MANY],
  build: (given, context) => {
    const args = unify('coalesce', given, context);
    const { type } = args[0];
    return new VectorExpression('coalesce', args, type, (v, length) => coalesce(v, length, type));
  },
});

library.define('if', {
  arity: [3, 3],
  build: ([condition, yes, no], context) => {
    const [a, b] = unify('if', [yes, no], context);
    const test = implicitCast('if', condition, BOOLEAN, 0, context.zone);
    return new VectorExpression('if', [test, a, b], a.type, ([t, x, y], length) =>
      caseWhen([t], [x, y], length, a.type),
    );
  },
});

library.define('nvl2', {
  arity: [3, 3],
  build: ([value, yes, no], context) => {
    const [a, b] = unify('nvl2', [yes, no], context);
    return new VectorExpression('nvl2', [value, a, b], a.type, ([v, x, y], length) =>
      caseWhen([isNull(v, true)], [x, y], length, a.type),
    );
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
  build: ([value]) => new Literal(STRING, sqlTypeName(value.type).toLowerCase()),
});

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

library.define('binary', {
  arity: [1, 1],
  build: ([value], context) => castTo(value, BINARY, context.zone),
});
