import { createReadStream } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { CsvColumns, csvSchema, CsvTable } from '../data/csv-table.ts';
import type { CsvOptions, CsvReader } from '../data/csv.ts';
import { type AnyRow, Dataset, zoneOf } from '../data/dataset.ts';
import { batchSizeOf } from '../data/rows.ts';
import { DeequError, messageOf } from '../errors.ts';
import type { RowOf, Schema, SchemaColumns } from '../types/schema.ts';
import { dataFiles, type PathLike, toPath } from './files.ts';

const CHUNK_BYTES = 1 << 18;

/**
 * Creates a dataset from a CSV file, or from a folder of them as Spark writes it; names ending in
 * `.gz` are unpacked. The rows are read in batches, again for every pass. Without a `schema` the
 * whole file is read once beforehand to find the types. An object as `schema`, such as
 * `{ id: 'long' }`, also gives the row type.
 */
export function readCsvFile<const Columns extends SchemaColumns>(
  path: PathLike,
  options: CsvOptions & { readonly schema: Columns },
): Promise<Dataset<RowOf<Columns>>>;
/**
 * Creates a dataset from a CSV file, or from a folder of them as Spark writes it. The types are
 * found by reading the whole file once, unless there is a `schema`.
 */
export function readCsvFile<Row extends object = AnyRow>(
  path: PathLike,
  options?: CsvOptions,
): Promise<Dataset<Row>>;
export async function readCsvFile(path: PathLike, options: CsvOptions = {}): Promise<Dataset> {
  const zone = zoneOf(options.timeZone);
  const batchSize = batchSizeOf(options.batchSize);
  const files = await dataFiles(toPath(path));
  const schema =
    options.schema === undefined
      ? await findSchema(files, options)
      : csvSchema(options.schema);
  return Dataset.fromBatches(
    schema,
    async function* (needed) {
      const table = new CsvTable(schema, needed, options, batchSize, zone);
      for (const file of files) {
        for await (const _ of readPieces(file, table.open(file))) {
          yield* table.ready.splice(0);
        }
      }
      table.flush();
      yield* table.ready;
    },
    { timeZone: options.timeZone },
  );
}

async function findSchema(files: readonly string[], options: CsvOptions): Promise<Schema> {
  const columns = new CsvColumns(options);
  for (const file of files) {
    for await (const _ of readPieces(file, columns.open(file))) {
      if (columns.isComplete) {
        return columns.schema;
      }
    }
  }
  return columns.schema;
}

/** Gives a file to a reader piece by piece, with a pause after each. */
async function* readPieces(
  file: string,
  reader: CsvReader,
): AsyncGenerator<void, void, undefined> {
  const decoder = new TextDecoder();
  for await (const bytes of readBytes(file)) {
    reader.push(decoder.decode(bytes, { stream: true }));
    yield;
  }
  reader.push(decoder.decode());
  reader.end();
  yield;
}

async function* readBytes(file: string): AsyncGenerator<Uint8Array, void, undefined> {
  const stream = createReadStream(file, { highWaterMark: CHUNK_BYTES });
  if (!file.toLowerCase().endsWith('.gz')) {
    yield* stream;
    return;
  }
  const unpacked = createGunzip({ chunkSize: CHUNK_BYTES });
  stream.on('error', (error) => unpacked.destroy(error));
  unpacked.on('close', () => stream.destroy());
  try {
    yield* stream.pipe(unpacked);
  } catch (cause) {
    throw new DeequError('INVALID_DATA', `Cannot unpack ${file}: ${messageOf(cause)}`, { cause });
  }
}
