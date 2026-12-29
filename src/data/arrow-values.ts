import type { DataType as ArrowType, Field as ArrowField } from 'arrow-typescript';
import { DeequError } from '../errors.ts';
import {
  arrayOf,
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
  MAX_PRECISION,
  NULL,
  SHORT,
  STRING,
  structOf,
  TIMESTAMP,
  TIMESTAMP_NTZ,
} from '../types/data-type.ts';
import { type Cell, wideCell } from '../vector/vector.ts';

interface Conversion {
  readonly type: DataType;
  readonly read: (value: unknown) => Cell;
}

// The public get() method exposes logical values, including dictionary and view encodings.
type LogicalType =
  | ArrowType
  | 'utf8View'
  | 'binaryView'
  | { readonly kind: 'listView' | 'largeListView'; readonly child: ArrowField }
  | { readonly kind: 'runEndEncoded'; readonly fields: readonly [ArrowField, ArrowField] };

export interface InputField {
  readonly name: string;
  readonly type: unknown;
  readonly nullable: boolean;
}

export function valid(condition: unknown, message: string): asserts condition {
  if (!condition) throw new DeequError('INVALID_DATA', message);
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

const limit = 2n ** 63n;
function signed(value: unknown): bigint {
  valid(
    typeof value === 'bigint' && value >= -limit && value < limit,
    'Expected a signed 64-bit bigint',
  );
  return value;
}

function integer(type: DataType, min: number, max: number): Conversion {
  return {
    type,
    read(value) {
      valid(
        typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max,
        'Integer outside the Arrow range',
      );
      return value;
    },
  };
}

function timestamp(type: Extract<LogicalType, { kind: 'timestamp' }>): Conversion {
  const { unit, timezone } = type;
  valid(
    ['s', 'ms', 'us', 'ns'].includes(unit) &&
      (timezone === undefined || typeof timezone === 'string'),
    'Invalid Arrow timestamp',
  );
  return {
    type: timezone ? TIMESTAMP : TIMESTAMP_NTZ,
    read(value) {
      const ticks = signed(value);
      // Floor negative nanoseconds to the preceding microsecond, as for Parquet.
      const micros =
        unit === 's'
          ? ticks * 1_000_000n
          : unit === 'ms'
            ? ticks * 1000n
            : unit === 'ns'
              ? (ticks < 0n ? ticks - 999n : ticks) / 1000n
              : ticks;
      return wideCell(signed(micros));
    },
  };
}

function fixedPoint(type: Extract<LogicalType, { kind: 'decimal' }>): Conversion {
  const { precision, scale, bitWidth } = type;
  const digits = { 32: 9, 64: 18, 128: 38, 256: 76 };
  valid(
    Number.isInteger(bitWidth) &&
      Number.isInteger(precision) &&
      precision >= 1 &&
      precision <= digits[bitWidth] &&
      Number.isInteger(scale),
    'Invalid Arrow decimal',
  );
  const places = Math.max(0, -scale);
  const width = Math.max(precision + places, scale);
  if (width > MAX_PRECISION) {
    throw new DeequError(
      'UNSUPPORTED',
      `Arrow decimal(${precision},${scale}) needs more than 38 digits`,
    );
  }
  const range = 10n ** BigInt(precision);
  const factor = 10n ** BigInt(places);
  return {
    type: decimal(width, Math.max(0, scale)),
    read(value) {
      valid(
        typeof value === 'bigint' && value > -range && value < range,
        'Invalid Arrow decimal coefficient',
      );
      return wideCell(value * factor);
    },
  };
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

function bytes(width?: number): Conversion {
  return {
    type: BINARY,
    read(value) {
      valid(
        value instanceof Uint8Array && (width === undefined || value.length === width),
        'Invalid Arrow binary value',
      );
      return new Uint8Array(value);
    },
  };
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
