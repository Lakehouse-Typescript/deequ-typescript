import { SqlError } from '../../errors.ts';
import {
  BINARY,
  BOOLEAN,
  BYTE,
  type DataType,
  DATE,
  decimal,
  DOUBLE,
  FLOAT,
  INTEGER,
  LONG,
  NULL,
  SHORT,
  sqlTypeName,
  STRING,
  TIMESTAMP,
} from '../../types/data-type.ts';
import { wideCell } from '../../vector/vector.ts';
import { canCast } from '../cast.ts';
import {
  castTo,
  type Expression,
  Literal,
  RowExpression,
  VolatileExpression,
} from '../expression.ts';
import { FunctionLibrary, implicitCast } from './library.ts';

/** Casts that are written as calls, checks that fail, and facts about the engine. */
const library = new FunctionLibrary();
export { library as miscFunctions };

const CASTS: readonly (readonly [string, DataType])[] = [
  ['boolean', BOOLEAN],
  ['tinyint', BYTE],
  ['smallint', SHORT],
  ['int', INTEGER],
  ['bigint', LONG],
  ['float', FLOAT],
  ['double', DOUBLE],
  ['decimal', decimal(10, 0)],
  ['date', DATE],
  ['timestamp', TIMESTAMP],
  ['string', STRING],
  ['binary', BINARY],
];

for (const [name, type] of CASTS) {
  library.define(name, {
    arity: [1, 1],
    build: ([value], { zone }) => {
      if (!canCast(value.type, type)) {
        throw new SqlError(`Cannot cast ${sqlTypeName(value.type)} to ${sqlTypeName(type)}`);
      }
      return castTo(value, type, zone);
    },
  });
}

/** The values of functions that do not depend on anything here. There is one partition. */
const CONSTANTS: readonly (readonly [string, DataType, string | number])[] = [
  ['version', STRING, '3.5.8'],
  ['current_user', STRING, ''],
  ['user', STRING, ''],
  ['current_catalog', STRING, 'spark_catalog'],
  ['current_database', STRING, 'default'],
  ['current_schema', STRING, 'default'],
  ['spark_partition_id', INTEGER, 0],
  ['input_file_name', STRING, ''],
  ['input_file_block_start', LONG, -1],
  ['input_file_block_length', LONG, -1],
];

for (const [name, type, value] of CONSTANTS) {
  library.define(name, { arity: [0, 0], build: () => new Literal(type, value) });
}

library.define('monotonically_increasing_id', {
  arity: [0, 0],
  build: () =>
    new VolatileExpression('monotonically_increasing_id', [], LONG, () => {
      let next = 0;
      return () => next++;
    }),
});

library.define('uuid', {
  arity: [0, 0],
  build: () => new VolatileExpression('uuid', [], STRING, () => randomUuid),
});

/** A random UUID of version 4. */
function randomUuid(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (place) => {
    const digit = Math.floor(Math.random() * 16);
    return (place === 'x' ? digit : (digit & 3) | 8).toString(16);
  });
}

function fail(message: string | null): never {
  throw new SqlError(message ?? 'raise_error was called with NULL');
}

library.scalar('raise_error', [STRING], NULL, fail, { acceptsNull: true });

library.define('assert_true', {
  arity: [1, 2],
  build: ([condition, message], { zone }) => {
    const args: Expression[] = [implicitCast('assert_true', condition, BOOLEAN, 0, zone)];
    if (condition.type.name !== 'boolean' && condition.type.name !== 'null') {
      throw new SqlError(`assert_true takes a condition, not ${sqlTypeName(condition.type)}`);
    }
    if (message) {
      args.push(implicitCast('assert_true', message, STRING, 1, zone));
    }
    return new RowExpression(
      'assert_true',
      args,
      NULL,
      (holds: boolean | null, text: string | null = 'The condition of assert_true is not true') =>
        holds === true ? null : fail(text),
      { acceptsNull: true },
    );
  },
});

/** The number of bits in a bitmap that covers one bucket of numbers. */
const BITMAP_BITS = 32_768n;

library.scalar('bitmap_bucket_number', [LONG], LONG, (value: number | bigint) => {
  const number = BigInt(value);
  return wideCell(number > 0n ? 1n + (number - 1n) / BITMAP_BITS : number / BITMAP_BITS);
});

library.scalar('bitmap_bit_position', [LONG], LONG, (value: number | bigint) => {
  const number = BigInt(value);
  return Number(number > 0n ? (number - 1n) % BITMAP_BITS : -number % BITMAP_BITS);
});

library.scalar('bitmap_count', [{ exactly: BINARY }], LONG, (bytes: Uint8Array) => {
  let count = 0;
  for (const byte of bytes) {
    for (let rest = byte; rest !== 0; rest &= rest - 1) {
      count++;
    }
  }
  return count;
});
