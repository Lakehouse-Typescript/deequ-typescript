import { fieldAt } from '../data/column-path.ts';
import { DeequError } from '../errors.ts';
import { type DataType, isNumeric as isNumericType, sparkClassName } from '../types/data-type.ts';
import type { Schema } from '../types/schema.ts';
import { similarName } from '../types/similar.ts';

export { quoted, unquoted } from '../sql/quote.ts';

/** Checks that an analyzer fits the columns of a dataset; throws when it does not. */
export type Precondition = (schema: Schema) => void;

function typeOf(column: string, schema: Schema): DataType {
  const field = fieldAt(schema, column);
  if (field === undefined) {
    throw noSuchColumn(column, schema);
  }
  return field.type;
}

export function noSuchColumn(column: string, schema: Schema): DeequError {
  const message = `Input data does not include column ${column}!`;
  const similar = similarName(column, schema.names);
  return new DeequError(
    'NO_SUCH_COLUMN',
    similar === undefined ? message : `${message} Did you mean ${similar}?`,
  );
}

export function hasColumn(column: string): Precondition {
  return (schema) => {
    typeOf(column, schema);
  };
}

export function isNumeric(column: string): Precondition {
  return (schema) => {
    const type = typeOf(column, schema);
    if (!isNumericType(type)) {
      throw new DeequError(
        'WRONG_COLUMN_TYPE',
        `Expected type of column ${column} to be one of (ByteType,ShortType,IntegerType,LongType,` +
          `FloatType,DoubleType,DecimalType), but found ${sparkClassName(type)} instead!`,
      );
    }
  };
}

export function isString(column: string): Precondition {
  return (schema) => {
    const type = typeOf(column, schema);
    if (type.name !== 'string') {
      throw new DeequError(
        'WRONG_COLUMN_TYPE',
        `Expected type of column ${column} to be StringType, ` +
          `but found ${sparkClassName(type)} instead!`,
      );
    }
  };
}

export function isNotNested(column: string): Precondition {
  return (schema) => {
    const type = fieldAt(schema, column)?.type;
    if (type?.name === 'struct' || type?.name === 'map' || type?.name === 'array') {
      throw new DeequError(
        'WRONG_COLUMN_TYPE',
        `Unsupported nested column type of column ${column}: ${sparkClassName(type)}!`,
      );
    }
  };
}

export function atLeastOne(columns: readonly string[]): Precondition {
  return () => {
    if (columns.length === 0) {
      throw new DeequError('NO_COLUMNS_SPECIFIED', 'At least one column needs to be specified!');
    }
  };
}

export function exactlyNColumns(columns: readonly string[], n: number): Precondition {
  return () => {
    if (columns.length !== n) {
      throw new DeequError(
        'NUMBER_OF_SPECIFIED_COLUMNS',
        `${n} columns have to be specified! Currently, columns contains only ` +
          `${columns.length} column(s): ${columns.join(',')}!`,
      );
    }
  };
}

/** Checks that a parameter is a whole number of at least 1. */
export function isCount(name: string, value: number): Precondition {
  return parameter(
    Number.isSafeInteger(value) && value >= 1,
    `${name} must be a whole number of at least 1. Currently, the value is: ${value}!`,
  );
}

/** A condition on the parameters of an analyzer. */
export function parameter(isValid: boolean, message: string): Precondition {
  return () => {
    if (!isValid) {
      throw new DeequError('ILLEGAL_ANALYZER_PARAMETER', message);
    }
  };
}
