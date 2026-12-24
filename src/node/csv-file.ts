import { createReadStream } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { type CsvOptions, csvNames, CsvReader, CsvTable, csvType } from '../data/csv.ts';
import { BATCH_SIZE, Dataset, type DatasetOptions, zoneOf } from '../data/dataset.ts';
import { withoutNullType } from '../data/values.ts';
import { type DataType, NULL, STRING } from '../types/data-type.ts';
import { Schema } from '../types/schema.ts';
import { dataFiles, type PathLike, toPath } from './files.ts';

type CsvRecord = readonly (string | null)[];

const CHUNK_BYTES = 1 << 18;

/**
 * Creates a dataset from a CSV file, or from a folder of them as Spark writes it; names ending in
 * `.gz` are unpacked. The rows are read in batches, again for every pass. Without a `schema` the
 * whole file is read once beforehand to find the types.
 */
export async function readCsvFile(
  path: PathLike,
  options: CsvOptions & DatasetOptions = {},
): Promise<Dataset> {
  const files = await dataFiles(toPath(path));
  const schema = options.schema ? Schema.from(options.schema) : await findSchema(files, options);
  const zone = zoneOf(options.timeZone);
  return Dataset.fromBatches(
    schema,
    async function* (needed) {
      const table = new CsvTable(schema, options, options.batchSize ?? BATCH_SIZE, zone, needed);
      for await (const records of readRecords(files, options)) {
        records.forEach((record) => table.add(record));
        yield* table.ready.splice(0);
      }
      table.flush();
      yield* table.ready;
    },
    { timeZone: options.timeZone },
  );
}

async function findSchema(files: readonly string[], options: CsvOptions): Promise<Schema> {
  const names = await readNames(files, options);
  const { inferSchema = true, nullValue } = options;
  const types = names.map((): DataType => (inferSchema ? NULL : STRING));
  if (inferSchema) {
    for await (const records of readRecords(files, options)) {
      for (const record of records) {
        for (let i = 0; i < types.length; i++) {
          const value = record[i] ?? null;
          types[i] = csvType(types[i], value === nullValue ? null : value);
        }
      }
    }
  }
  return new Schema(
    names.map((name, i) => ({ name, type: withoutNullType(types[i]), nullable: true })),
  );
}

async function readNames(files: readonly string[], options: CsvOptions): Promise<string[]> {
  for await (const [first] of readRecords(files, { ...options, header: false })) {
    return csvNames(first, options.header ?? true);
  }
  return [];
}

/** Reads the records of all files, a piece at a time, without the first line of names of each. */
async function* readRecords(
  files: readonly string[],
  options: CsvOptions,
): AsyncGenerator<readonly CsvRecord[], void, undefined> {
  for (const file of files) {
    let records: CsvRecord[] = [];
    let isHeader = options.header ?? true;
    const reader = new CsvReader(options, (record) => {
      if (!isHeader) {
        records.push(record);
      }
      isHeader = false;
    });
    const decoder = new TextDecoder();
    for await (const chunk of readChunks(file)) {
      reader.push(decoder.decode(chunk, { stream: true }));
      if (records.length > 0) {
        yield records;
        records = [];
      }
    }
    reader.push(decoder.decode());
    reader.end();
    if (records.length > 0) {
      yield records;
    }
  }
}

function readChunks(file: string): AsyncIterable<Uint8Array> {
  const stream = createReadStream(file, { highWaterMark: CHUNK_BYTES });
  if (!file.toLowerCase().endsWith('.gz')) {
    return stream;
  }
  const unpacked = createGunzip({ chunkSize: CHUNK_BYTES });
  stream.on('error', (error) => unpacked.destroy(error));
  unpacked.on('close', () => stream.destroy());
  return stream.pipe(unpacked);
}
