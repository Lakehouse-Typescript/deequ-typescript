import type { DataType as ArrowType, Field as ArrowField } from 'arrow-typescript';
import { DeequError } from '../errors.ts';
import {
  BINARY,
  type DataType,
  decimal,
  MAX_PRECISION,
  TIMESTAMP,
  TIMESTAMP_NTZ,
} from '../types/data-type.ts';
import { type Cell, wideCell } from '../vector/vector.ts';

export interface Conversion {
  readonly type: DataType;
  readonly read: (value: unknown) => Cell;
}

// The public get() method exposes logical values, including dictionary and view encodings.
export type LogicalType =
  | ArrowType
  | 'utf8View'
  | 'binaryView'
  | { readonly kind: 'listView' | 'largeListView'; readonly child: ArrowField }
  | { readonly kind: 'runEndEncoded'; readonly fields: readonly [ArrowField, ArrowField] };

export function valid(condition: unknown, message: string): asserts condition {
  if (!condition) throw new DeequError('INVALID_DATA', message);
}

const limit = 2n ** 63n;

export function signed(value: unknown): bigint {
  valid(
    typeof value === 'bigint' && value >= -limit && value < limit,
    'Expected a signed 64-bit bigint',
  );
  return value;
}

export function integer(type: DataType, min: number, max: number): Conversion {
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

export function timestamp(type: Extract<LogicalType, { kind: 'timestamp' }>): Conversion {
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

export function fixedPoint(type: Extract<LogicalType, { kind: 'decimal' }>): Conversion {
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

export function bytes(width?: number): Conversion {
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
