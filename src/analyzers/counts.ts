import type { Dataset } from '../data/dataset.ts';
import type { DoubleMetric } from '../metrics/metric.ts';
import type { RowOutcome } from '../metrics/row-level.ts';
import { nullTest } from '../sql/bind.ts';
import { type Expression, type Scope, VectorExpression } from '../sql/expression.ts';
import { JavaRegex } from '../sql/java-regex.ts';
import { BOOLEAN } from '../types/data-type.ts';
import { BooleanVector, type Vector } from '../vector/vector.ts';
import { type Scan, StandardScanShareableAnalyzer, type WhereOptions } from './analyzer.ts';
import { type FilteredRowOutcome, optionsText, type RowLevelOptions } from './options.ts';
import { hasColumn, isNotNested, isString, type Precondition } from './preconditions.ts';
import { filteredOutcome } from './rows.ts';
import { caseClass, list, option } from './scala-text.ts';
import { columnOf, countTrue, RowCounter, RowFilter } from './scan.ts';
import { NumMatches, NumMatchesAndCount } from './state.ts';

/** Counts the rows of a dataset. */
export class Size extends StandardScanShareableAnalyzer<NumMatches, never> {
  readonly columns = [];
  override readonly where?: string;
  override readonly stateCodec = NumMatches.codec;

  constructor(options: WhereOptions = {}) {
    super('Size', '*', 'Dataset');
    this.where = options.where;
  }

  scan(data: Dataset<any>): Scan<NumMatches> {
    const counter = new RowCounter(new RowFilter(data, this.where));
    return {
      update: (scope) => counter.update(scope),
      result: () => new NumMatches(counter.result() ?? 0),
    };
  }

  toString(): string {
    return caseClass('Size', option(this.where));
  }
}

/** Counts matches in the rows an analyzer looks at, next to the number of those rows. */
function matchScan(
  filter: RowFilter,
  count: (scope: Scope, selected: Uint8Array | undefined) => { trues: number; known: number },
): Scan<NumMatchesAndCount> {
  const rows = new RowCounter(filter);
  let matches = 0;
  let known = 0;
  return {
    update: (scope) => {
      rows.update(scope);
      const counts = count(scope, filter.selected(scope));
      matches += counts.trues;
      known += counts.known;
    },
    result: () => {
      const total = rows.result();
      // NULL predicates do not match, but their rows belong in the denominator of a later merge.
      return total === undefined || (known === 0 && total === 0)
        ? undefined
        : new NumMatchesAndCount(matches, total, known > 0);
    },
  };
}

/** The share of values that are not NULL. */
export class Completeness<Column extends string = string> extends StandardScanShareableAnalyzer<
  NumMatchesAndCount,
  Column
> {
  readonly column: Column;
  readonly columns: readonly Column[];
  override readonly where?: string;
  readonly filteredRow?: FilteredRowOutcome;
  override readonly stateCodec = NumMatchesAndCount.codec;

  constructor(column: Column, options: WhereOptions & RowLevelOptions = {}) {
    super('Completeness', column);
    this.column = column;
    this.columns = [column];
    this.where = options.where;
    this.filteredRow = options.filteredRow;
  }

  override preconditions(): Precondition[] {
    return [hasColumn(this.column), isNotNested(this.column)];
  }

  scan(data: Dataset<any>): Scan<NumMatchesAndCount> {
    const column = columnOf(data, this.column);
    return matchScan(new RowFilter(data, this.where), (scope, selected) => ({
      trues: countPresent(scope.evaluate(column), selected),
      known: scope.length,
    }));
  }

  /** @internal */
  override rowLevelColumn(): RowOutcome {
    return {
      kind: 'outcome',
      resolve: (data) =>
        filteredOutcome(data, nullTest(columnOf(data, this.column), true), this, 'null'),
    };
  }

  override computeMetricFrom(state: NumMatchesAndCount | undefined): DoubleMetric {
    return state?.count === 0 && this.where !== undefined
      ? this.emptyMetric()
      : super.computeMetricFrom(state);
  }

  toString(): string {
    return caseClass('Completeness', this.column, option(this.where), optionsText(this));
  }
}

function countPresent({ nulls, length }: Vector, selected: Uint8Array | undefined): number {
  if (nulls === null && selected === undefined) {
    return length;
  }
  let count = 0;
  for (let i = 0; i < length; i++) {
    count += (selected === undefined ? 1 : selected[i]) & (nulls === null ? 1 : nulls[i] ^ 1);
  }
  return count;
}

/** Options of {@link Compliance}. */
export interface ComplianceOptions<Column extends string = string>
  extends WhereOptions,
    RowLevelOptions {
  /** Columns that have to exist for the predicate. */
  readonly columns?: readonly Column[];
}

/** The share of rows for which an SQL condition is true. */
export class Compliance<Column extends string = never> extends StandardScanShareableAnalyzer<
  NumMatchesAndCount,
  Column
> {
  readonly predicate: string;
  readonly columns: readonly Column[];
  override readonly where?: string;
  readonly filteredRow?: FilteredRowOutcome;
  override readonly stateCodec = NumMatchesAndCount.codec;

  /**
   * @param instance a name for the condition, which becomes the instance of the metric
   * @param predicate the condition in SQL
   */
  constructor(instance: string, predicate: string, options: ComplianceOptions<Column> = {}) {
    super('Compliance', instance);
    this.predicate = predicate;
    this.columns = options.columns ?? [];
    this.where = options.where;
    this.filteredRow = options.filteredRow;
  }

  override preconditions(): Precondition[] {
    return this.columns.map(hasColumn);
  }

  scan(data: Dataset<any>): Scan<NumMatchesAndCount> {
    const predicate = data.resolveCondition(this.predicate);
    return matchScan(new RowFilter(data, this.where), (scope, selected) =>
      countTrue(scope.evaluate(predicate), selected),
    );
  }

  /** @internal */
  override rowLevelColumn(): RowOutcome {
    return {
      kind: 'outcome',
      resolve: (data) =>
        filteredOutcome(data, data.resolveCondition(this.predicate), this, 'filtered'),
    };
  }

  override get key(): string {
    const { instance, predicate, columns, where } = this;
    // A comma can belong to the label, SQL expression or a column name.
    if (instance.includes(',') || predicate.includes(',') || where?.includes('),List(') ||
        columns.length > 1 || columns.some((column) => column === '' || column.includes(','))) {
      return JSON.stringify(['Compliance', instance, predicate, where, columns, optionsText(this)]);
    }
    return this.toString();
  }

  toString(): string {
    return caseClass(
      'Compliance',
      this.instance,
      this.predicate,
      option(this.where),
      list(this.columns),
      optionsText(this),
    );
  }
}

/**
 * The share of texts in which a pattern is found. A pattern given as a string is read as a Java
 * regular expression, the way Deequ and Spark do. A NULL counts as a text without a match.
 */
export class PatternMatch<Column extends string = string> extends StandardScanShareableAnalyzer<
  NumMatchesAndCount,
  Column
> {
  readonly column: Column;
  readonly columns: readonly Column[];
  readonly pattern: string | RegExp;
  override readonly where?: string;
  readonly filteredRow?: FilteredRowOutcome;
  override readonly stateCodec = NumMatchesAndCount.codec;

  constructor(
    column: Column,
    pattern: string | RegExp,
    options: WhereOptions & RowLevelOptions = {},
  ) {
    super('PatternMatch', column);
    this.column = column;
    this.columns = [column];
    this.pattern = pattern;
    this.where = options.where;
    this.filteredRow = options.filteredRow;
  }

  override preconditions(): Precondition[] {
    return [hasColumn(this.column), isString(this.column)];
  }

  #matches(data: Dataset<any>): Expression {
    const test = patternTest(this.pattern);
    return new VectorExpression(
      `matches ${JSON.stringify(patternIdentity(this.pattern))}`,
      [columnOf(data, this.column)],
      BOOLEAN,
      ([texts], length) => {
        const values = new Uint8Array(length);
        const { nulls } = texts;
        for (let i = 0; i < length; i++) {
          values[i] = (nulls === null || nulls[i] === 0) && test(texts.values[i] as string) ? 1 : 0;
        }
        return new BooleanVector(BOOLEAN, values);
      },
    );
  }

  scan(data: Dataset<any>): Scan<NumMatchesAndCount> {
    const matches = this.#matches(data);
    return matchScan(new RowFilter(data, this.where), (scope, selected) =>
      countTrue(scope.evaluate(matches), selected),
    );
  }

  /** @internal */
  override rowLevelColumn(): RowOutcome {
    return {
      kind: 'outcome',
      resolve: (data) => {
        const unknown = this.filteredRow === 'null' ? 'null' : 'keep';
        return filteredOutcome(data, this.#matches(data), this, unknown);
      },
    };
  }

  toString(): string {
    return caseClass(
      'PatternMatch',
      this.column,
      patternText(this.pattern),
      option(this.where),
      optionsText(this),
    );
  }

  override get key(): string {
    const { pattern, column, where, filteredRow } = this;
    const fields = ['PatternMatch', column, patternIdentity(pattern), where];
    if (filteredRow !== undefined) fields.push(filteredRow);
    return JSON.stringify(fields);
  }
}

/** Java pattern text can itself look like a JavaScript literal, including the slashes. */
function patternIdentity(pattern: string | RegExp): string | readonly [string, string] {
  return typeof pattern === 'string' ? pattern : [pattern.source, flagsOf(pattern)];
}

/** The text by which a pattern is known; flags are written in front as in Java. */
export function patternText(pattern: string | RegExp): string {
  if (typeof pattern === 'string') {
    return pattern;
  }
  const flags = [...pattern.flags].filter((flag) => 'ims'.includes(flag)).join('');
  return flags === '' ? pattern.source : `(?${flags})${pattern.source}`;
}

/** The flags that make a difference for a single test. */
export function flagsOf(pattern: RegExp): string {
  return pattern.flags.replace(/[dgy]/g, '');
}

/** Whether the first match in a text exists and is not empty. */
export function patternTest(pattern: string | RegExp): (text: string) => boolean {
  if (typeof pattern === 'string') {
    const regex = new JavaRegex(pattern);
    return (text) => {
      const match = regex.find(text, 0, false);
      return match !== undefined && match.end > match.start;
    };
  }
  const regex = new RegExp(pattern.source, flagsOf(pattern));
  return (text) => {
    const match = regex.exec(text);
    return match !== null && match[0] !== '';
  };
}
