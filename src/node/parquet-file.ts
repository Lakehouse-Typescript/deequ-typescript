import type { AnyRow, Dataset } from '../data/dataset.ts';
import { fromParquet, type ParquetOptions } from '../data/parquet.ts';
import { dataFiles, openRange, type PathLike, toPath } from './files.ts';

/**
 * Creates a dataset from a Parquet file, or from a folder of them as Spark writes it. The rows are
 * read in batches, again for every pass. Needs the package `parquet-typescript`.
 */
export async function readParquetFile<Row extends object = AnyRow>(
  path: PathLike,
  options: ParquetOptions = {},
): Promise<Dataset<Row>> {
  const { signal } = options;
  signal?.throwIfAborted();
  try {
    const files = await dataFiles(toPath(path));
    signal?.throwIfAborted();
    const sources = await Promise.all(files.map(openRange));
    return await fromParquet<Row>(sources, options);
  } finally {
    signal?.throwIfAborted();
  }
}
