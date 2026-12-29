import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Analyzer, StateLoader, StatePersister } from '../analyzers/analyzer.ts';
import { ByteReader, ByteWriter } from '../analyzers/bytes.ts';
import { Compliance, PatternMatch } from '../analyzers/counts.ts';
import { COUNT_COLUMN, FrequenciesAndNumRows } from '../analyzers/frequencies.ts';
import { FrequencyBasedAnalyzer } from '../analyzers/grouping.ts';
import { Histogram } from '../analyzers/histogram.ts';
import { Correlation } from '../analyzers/spread.ts';
import { NumMatches, type StateCodec } from '../analyzers/state.ts';
import { encodeParquet } from '../data/parquet-writer.ts';
import { DeequError, messageOf } from '../errors.ts';
import { unquoted } from '../sql/quote.ts';
import { type Field, LONG } from '../types/data-type.ts';
import { cellAt, NumberVector, type Vector } from '../vector/vector.ts';
import {
  alreadyExists,
  ifExists,
  type PathLike,
  readBytes,
  temporaryPath,
  toPath,
  writeBytes,
} from './files.ts';
import { readParquetFile } from './parquet-file.ts';
import { stringHash } from './scala-hash.ts';

/** Options of {@link FileSystemStateProvider}. */
export interface FileSystemStateProviderOptions {
  /** Whether states that exist are replaced; otherwise that is an error. Default: false. */
  readonly allowOverwrite?: boolean;
}

const HASH_SEED = 42;
const ROWS_PER_PART = 1 << 20;

/**
 * Keeps the states of analyzers in files, which Deequ for Scala can read and write as well. The
 * frequencies of values are Parquet files and need the package `parquet-typescript`.
 */
export class FileSystemStateProvider implements StateLoader, StatePersister {
  readonly locationPrefix: string;
  readonly allowOverwrite: boolean;

  /** @param locationPrefix the folder and the start of the file names, such as `states/monday` */
  constructor(locationPrefix: PathLike, options: FileSystemStateProviderOptions = {}) {
    this.locationPrefix = toPath(locationPrefix);
    this.allowOverwrite = options.allowOverwrite ?? false;
  }

  /** The state that was stored for the analyzer, or undefined when there is none. */
  async load<S>(analyzer: Analyzer<S>): Promise<S | undefined> {
    const path = this.#pathOf(analyzer);
    if (hasFrequencies(analyzer)) {
      const state = await this.#loadFrequencies(path);
      // An earlier run could have stored one comma-separated header under a composite key.
      if (state && analyzer instanceof FrequencyBasedAnalyzer && analyzer.columns.length > 0) {
        const expected = analyzer.columns.map((column) => unquoted(column).toLowerCase()).sort();
        const actual = state.columns.map(({ name }) => name.toLowerCase()).sort();
        if (expected.length !== actual.length || expected.some((name, i) => name !== actual[i])) {
          throw new DeequError('INVALID_DATA', `Stored columns at ${path} differ from ${analyzer}`);
        }
      }
      return state as S | undefined;
    }
    if (analyzer.stateCodec === undefined) {
      throw withoutFormat('load', analyzer);
    }
    return readState(`${path}.bin`, analyzer.stateCodec);
  }

  /** Stores the state of the analyzer. */
  async persist<S>(analyzer: Analyzer<S>, state: S): Promise<void> {
    const path = this.#pathOf(analyzer);
    if (hasFrequencies(analyzer)) {
      await this.#persistFrequencies(path, state as FrequenciesAndNumRows);
      return;
    }
    if (analyzer.stateCodec === undefined) {
      throw withoutFormat('persist', analyzer);
    }
    await this.#write(`${path}.bin`, state, analyzer.stateCodec);
  }

  #pathOf(analyzer: Analyzer): string {
    let text = String(analyzer);
    if (analyzer instanceof Histogram && analyzer.binningFunction !== undefined) {
      text += analyzer.binningFunction;
    } else if (
      analyzer instanceof FrequencyBasedAnalyzer ||
      analyzer instanceof Correlation ||
      analyzer instanceof Compliance
    ) {
      text = analyzer.key;
    } else if (
      analyzer instanceof PatternMatch &&
      (typeof analyzer.pattern !== 'string' ||
        analyzer.column.includes(',') ||
        analyzer.pattern.includes(',Some('))
    ) {
      // Scala's text omits the engine and does not escape field or filter separators.
      text = analyzer.key;
    }
    return `${this.locationPrefix}-${stringHash(text, HASH_SEED)}`;
  }

  async #write<S>(path: string, state: S, codec: StateCodec<S>): Promise<void> {
    const out = new ByteWriter();
    codec.write(state, out);
    const options = { overwrite: this.allowOverwrite, optionName: 'allowOverwrite' };
    await writeBytes(path, out.finish(), options);
  }

  async #loadFrequencies(path: string): Promise<FrequenciesAndNumRows | undefined> {
    const folder = `${path}-frequencies.pqt`;
    const numRows = await readState(`${path}-num_rows.bin`, NumMatches.codec);
    const hasFolder = (await ifExists(stat(folder))) !== undefined;
    if (numRows === undefined && !hasFolder) {
      return undefined;
    }
    if (numRows === undefined || !hasFolder) {
      throw new DeequError('INVALID_DATA', `The state at ${path} is not complete`);
    }
    const { schema, vectors } = await readTable(folder);
    const position = schema.findIndex((field) => field.name === COUNT_COLUMN);
    if (position < 0) {
      throw new DeequError('INVALID_DATA', `${folder} has no column ${COUNT_COLUMN}`);
    }
    const counts = vectors[position];
    return new FrequenciesAndNumRows(
      schema.filter((_, i) => i !== position),
      vectors.filter((_, i) => i !== position),
      Float64Array.from({ length: counts.length }, (_, i) => Number(cellAt(counts, i))),
      numRows.numMatches,
    );
  }

  /** Writes the number of rows last, so that a state is only complete with both of its parts. */
  async #persistFrequencies(path: string, state: FrequenciesAndNumRows): Promise<void> {
    const folder = `${path}-frequencies.pqt`;
    const numRowsFile = `${path}-num_rows.bin`;
    if (!this.allowOverwrite && (await ifExists(stat(folder))) !== undefined) {
      throw alreadyExists(folder, 'allowOverwrite');
    }
    const temporary = temporaryPath(folder);
    try {
      await writeTable(temporary, state);
      if (this.allowOverwrite) {
        await rm(numRowsFile, { force: true });
        await rm(folder, { recursive: true, force: true });
      }
      await rename(temporary, folder);
    } catch (error) {
      await rm(temporary, { recursive: true, force: true });
      throw error;
    }
    await this.#write(numRowsFile, new NumMatches(state.numRows), NumMatches.codec);
  }
}

function withoutFormat(action: 'load' | 'persist', analyzer: Analyzer): DeequError {
  return new DeequError(
    'UNSUPPORTED',
    `Unable to ${action} state for analyzer ${analyzer}. Deequ has no file format for this kind ` +
      'of state; InMemoryStateProvider keeps states of every kind.',
  );
}

/** Whether the state of the analyzer is stored as a table. */
function hasFrequencies(analyzer: Analyzer): boolean {
  return analyzer instanceof FrequencyBasedAnalyzer || analyzer instanceof Histogram;
}

async function readState<S>(path: string, codec: StateCodec<S>): Promise<S | undefined> {
  const bytes = await readBytes(path);
  try {
    return bytes && codec.read(new ByteReader(bytes));
  } catch (cause) {
    throw new DeequError('INVALID_DATA', `${path}: ${messageOf(cause)}`, { cause });
  }
}

async function readTable(
  folder: string,
): Promise<{ readonly schema: readonly Field[]; readonly vectors: readonly Vector[] }> {
  const data = await readParquetFile(folder);
  const { vectors } = await data.collect();
  return { schema: data.schema.fields, vectors };
}

/** Writes frequencies as the folder that Spark would write. */
async function writeTable(folder: string, state: FrequenciesAndNumRows): Promise<void> {
  const fields = [...state.columns, { name: COUNT_COLUMN, type: LONG, nullable: false }];
  const vectors = [...state.keys, new NumberVector(LONG, state.counts)];
  await mkdir(folder, { recursive: true });
  const id = randomUUID();
  for (let part = 0, start = 0; part === 0 || start < state.size; part++) {
    const end = Math.min(state.size, start + ROWS_PER_PART);
    const name = `part-${String(part).padStart(5, '0')}-${id}-c000.snappy.parquet`;
    await writeFile(join(folder, name), await encodeParquet(fields, vectors, start, end));
    start = end;
  }
  await writeFile(join(folder, '_SUCCESS'), '');
}
