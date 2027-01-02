import { DeequError } from '../errors.ts';
import {
  arrayOf,
  BOOLEAN,
  BYTE,
  DATE,
  decimal,
  DOUBLE,
  FLOAT,
  INTEGER,
  LONG,
  NULL,
  SHORT,
  STRING,
  structOf,
} from '../types/data-type.ts';
import { wideCell } from '../vector/vector.ts';
import {
  type Conversion,
  type LogicalType,
  valid,
  signed,
  integer,
  timestamp,
  fixedPoint,
  bytes,
} from './arrow-scalars.ts';
export { valid } from './arrow-scalars.ts';

export interface InputField {
  readonly name: string;
  readonly type: unknown;
  readonly nullable: boolean;
}

export function checkFields(fields: readonly InputField[]): void {
  valid(Array.isArray(fields), 'Expected Arrow schema fields');
  const names = new Set<string>();
  for (const field of fields) {
    valid(
      typeof field?.name === 'string' && typeof field.nullable === 'boolean',
      'Invalid Arrow field',
    );
    const name = field.name.toLowerCase();
    valid(!names.has(name), `Ambiguous Arrow column ${field.name}`);
    names.add(name);
  }
}

function convert(type: LogicalType, name: string): Conversion {
  switch (type) {
    case 'null':
      return {
        type: NULL,
        read() {
          throw new DeequError('INVALID_DATA', 'Expected NULL');
        },
      };
    case 'bool':
      return {
        type: BOOLEAN,
        read(value) {
          valid(typeof value === 'boolean', 'Expected a boolean');
          return value;
        },
      };
    case 'int8':
      return integer(BYTE, -128, 127);
    case 'uint8':
      return integer(SHORT, 0, 255);
    case 'int16':
      return integer(SHORT, -32768, 32767);
    case 'uint16':
      return integer(INTEGER, 0, 65535);
    case 'int32':
      return integer(INTEGER, -2147483648, 2147483647);
    case 'uint32':
      return integer(LONG, 0, 4294967295);
    case 'int64':
      return { type: LONG, read: (value) => wideCell(signed(value)) };
    case 'uint64':
      return {
        type: decimal(20, 0),
        read(value) {
          valid(
            typeof value === 'bigint' && value >= 0n && value < 2n ** 64n,
            'Expected an unsigned 64-bit bigint',
          );
          return wideCell(value);
        },
      };
    case 'float16':
    case 'float32':
    case 'float64':
      return {
        type: type === 'float64' ? DOUBLE : FLOAT,
        read(value) {
          valid(typeof value === 'number', 'Expected a floating point value');
          return value;
        },
      };
    case 'utf8':
    case 'largeUtf8':
    case 'utf8View':
      return {
        type: STRING,
        read(value) {
          valid(typeof value === 'string', 'Expected a string');
          return value;
        },
      };
    case 'binary':
    case 'binaryView':
    case 'largeBinary':
      return bytes();
    case 'date32':
      return integer(DATE, -2147483648, 2147483647);
    case 'date64':
      return {
        type: DATE,
        read(value) {
          const ms = signed(value);
          valid(ms % 86400000n === 0n, 'Expected a whole number of days');
          const days = Number(ms / 86400000n);
          valid(days >= -2147483648 && days <= 2147483647, 'Date outside the SQL range');
          return days;
        },
      };
  }
  if (typeof type === 'object' && type !== null) {
    switch (type.kind) {
      case 'decimal':
        return fixedPoint(type);
      case 'timestamp':
        return timestamp(type);
      case 'fixedSizeBinary':
        valid(
          Number.isSafeInteger(type.byteWidth) && type.byteWidth >= 0,
          'Invalid Arrow binary width',
        );
        return bytes(type.byteWidth);
      case 'runEndEncoded':
        valid(
          type.fields?.length === 2 &&
            ['int16', 'int32', 'int64'].includes(String(type.fields[0]?.type)),
          'Invalid Arrow run ends',
        );
        return arrowColumn(type.fields[1]);
      case 'list':
      case 'listView':
      case 'largeList':
      case 'largeListView':
      case 'fixedSizeList': {
        const item = arrowColumn(type.child);
        const size = type.kind === 'fixedSizeList' ? type.size : undefined;
        if (type.kind === 'fixedSizeList')
          valid(Number.isSafeInteger(type.size) && type.size >= 0, 'Invalid Arrow list size');
        return {
          type: arrayOf(item.type),
          read(value) {
            valid(
              Array.isArray(value) && (size === undefined || value.length === size),
              'Invalid Arrow list',
            );
            return Array.from(value, item.read);
          },
        };
      }
      case 'struct': {
        checkFields(type.fields);
        const fields = type.fields.map((field) => ({
          ...arrowColumn(field),
          name: field.name,
          nullable: field.nullable,
        }));
        return {
          type: structOf(fields.map(({ name, type, nullable }) => ({ name, type, nullable }))),
          read(value) {
            valid(
              typeof value === 'object' && value !== null && !Array.isArray(value),
              'Invalid Arrow struct',
            );
            return fields.map(({ name, read }) => {
              valid(Object.hasOwn(value, name), `Missing Arrow struct field ${name}`);
              return read((value as Record<string, unknown>)[name]);
            });
          },
        };
      }
    }
  }
  const what = typeof type === 'string' ? type : type?.kind;
  throw new DeequError('UNSUPPORTED', `Unsupported Arrow type ${what} for column ${name}`);
}

export function arrowColumn(field: InputField): Conversion {
  valid(
    typeof field?.name === 'string' && typeof field.nullable === 'boolean',
    'Invalid Arrow field',
  );
  const { type, read } = convert(field.type as LogicalType, field.name);
  return {
    type,
    read(value) {
      if (value !== null) return read(value);
      if (!field.nullable)
        throw new DeequError('INVALID_DATA', `Required field ${field.name} is NULL`);
      return null;
    },
  };
}
