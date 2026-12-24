import { type ColumnName, Dataset } from '../data/dataset.ts';
import type { ColumnProfiles } from './column-profile.ts';
import { ProfilingRunBuilder } from './profiling-run-builder.ts';

/** Finds out what the columns of a dataset look like. */
export class ColumnProfilerRunner {
  /** Starts a profiling run of a dataset or an array of rows. */
  onData<Row extends object>(data: Dataset<Row> | Iterable<Row>): ColumnProfilerRunBuilder<Row> {
    return new ColumnProfilerRunBuilder(Dataset.from(data));
  }
}

/** A run that profiles the columns of a dataset. */
export class ColumnProfilerRunBuilder<Row extends object = any> extends ProfilingRunBuilder<Row> {
  /** Profiles the columns, which reads the data up to three times. */
  run(): Promise<ColumnProfiles<ColumnName<Row>>> {
    return this.profile(this.data);
  }
}
