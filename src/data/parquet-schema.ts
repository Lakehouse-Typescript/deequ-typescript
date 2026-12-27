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
  mapOf,
  SHORT,
  STRING,
  structOf,
  TIMESTAMP,
  TIMESTAMP_NTZ,
} from '../types/data-type.ts';
import { type Cell, MapCell, wideCell } from '../vector/vector.ts';
import { ThriftReader, type ThriftStruct, type ThriftValue } from './thrift.ts';

const fieldNameDecoder = new TextDecoder('utf-8', { ignoreBOM: true });

/** A file of which parts can be read. */
export interface RangeSource {
  /** What messages call the file. */
  readonly name?: string;
  /** The number of bytes. */
  readonly size: number;
  /** Reads exactly `length` bytes. */
  read(offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array>;
}

/** A column of a Parquet file: its type in Spark and how the values become cells. */
export interface ParquetColumn {
  readonly name: string;
  readonly type: DataType;
  readonly toCell: (value: unknown) => Cell;
}

/** What the end of a Parquet file tells about it. */
export interface ParquetFooter {
  readonly names: readonly string[];
  readonly rowCount: number;
  /** The column at a position; an error when its type has no counterpart in SQL. */
  readonly column: (index: number) => ParquetColumn;
}

const FOOTER_GUESS = 1 << 16;

/** Reads the columns of a Parquet file. */
export async function readParquetFooter(source: RangeSource): Promise<ParquetFooter> {
  const start = Math.max(0, source.size - FOOTER_GUESS);
  let tail = await source.read(start, source.size - start);
  const magic = String.fromCharCode(...tail.subarray(-4));
  if (tail.length < 12 || magic !== 'PAR1') {
    const reason = magic === 'PARE' ? 'The Parquet file is encrypted' : 'This is no Parquet file';
    throw new DeequError(magic === 'PARE' ? 'UNSUPPORTED' : 'INVALID_DATA', reason);
  }
  const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  const length = view.getUint32(tail.length - 8, true) + 8;
  if (length > source.size) {
    throw new DeequError('INVALID_DATA', 'The Parquet file is cut off');
  }
  if (length > tail.length) {
    tail = await source.read(source.size - length, length);
  }
  const metadata = new ThriftReader(tail.subarray(tail.length - length)).struct([2, 3]);
  const elements = metadata.get(2) as readonly ThriftStruct[];
  const { children } = new SchemaTree(elements).read();
  return {
    names: children.map((child) => child.name),
    rowCount: metadata.get(3) as number,
    column: (index) => ({ name: children[index].name, ...convertNode(children[index]) }),
  };
}

/** What a logical type says about the values of a node. */
type Annotation =
  | { readonly kind: 'string' | 'binary' | 'date' | 'list' | 'map' | 'uuid' }
  | { readonly kind: 'integer'; readonly bits: number; readonly isSigned: boolean }
  | { readonly kind: 'decimal'; readonly precision: number; readonly scale: number }
  | { readonly kind: 'timestamp'; readonly isUtc: boolean; readonly isNanos: boolean }
  | { readonly kind: 'other'; readonly name: string };

interface SchemaNode {
  readonly name: string;
  /** The number of Parquet's physical type; undefined for groups. */
  readonly physical: number | undefined;
  readonly isRepeated: boolean;
  readonly annotation: Annotation | undefined;
  readonly children: readonly SchemaNode[];
}

/** Turns the flat list of schema elements into a tree. */
class SchemaTree {
  readonly #elements: readonly ThriftStruct[];
  #next = 0;

  constructor(elements: readonly ThriftStruct[]) {
    this.#elements = elements;
  }

  read(): SchemaNode {
    const element = this.#elements[this.#next++];
    if (element === undefined) {
      throw new DeequError('INVALID_DATA', 'The schema of the Parquet file is damaged');
    }
    const children: SchemaNode[] = [];
    const count = (element.get(5) as number | undefined) ?? 0;
    for (let i = 0; i < count; i++) {
      children.push(this.read());
    }
    return {
      name: fieldNameDecoder.decode(element.get(4) as Uint8Array),
      physical: element.get(1) as number | undefined,
      isRepeated: element.get(3) === 2,
      annotation: annotationOf(element),
      children,
    };
  }
}

const field = (value: ThriftValue | undefined, id: number) => (value as ThriftStruct).get(id);

function annotationOf(element: ThriftStruct): Annotation | undefined {
  const logical = element.get(10) as ThriftStruct | undefined;
  const [entry] = logical ?? [];
  return entry === undefined ? convertedType(element) : logicalType(entry[0], entry[1]);
}

const UTC_MICROS = { kind: 'timestamp', isUtc: true, isNanos: false } as const;

function logicalType(id: number, value: ThriftValue): Annotation | undefined {
  switch (id) {
    case 1:
    case 4:
    case 12:
      return { kind: 'string' };
    case 2:
      return { kind: 'map' };
    case 3:
      return { kind: 'list' };
    case 5:
      return {
        kind: 'decimal',
        scale: field(value, 1) as number,
        precision: field(value, 2) as number,
      };
    case 6:
      return { kind: 'date' };
    case 7:
      return { kind: 'other', name: 'TIME' };
    case 8:
      return {
        kind: 'timestamp',
        isUtc: field(value, 1) as boolean,
        isNanos: (field(value, 2) as ThriftStruct).has(3),
      };
    case 10:
      return {
        kind: 'integer',
        bits: field(value, 1) as number,
        isSigned: field(value, 2) as boolean,
      };
    case 11:
      // The type is not known, as there are only NULLs.
      return undefined;
    case 13:
      return { kind: 'binary' };
    case 14:
      return { kind: 'uuid' };
    default:
      return { kind: 'other', name: `logical type ${id}` };
  }
}

/** The older form of a logical type. */
function convertedType(element: ThriftStruct): Annotation | undefined {
  const converted = element.get(6) as number | undefined;
  switch (converted) {
    case undefined:
      return undefined;
    case 0:
    case 4:
    case 19:
      return { kind: 'string' };
    case 1:
    case 2:
      return { kind: 'map' };
    case 3:
      return { kind: 'list' };
    case 5:
      return {
        kind: 'decimal',
        scale: (element.get(7) as number | undefined) ?? 0,
        precision: element.get(8) as number,
      };
    case 6:
      return { kind: 'date' };
    case 7:
    case 8:
      return { kind: 'other', name: 'TIME' };
    case 9:
    case 10:
      return UTC_MICROS;
    case 20:
      return { kind: 'binary' };
    case 21:
      return { kind: 'other', name: 'INTERVAL' };
    default: {
      const isSigned = converted >= 15;
      return { kind: 'integer', bits: 8 << (converted - (isSigned ? 15 : 11)), isSigned };
    }
  }
}

type Converted = Pick<ParquetColumn, 'type' | 'toCell'>;

/** Finds the type of a node by the rules of Spark. */
function convertNode(node: SchemaNode): Converted {
  if (node.isRepeated) {
    throw new DeequError(
      'UNSUPPORTED',
      `Column ${node.name} of the Parquet file repeats without being marked as a list`,
    );
  }
  return convertOne(node);
}

function convertOne(node: SchemaNode): Converted {
  if (node.physical !== undefined) {
    return convertPrimitive(node, node.physical);
  }
  const [child] = node.children;
  switch (node.annotation?.kind) {
    case 'list':
      if (child?.isRepeated) {
        return listOf(isElement(child, node) ? convertOne(child) : convertNode(child.children[0]));
      }
      break;
    case 'map':
      if (child?.isRepeated && child.children.length === 2) {
        return mapFrom(convertNode(child.children[0]), convertNode(child.children[1]));
      }
      break;
    default:
      return structFrom(node.children);
  }
  throw new DeequError('INVALID_DATA', `Column ${node.name} of the Parquet file is malformed`);
}

/** Whether a list holds this node itself; otherwise the node only wraps the elements. */
function isElement(repeated: SchemaNode, list: SchemaNode): boolean {
  return (
    repeated.physical !== undefined ||
    repeated.children.length !== 1 ||
    repeated.name === 'array' ||
    repeated.name === `${list.name}_tuple`
  );
}

function orNull(convert: (value: any) => Cell): (value: unknown) => Cell {
  return (value) => (value === null || value === undefined ? null : convert(value));
}

const asIs = orNull((value: Cell) => value);
const fromInteger = orNull((value: number | bigint) =>
  typeof value === 'bigint' ? wideCell(value) : value,
);
const fromBytes = orNull((value: Uint8Array) => new Uint8Array(value));
const fromNanos = orNull((value: bigint) =>
  wideCell((value - (((value % 1000n) + 1000n) % 1000n)) / 1000n),
);
const fromDecimal = orNull((value: string) => {
  const digits = value.replace('.', '');
  return digits.length <= 15 ? Number(digits) + 0 : wideCell(BigInt(digits));
});

function listOf({ type, toCell }: Converted): Converted {
  return {
    type: arrayOf(type),
    toCell: orNull((items: readonly unknown[]) => items.map(toCell)),
  };
}

function mapFrom(key: Converted, value: Converted): Converted {
  return {
    type: mapOf(key.type, value.type),
    toCell: orNull(
      (map: ReadonlyMap<unknown, unknown>) =>
        new MapCell(Array.from(map.keys(), key.toCell), Array.from(map.values(), value.toCell)),
    ),
  };
}

function structFrom(children: readonly SchemaNode[]): Converted {
  const fields = children.map((child) => ({ name: child.name, ...convertNode(child) }));
  return {
    type: structOf(fields.map(({ name, type }) => ({ name, type, nullable: true }))),
    toCell: orNull((row: Readonly<Record<string, unknown>>) =>
      fields.map(({ name, toCell }) => toCell(row[name])),
    ),
  };
}

const PHYSICAL_NAMES = [
  'BOOLEAN',
  'INT32',
  'INT64',
  'INT96',
  'FLOAT',
  'DOUBLE',
  'BYTE_ARRAY',
  'FIXED_LEN_BYTE_ARRAY',
];

function convertPrimitive({ name, annotation }: SchemaNode, physical: number): Converted {
  if (annotation?.kind === 'decimal') {
    return { type: decimal(annotation.precision, annotation.scale), toCell: fromDecimal };
  }
  const kind = annotation?.kind;
  switch (PHYSICAL_NAMES[physical]) {
    case 'BOOLEAN':
      return { type: BOOLEAN, toCell: asIs };
    case 'FLOAT':
      return { type: FLOAT, toCell: asIs };
    case 'DOUBLE':
      return { type: DOUBLE, toCell: asIs };
    case 'INT96':
      return { type: TIMESTAMP, toCell: fromInteger };
    case 'INT32':
      if (kind === 'date') {
        return { type: DATE, toCell: asIs };
      }
      if (annotation === undefined || annotation.kind === 'integer') {
        return {
          type: integerType(annotation?.bits ?? 32, annotation?.isSigned),
          toCell: fromInteger,
        };
      }
      break;
    case 'INT64':
      if (annotation?.kind === 'timestamp') {
        return {
          type: annotation.isUtc ? TIMESTAMP : TIMESTAMP_NTZ,
          toCell: annotation.isNanos ? fromNanos : fromInteger,
        };
      }
      if (annotation === undefined || annotation.kind === 'integer') {
        return { type: integerType(64, annotation?.isSigned), toCell: fromInteger };
      }
      break;
    case 'BYTE_ARRAY':
      if (kind === 'string') {
        return { type: STRING, toCell: asIs };
      }
      if (annotation === undefined || kind === 'binary') {
        return { type: BINARY, toCell: fromBytes };
      }
      break;
    case 'FIXED_LEN_BYTE_ARRAY':
      if (annotation === undefined) {
        return { type: BINARY, toCell: fromBytes };
      }
      if (kind === 'uuid') {
        return { type: STRING, toCell: asIs };
      }
      break;
  }
  const what = annotation?.kind === 'other' ? annotation.name : kind;
  throw new DeequError(
    'UNSUPPORTED',
    `Column ${name} of the Parquet file has the type ${PHYSICAL_NAMES[physical]} (${what}), ` +
      'which has no counterpart in SQL',
  );
}

/** Unsigned integers get the next larger type. */
function integerType(bits: number, isSigned = true): DataType {
  switch (bits) {
    case 8:
      return isSigned ? BYTE : SHORT;
    case 16:
      return isSigned ? SHORT : INTEGER;
    case 32:
      return isSigned ? INTEGER : LONG;
    default:
      return isSigned ? LONG : decimal(20, 0);
  }
}
