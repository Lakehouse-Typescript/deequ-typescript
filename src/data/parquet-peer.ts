import { DeequError } from '../errors.ts';

/** Loads the optional package that reads and writes Parquet files. */
export async function loadParquet(): Promise<typeof import('parquet-typescript')> {
  try {
    return await import('parquet-typescript');
  } catch (cause) {
    throw new DeequError(
      'UNSUPPORTED',
      'Parquet files need the package parquet-typescript, which is not installed',
      { cause },
    );
  }
}
