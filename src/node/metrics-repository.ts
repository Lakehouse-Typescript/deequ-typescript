import { stat } from 'node:fs/promises';
import { DeequError, messageOf } from '../errors.ts';
import {
  type AnalysisResult,
  type MetricsRepository,
  MetricsRepositoryMultipleResultsLoader,
  onlySuccessful,
  type ResultKey,
  resultKeyText,
} from '../repository/repository.ts';
import { deserializeAnalysisResults, serializeAnalysisResults } from '../repository/serde.ts';
import type { AnalyzerContext } from '../runners/analyzer-context.ts';
import { ifExists, type PathLike, readBytes, toPath, writeBytes } from './files.ts';

/** The content of the file and what tells whether the file has changed since. */
interface Snapshot {
  readonly version: string;
  readonly results: readonly AnalysisResult[];
}

/** Keeps results in one JSON file, which Deequ for Scala can read and write as well. */
export class FileSystemMetricsRepository implements MetricsRepository {
  readonly path: string;
  #snapshot: Snapshot = { version: '', results: [] };
  #lastSave: Promise<void> = Promise.resolve();

  /** @param path the JSON file; it is created by the first save */
  constructor(path: PathLike) {
    this.path = toPath(path);
  }

  /** Stores the successful metrics under a key and replaces what was stored there. */
  save(resultKey: ResultKey, analyzerContext: AnalyzerContext): Promise<void> {
    const save = this.#lastSave.then(() => this.#save(resultKey, analyzerContext));
    this.#lastSave = save.catch(() => undefined);
    return save;
  }

  async #save(resultKey: ResultKey, analyzerContext: AnalyzerContext): Promise<void> {
    const key = resultKeyText(resultKey);
    const others = (await this.#read()).filter((other) => resultKeyText(other.resultKey) !== key);
    const results = [...others, { resultKey, analyzerContext: onlySuccessful(analyzerContext) }];
    await writeBytes(this.path, serializeAnalysisResults(results), { overwrite: true });
  }

  async loadByKey(resultKey: ResultKey): Promise<AnalyzerContext | undefined> {
    const key = resultKeyText(resultKey);
    const results = await this.#read();
    return results.find((result) => resultKeyText(result.resultKey) === key)?.analyzerContext;
  }

  load(): MetricsRepositoryMultipleResultsLoader {
    return new MetricsRepositoryMultipleResultsLoader(() => this.#read());
  }

  /** Reads the file unless it is still the one that was read before. */
  async #read(): Promise<readonly AnalysisResult[]> {
    const found = await ifExists(stat(this.path, { bigint: true }));
    if (found === undefined) {
      return [];
    }
    const version = [found.ino, found.size, found.mtimeNs, found.ctimeNs].join();
    if (this.#snapshot.version !== version) {
      this.#snapshot = { version, results: await this.#parse() };
    }
    return this.#snapshot.results;
  }

  async #parse(): Promise<AnalysisResult[]> {
    const bytes = await readBytes(this.path);
    if (bytes === undefined) {
      return [];
    }
    try {
      return deserializeAnalysisResults(new TextDecoder().decode(bytes));
    } catch (cause) {
      throw new DeequError('INVALID_DATA', `${this.path}: ${messageOf(cause)}`, { cause });
    }
  }
}
