import { DeequError } from '../errors.ts';
import { type DataType, isNumeric as isNumericType, sparkClassName } from '../types/data-type.ts';
import type { Schema } from '../types/schema.ts';

/** Checks that an analyzer fits the columns of a dataset; throws when it does not. */
export type Precondition = (schema: Schema) => void;

/** Removes the backticks around a quoted column name. */
export function unquoted(column: string): string {
  return column.length > 1 && column.startsWith('`') && column.endsWith('`')
    ? column.slice(1, -1).replaceAll('``', '`')
    : column;
}

/** Writes a column name so that SQL reads it as one name. */
export function quoted(column: string): string {
  return `\`${unquoted(column).replaceAll('`', '``')}\``;
}

function typeOf(column: string, schema: Schema): DataType {
  const field = schema.field(unquoted(column));
  if (field === undefined) {
    throw noSuchColumn(column);
  }
  return field.type;
}

export function noSuchColumn(column: string): DeequError {
  return new DeequError('NO_SUCH_COLUMN', `Input data does not include column ${column}!`);
}

export function hasColumn(column: string): Precondition {
  return (schema) => {
    if (!schema.has(unquoted(column))) {
      throw noSuchColumn(column);
    }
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
    const type = schema.field(unquoted(column))?.type;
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

/** A condition on the parameters of an analyzer. */
export function parameter(isValid: boolean, message: string): Precondition {
  return () => {
    if (!isValid) {
      throw new DeequError('ILLEGAL_ANALYZER_PARAMETER', message);
    }
  };
}
