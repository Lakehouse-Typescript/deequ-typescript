import type { ParquetSchema, ParquetType } from 'parquet-typescript';
import { DeequError } from '../errors.ts';
import { formatDecimal } from '../sql/format.ts';
import { type DataType, type Field, sqlTypeName } from '../types/data-type.ts';
import { type Cell, cellAt, type MapCell, type Vector } from '../vector/vector.ts';
import { loadParquet } from './parquet-peer.ts';

/** Writes some of the rows of a table as a Parquet file that Spark can read. */
export async function encodeParquet(
  fields: readonly Field[],
  vectors: readonly Vector[],
  start: number,
  end: number,
): Promise<Uint8Array> {
  const { writeParquet } = await loadParquet();
  const schema = fields.map(({ name, type, nullable }) => ({
    name,
    type: parquetType(type),
    required: !nullable,
  })) satisfies ParquetSchema;
  const convert = fields.map((field) => valueWriter(field.type));
  const rows = new Array<Record<string, unknown>>(end - start);
  for (let row = start; row < end; row++) {
    const values: Record<string, unknown> = {};
    for (let i = 0; i < fields.length; i++) {
      values[fields[i].name] = convert[i](cellAt(vectors[i], row));
    }
    rows[row - start] = values;
  }
  return writeParquet(schema, rows);
}

function parquetType(type: DataType): ParquetType {
  switch (type.name) {
    case 'boolean':
    case 'long':
    case 'float':
    case 'double':
    case 'string':
    case 'binary':
    case 'date':
      return type.name;
    case 'byte':
    case 'short':
    case 'integer':
      return 'int';
    case 'timestamp':
      return 'timestamptz';
    case 'timestamp_ntz':
      return 'timestamp';
    case 'decimal':
      return `decimal(${type.precision},${type.scale})`;
    case 'array':
      return { type: 'list', element: parquetType(type.element) };
    case 'map':
      return { type: 'map', key: parquetType(type.key), value: parquetType(type.value) };
    case 'struct':
      return {
        type: 'struct',
        fields: type.fields.map((field) => ({ name: field.name, type: parquetType(field.type) })),
      };
    default:
      throw new DeequError(
        'UNSUPPORTED',
        `Values of type ${sqlTypeName(type)} cannot be written to Parquet`,
      );
  }
}

type WriteValue = (cell: Cell) => unknown;

function valueWriter(type: DataType): WriteValue {
  const write = presentValueWriter(type);
  return (cell) => (cell === null ? null : write(cell));
}

function presentValueWriter(type: DataType): WriteValue {
  switch (type.name) {
    case 'long':
    case 'timestamp':
    case 'timestamp_ntz':
      return (cell) => BigInt(cell as number | bigint);
    case 'decimal':
      return (cell) => formatDecimal(cell as number | bigint, type.scale);
    case 'array': {
      const element = valueWriter(type.element);
      return (cell) => (cell as readonly Cell[]).map(element);
    }
    case 'map': {
      const key = valueWriter(type.key);
      const value = valueWriter(type.value);
      return (cell) => {
        const { keys, values } = cell as MapCell;
        return new Map(keys.map((item, i) => [key(item), value(values[i])]));
      };
    }
    case 'struct': {
      const writers = type.fields.map((field) => valueWriter(field.type));
      return (cell) =>
        Object.fromEntries(
          type.fields.map(({ name }, i) => [name, writers[i]((cell as readonly Cell[])[i])]),
        );
    }
    default:
      return (cell) => cell;
  }
}
