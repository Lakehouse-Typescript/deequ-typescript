import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { DeequError, messageOf } from '../errors.ts';
import {
  type AnalysisResult,
  type MetricsRepository,
  MetricsRepositoryMultipleResultsLoader,
  onlySuccessful,
  type ResultKey,
  resultKeyText,
} from '../repository/repository.ts';
import {
  deserializeAnalysisResults,
  onlySerializable,
  serializeAnalysisResults,
} from '../repository/serde.ts';
import type { AnalyzerContext } from '../runners/analyzer-context.ts';
import { ifExists, type PathLike, readBytes, toPath, writeBytes } from './files.ts';

/** The content of the file and what tells whether the file has changed since. */
interface Snapshot {
  readonly version: string;
  readonly results: readonly AnalysisResult[];
}

/** The last write to each file; writes of all repositories in this process take turns. */
const lastWrites = new Map<string, Promise<unknown>>();

/** Runs a task when all earlier ones for the same file are done. */
function inTurn(path: string, task: () => Promise<void>): Promise<void> {
  const file = resolve(path);
  const result = (lastWrites.get(file) ?? Promise.resolve()).then(task);
  const settled = result
    .catch(() => undefined)
    .then(() => {
      if (lastWrites.get(file) === settled) {
        lastWrites.delete(file);
      }
    });
  lastWrites.set(file, settled);
  return result;
}

/**
 * Keeps results in one JSON file, which Deequ for Scala can read and write as well. The file holds
 * the metrics of the analyzers that Deequ knows how to write; use
 * {@link InMemoryMetricsRepository} or a repository of your own for those of custom analyzers.
 */
export class FileSystemMetricsRepository implements MetricsRepository {
  readonly path: string;
  #snapshot: Snapshot = { version: '', results: [] };

  /** @param path the JSON file; it is created by the first save */
  constructor(path: PathLike) {
    this.path = toPath(path);
  }

  /** Stores the successful metrics under a key and replaces what was stored there. */
  save(resultKey: ResultKey, analyzerContext: AnalyzerContext): Promise<void> {
    return this.#write(resultKey, () => analyzerContext);
  }

  /** Adds the successful metrics to those that are stored under the key. */
  append(resultKey: ResultKey, analyzerContext: AnalyzerContext): Promise<void> {
    return this.#write(resultKey, (current) => current?.merge(analyzerContext) ?? analyzerContext);
  }

  #write(
    resultKey: ResultKey,
    update: (current: AnalyzerContext | undefined) => AnalyzerContext,
  ): Promise<void> {
    return inTurn(this.path, async () => {
      const key = resultKeyText(resultKey);
      const isOther = (result: AnalysisResult) => resultKeyText(result.resultKey) !== key;
      const stored = await this.#read();
      const context = update(stored.find((result) => !isOther(result))?.analyzerContext);
      const analyzerContext = onlySerializable(onlySuccessful(context));
      const results = [...stored.filter(isOther), { resultKey, analyzerContext }];
      await writeBytes(this.path, serializeAnalysisResults(results), { overwrite: true });
    });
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
