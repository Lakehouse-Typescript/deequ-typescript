import { DeequError, require } from '../errors.ts';
import { type DataType, type Field, NULL, sameType, sqlTypeName } from '../types/data-type.ts';
import { Schema } from '../types/schema.ts';
import { withSimilarName } from '../types/similar.ts';
import type { Needed } from '../vector/batch.ts';
import { type Batch, constantVector, type Vector, VectorBuilder } from '../vector/vector.ts';
import { type AnyRow, Dataset } from './dataset.ts';
import { loadParquet } from './parquet-peer.ts';
import {
  type ParquetColumn,
  type ParquetFooter,
  type RangeSource,
  readParquetFooter,
} from './parquet-schema.ts';
import { batchSizeOf } from './rows.ts';

export type { RangeSource } from './parquet-schema.ts';

/** A positioned reader shared by storage providers and file formats. */
export interface ParquetReadRangeSource {
  readonly name?: string;
  readonly size: number;
  readRange(offset: number, length: number, signal?: AbortSignal): Uint8Array | Promise<Uint8Array>;
}

/** The content of a Parquet file, or a file of which ranges can be read. */
export type ParquetSource = Uint8Array | ArrayBuffer | Blob | RangeSource | ParquetReadRangeSource;

/** How to read Parquet files. */
export interface ParquetOptions {
  /** Cancels schema discovery and all subsequent passes over the files. */
  readonly signal?: AbortSignal;
  /** Discover top-level columns across all file footers. Default: use the first file's schema. */
  readonly mergeSchema?: boolean;
  /** The columns to read; leaving out the ones that are not needed saves time. Default: all. */
  readonly columns?: readonly string[];
  /** The zone in which SQL reads and shows timestamps. Default: UTC. */
  readonly timeZone?: string;
  /** The number of rows that are processed together. Default: 8192. */
  readonly batchSize?: number;
}

interface ParquetFile {
  readonly source: RangeSource;
  readonly signal?: AbortSignal;
  readonly footer: () => Promise<ParquetFooter>;
}

/**
 * Creates a dataset from Parquet files, which are read again for every pass over the data. Several
 * files form one table. Use `mergeSchema` to include columns introduced in later files.
 * Needs the package `parquet-typescript`.
 */
export async function fromParquet<Row extends object = AnyRow>(
  source: ParquetSource | readonly ParquetSource[],
  options: ParquetOptions = {},
): Promise<Dataset<Row>> {
  const { signal } = options;
  signal?.throwIfAborted();
  await loadParquet();
  const sources = Array.isArray(source) ? (source as readonly ParquetSource[]) : [source];
  require(sources.length > 0, 'There is no Parquet file to read');
  const batchSize = batchSizeOf(options.batchSize);
  const files = (sources as readonly ParquetSource[]).map((input) => openFile(input, signal));
  const schema = options.mergeSchema
    ? await mergedSchema(files, options.columns)
    : await readSchema(files[0], options.columns);
  return Dataset.fromBatches(
    schema,
    async function* (needed) {
      for (const file of files) {
        try {
          yield* readBatches(file, schema, needed, batchSize);
        } catch (error) {
          throw inFile(file, error);
        }
      }
    },
    { timeZone: options.timeZone },
  );
}

async function readSchema(file: ParquetFile, names?: readonly string[]): Promise<Schema> {
  try {
    return selectColumns(await file.footer(), names);
  } catch (error) {
    throw inFile(file, error);
  }
}

/** Keep the first spelling of each field and convert only the requested Parquet types. */
async function mergedSchema(files: ParquetFile[], names?: readonly string[]): Promise<Schema> {
  const wanted = names && new Set(names.map((name) => name.toLowerCase()));
  const available = new Set<string>();
  const fields = new Map<string, Field>();
  for (const file of files) {
    try {
      const footer = await file.footer();
      const seen = new Set<string>();
      for (const [index, name] of footer.names.entries()) {
        const key = name.toLowerCase();
        if (wanted) {
          available.add(name);
          if (!wanted.has(key)) {
            continue;
          }
        }
        if (seen.has(key)) {
          throw new DeequError('INVALID_DATA', `Ambiguous Parquet column ${name} in the same file`);
        }
        seen.add(key);
        const { type } = footer.column(index);
        const first = fields.get(key);
        if (!first) {
          fields.set(key, { name, type, nullable: true });
        } else if (!sameType(first.type, type)) {
          throw new DeequError(
            'INVALID_DATA',
            `Column ${first.name} has type ${sqlTypeName(type)}, expected ${sqlTypeName(first.type)}`,
          );
        }
      }
    } catch (error) {
      throw inFile(file, error);
    }
  }
  if (!names) {
    return new Schema([...fields.values()]);
  }
  return new Schema(
    names.map((name) => {
      const field = fields.get(name.toLowerCase());
      if (!field) {
        const message = `The Parquet files have no column ${name}, only ${[...available].join(', ')}`;
        throw new DeequError('NO_SUCH_COLUMN', withSimilarName(message, name, available));
      }
      return field;
    }),
  );
}

/** Adds the name of the file to an error about its content. */
function inFile({ source: { name }, signal }: ParquetFile, error: unknown): unknown {
  signal?.throwIfAborted();
  // The errors of the package have an `icebergCode`; all others come from reading the bytes.
  const isAboutContent =
    error instanceof DeequError || (error instanceof Error && 'icebergCode' in error);
  if (!isAboutContent) {
    return error;
  }
  const code = error instanceof DeequError ? error.code : 'INVALID_DATA';
  const message = name === undefined ? error.message : `${name}: ${error.message}`;
  return new DeequError(code, message, { cause: error });
}

function openFile(input: ParquetSource, signal?: AbortSignal): ParquetFile {
  const reader = rangeSource(input);
  const { size, name } = reader;
  require(Number.isSafeInteger(size) && size >= 0, 'Expected a safe nonnegative Parquet file size');
  const source: RangeSource = {
    size,
    name,
    async read(offset, length, request) {
      const active = signal && request && request !== signal
        ? AbortSignal.any([signal, request])
        : (request ?? signal);
      active?.throwIfAborted();
      try {
        const bytes = 'readRange' in reader
          ? await reader.readRange(offset, length, active)
          : await reader.read(offset, length, active);
        if (!(bytes instanceof Uint8Array) || bytes.byteLength !== length) {
          throw new DeequError('IO', `Expected ${length} Parquet bytes at offset ${offset}`);
        }
        return bytes;
      } finally {
        active?.throwIfAborted();
      }
    },
  };
  let footer: ParquetFooter | undefined;
  return { source, signal, footer: async () => (footer ??= await readParquetFooter(source)) };
}

function rangeSource(source: ParquetSource): RangeSource | ParquetReadRangeSource {
  if (source instanceof ArrayBuffer) {
    return rangeSource(new Uint8Array(source));
  }
  if (source instanceof Uint8Array) {
    return {
      size: source.length,
      read: async (offset, length) => source.subarray(offset, offset + length),
    };
  }
  if (source instanceof Blob) {
    return {
      name: source instanceof File ? source.name : undefined,
      size: source.size,
      read: async (offset, length) =>
        new Uint8Array(await source.slice(offset, offset + length).arrayBuffer()),
    };
  }
  return source;
}

function selectColumns(footer: ParquetFooter, names = footer.names): Schema {
  const lookup = lookupOf(footer);
  return new Schema(
    names.map((name) => {
      const column = lookup(name);
      if (column === undefined) {
        const message = `The Parquet file has no column ${name}, only ${footer.names.join(', ')}`;
        throw new DeequError('NO_SUCH_COLUMN', withSimilarName(message, name, footer.names));
      }
      return { name: column.name, type: column.type, nullable: true };
    }),
  );
}

/** Finds columns by their name, if need be regardless of case. */
function lookupOf({ names, column }: ParquetFooter): (name: string) => ParquetColumn | undefined {
  const all = new Schema(names.map((name) => ({ name, type: NULL, nullable: true })));
  return (name) => {
    const index = all.find(name);
    return index < 0 ? undefined : column(index);
  };
}

async function* readBatches(
  { source, footer, signal }: ParquetFile,
  schema: Schema,
  needed: Needed,
  batchSize: number,
): AsyncGenerator<Batch, void, undefined> {
  signal?.throwIfAborted();
  const metadata = await footer();
  const found = matchColumns(metadata, schema);
  const stored = [...needed].flatMap((i) => {
    const column = found[i];
    return column === undefined ? [] : [{ i, column }];
  });
  /** Puts the read columns in their places, next to NULLs for those that the file lacks. */
  const batchOf = (length: number, builders: readonly VectorBuilder[]): Batch => {
    const vectors: Vector[] = [];
    for (const i of needed) {
      if (found[i] === undefined) {
        vectors[i] = constantVector(schema.fields[i].type, null, length);
      }
    }
    stored.forEach(({ i }, at) => {
      vectors[i] = builders[at].build();
    });
    return { length, vectors };
  };
  if (stored.length === 0) {
    for (let start = 0; start < metadata.rowCount; start += batchSize) {
      signal?.throwIfAborted();
      yield batchOf(Math.min(batchSize, metadata.rowCount - start), []);
    }
    return;
  }
  const { streamParquet } = await loadParquet();
  const newBuilders = () => stored.map(({ column }) => new VectorBuilder(column.type, batchSize));
  const columns = stored.map(({ column }) => column.name);
  let builders = newBuilders();
  let length = 0;
  for await (const row of streamParquet(source, { columns, signal })) {
    signal?.throwIfAborted();
    for (let at = 0; at < stored.length; at++) {
      const { column } = stored[at];
      builders[at].append(column.toCell(row[column.name]));
    }
    if (++length === batchSize) {
      yield batchOf(length, builders);
      builders = newBuilders();
      length = 0;
    }
  }
  if (length > 0) {
    yield batchOf(length, builders);
  }
}

/** Finds the columns of the schema in a file; those that the file lacks are undefined. */
function matchColumns(
  footer: ParquetFooter,
  schema: Schema,
): readonly (ParquetColumn | undefined)[] {
  const lookup = lookupOf(footer);
  return schema.fields.map(({ name, type }) => {
    const column = lookup(name);
    if (column !== undefined && !sameType(column.type, type)) {
      throw new DeequError('INVALID_DATA', typeMismatch(name, column.type, type));
    }
    return column;
  });
}

function typeMismatch(name: string, found: DataType, expected: DataType): string {
  return (
    `Column ${name} has the type ${sqlTypeName(found)} in one Parquet file ` +
    `and ${sqlTypeName(expected)} in the first`
  );
}
