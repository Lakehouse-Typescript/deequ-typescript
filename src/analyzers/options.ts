import { option } from './scala-text.ts';

/**
 * What a NULL counts as where a length or number is expected: nothing (`ignore`), an empty text
 * (`empty-string`), or a value that fails every reasonable check (`fail`).
 */
export type NullBehavior = 'ignore' | 'empty-string' | 'fail';

/** What row-level results show for rows that the `where` condition leaves out. */
export type FilteredRowOutcome = 'true' | 'null';

/** Options of analyzers that say something about single rows. */
export interface RowLevelOptions {
  /** The row-level result of rows outside of `where`. Default: `'true'`. */
  readonly filteredRow?: FilteredRowOutcome;
}

/** Options of the analyzers of texts and of the smallest and largest number. */
export interface AnalyzerOptions extends RowLevelOptions {
  /**
   * How NULLs are treated. Default: `'ignore'`. For the smallest and largest number it only
   * matters to row-level results, where `'fail'` marks rows without a number as failed.
   */
  readonly nullBehavior?: NullBehavior;
}

const NULL_BEHAVIORS = { ignore: 'Ignore', 'empty-string': 'EmptyString', fail: 'Fail' } as const;

/** The options as Deequ prints them. */
export function optionsText({ nullBehavior, filteredRow }: AnalyzerOptions): string {
  return nullBehavior === undefined && filteredRow === undefined
    ? option(undefined)
    : option(
        `AnalyzerOptions(${NULL_BEHAVIORS[nullBehavior ?? 'ignore']},` +
          `${(filteredRow ?? 'true').toUpperCase()})`,
      );
}
