import { patternTest } from '../analyzers/counts.ts';
import { noSuchColumn } from '../analyzers/preconditions.ts';
import { columnOf } from '../analyzers/scan.ts';
import { type ColumnName, Dataset } from '../data/dataset.ts';
import { require } from '../errors.ts';
import {
  booleanVector,
  castTo,
  columnsOf,
  countSelected,
  type Expression,
  Scope,
  selection,
  VectorExpression,
} from '../sql/expression.ts';
import { inverse } from '../sql/joins.ts';
import { quoted, textLiteral, unquoted } from '../sql/quote.ts';
import { BOOLEAN, STRING } from '../types/data-type.ts';

/** What every kind of column can be asked for. */
export interface ColumnOptions {
  /** Whether the column may be NULL. Default: true. */
  readonly isNullable?: boolean;
}

/** What the texts of a column have to look like. */
export interface StringColumnOptions extends ColumnOptions {
  /** The smallest accepted number of characters. */
  readonly minLength?: number;
  /** The largest accepted number of characters. */
  readonly maxLength?: number;
  /**
   * A regular expression that has to occur in the value, where the part it finds first must not
   * be empty. A string is read as a Java pattern.
   */
  readonly matches?: string | RegExp;
}

/** Between which bounds the integers of a column have to be. */
export interface IntColumnOptions extends ColumnOptions {
  /** The smallest accepted value. */
  readonly minValue?: number;
  /** The largest accepted value. */
  readonly maxValue?: number;
}

/** The size of the decimal numbers of a column. */
export interface DecimalColumnOptions extends ColumnOptions {
  /** The number of digits. */
  readonly precision: number;
  /** How many of the digits are after the point. */
  readonly scale: number;
}

/** How the timestamps of a column are written. */
export interface TimestampColumnOptions extends ColumnOptions {
  /** A pattern of Spark, such as `yyyy-MM-dd HH:mm:ss`. */
  readonly mask: string;
}

/** A column of texts in a {@link RowLevelSchema}. */
export interface StringColumnDefinition<Name = string> extends StringColumnOptions {
  readonly type: 'string';
  readonly name: Name;
}

/** A column of integers in a {@link RowLevelSchema}. */
export interface IntColumnDefinition<Name = string> extends IntColumnOptions {
  readonly type: 'int';
  readonly name: Name;
}

/** A column of decimal numbers in a {@link RowLevelSchema}. */
export interface DecimalColumnDefinition<Name = string> extends DecimalColumnOptions {
  readonly type: 'decimal';
  readonly name: Name;
}

/** A column of timestamps in a {@link RowLevelSchema}. */
export interface TimestampColumnDefinition<Name = string> extends TimestampColumnOptions {
  readonly type: 'timestamp';
  readonly name: Name;
}

/** What a {@link RowLevelSchema} asks of one column. */
export type ColumnDefinition<Name = string> =
  | StringColumnDefinition<Name>
  | IntColumnDefinition<Name>
  | DecimalColumnDefinition<Name>
  | TimestampColumnDefinition<Name>;

/**
 * What the columns of a table of texts have to look like. Every method returns a new schema. A
 * column can be declared several times; then all declarations have to hold, and the last one says
 * which type it gets.
 */
export class RowLevelSchema<Definition extends ColumnDefinition = never> {
  readonly columnDefinitions: readonly Definition[];

  constructor(columnDefinitions: readonly Definition[] = []) {
    this.columnDefinitions = columnDefinitions;
  }

  /** Declares a column of texts. */
  withStringColumn<Name extends string>(
    name: Name,
    options: StringColumnOptions = {},
  ): RowLevelSchema<Definition | StringColumnDefinition<Name>> {
    requireIntegers(options.minLength, options.maxLength);
    return this.#with({ ...options, type: 'string', name });
  }

  /** Declares a column of integers of 32 bits. */
  withIntColumn<Name extends string>(
    name: Name,
    options: IntColumnOptions = {},
  ): RowLevelSchema<Definition | IntColumnDefinition<Name>> {
    requireIntegers(options.minValue, options.maxValue);
    return this.#with({ ...options, type: 'int', name });
  }

  /** Declares a column of decimal numbers. */
  withDecimalColumn<Name extends string>(
    name: Name,
    options: DecimalColumnOptions,
  ): RowLevelSchema<Definition | DecimalColumnDefinition<Name>> {
    return this.#with({ ...options, type: 'decimal', name });
  }

  /** Declares a column of timestamps. */
  withTimestampColumn<Name extends string>(
    name: Name,
    options: TimestampColumnOptions,
  ): RowLevelSchema<Definition | TimestampColumnDefinition<Name>> {
    return this.#with({ ...options, type: 'timestamp', name });
  }

  #with<Added extends ColumnDefinition>(column: Added): RowLevelSchema<Definition | Added> {
    return new RowLevelSchema<Definition | Added>([...this.columnDefinitions, column]);
  }
}

function requireIntegers(...limits: readonly (number | undefined)[]): void {
  for (const limit of limits) {
    require(limit === undefined || Number.isInteger(limit), `${limit} is not an integer`);
  }
}

interface CastTypes {
  readonly int: number;
  readonly decimal: string;
  readonly timestamp: Date;
}

type Unquoted<Name extends string> = Name extends `\`${infer Inner}\`` ? Inner : Name;

type Casts<Definition extends ColumnDefinition> = {
  [D in Definition as D['type'] extends keyof CastTypes ? Unquoted<D['name']> : never]:
    | CastTypes[D['type'] & keyof CastTypes]
    | null;
};

/** A row after its columns were cast to the types of a schema. */
export type ValidRow<Row, Definition extends ColumnDefinition> = Omit<
  Row,
  keyof Casts<Definition>
> &
  Casts<Definition>;

/** The two parts of a table of texts, those that fit a schema and those to look at. */
export interface RowLevelSchemaValidationResult<Row extends object, Valid extends object> {
  /** The rows that fit the schema, with the columns cast to its types. */
  readonly validRows: Dataset<Valid>;
  /** How many rows fit the schema. */
  readonly numValidRows: number;
  /** All other rows as they were. */
  readonly invalidRows: Dataset<Row>;
  /** How many rows do not fit the schema. */
  readonly numInvalidRows: number;
}

/** Separates the rows of a table of texts that fit a schema from those that do not. */
export const RowLevelSchemaValidator = {
  /** Checks every row and casts the columns of those that fit. A NULL fits a nullable column. */
  async validate<
    Row extends object,
    Definition extends ColumnDefinition<ColumnName<Row> | `\`${string}\``>,
  >(
    rows: Dataset<Row> | Iterable<Row>,
    schema: RowLevelSchema<Definition>,
  ): Promise<RowLevelSchemaValidationResult<Row, ValidRow<Row, Definition>>> {
    const data = Dataset.from(rows);
    const columns = schema.columnDefinitions.map((column) => {
      const field = data.schema.field(unquoted(column.name));
      if (field === undefined) {
        throw noSuchColumn(column.name, data.schema);
      }
      return { ...column, name: field.name };
    });
    const isValid = fitsAll(data, columns);
    const isInvalid = new VectorExpression('invalid', [isValid], BOOLEAN, ([fits]) =>
      booleanVector(inverse(selection(fits))),
    );
    let numRows = 0;
    let numValidRows = 0;
    for await (const batch of data.batches(columnsOf([isValid]))) {
      numRows += batch.length;
      numValidRows += countSelected(selection(new Scope(batch).evaluate(isValid)));
    }
    const casts = [...new Map(columns.map((column) => [column.name, column])).values()]
      .filter(({ type }) => type !== 'string')
      .map((column) => ({ name: column.name, expression: data.resolve(castText(column)) }));
    return {
      validRows: data.filter(isValid).withColumns(casts) as Dataset<any>,
      numValidRows,
      invalidRows: data.filter(isInvalid),
      numInvalidRows: numRows - numValidRows,
    };
  },
};

/** Whether a row fits the declarations of all columns. */
function fitsAll(data: Dataset<any>, columns: readonly ColumnDefinition[]): Expression {
  const conditions = columns.flatMap(limitsOf);
  const tests = [
    data.resolveCondition(conditions.length === 0 ? 'true' : conditions.join(' AND ')),
    ...columns.flatMap((column) => patternOf(data, column)),
  ];
  return new VectorExpression('valid', tests, BOOLEAN, (vectors, length) => {
    const fits = new Uint8Array(length).fill(1);
    for (const passed of vectors.map(selection)) {
      for (let i = 0; i < length; i++) {
        fits[i] &= passed[i];
      }
    }
    return booleanVector(fits);
  });
}

/** Whether the texts of a column are NULL or match its pattern, if it has one. */
function patternOf(data: Dataset<any>, column: ColumnDefinition): Expression[] {
  if (column.type !== 'string' || column.matches === undefined) {
    return [];
  }
  const { matches: pattern } = column;
  const test = patternTest(pattern);
  const text = castTo(columnOf(data, quoted(column.name)), STRING, data.timeZone);
  const name = `matches ${typeof pattern === 'string' ? textLiteral(pattern) : pattern}`;
  return [
    new VectorExpression(name, [text], BOOLEAN, ([texts], length) => {
      const matches = new Uint8Array(length);
      for (let i = 0; i < length; i++) {
        matches[i] = texts.nulls?.[i] === 1 || test(texts.values[i] as string) ? 1 : 0;
      }
      return booleanVector(matches);
    }),
  ];
}

/** The conditions for a column except its pattern, in SQL. */
function limitsOf(column: ColumnDefinition): string[] {
  const value = quoted(column.name);
  const cast = castText(column);
  const tests: string[] = [];
  switch (column.type) {
    case 'string':
      addLimits(tests, `length(${value})`, column.minLength, column.maxLength);
      break;
    case 'int':
      tests.push(`${cast} IS NOT NULL`);
      addLimits(tests, cast, column.minValue, column.maxValue);
      break;
    default:
      tests.push(`${cast} IS NOT NULL`);
  }
  const conditions = tests.map((test) => `(${value} IS NULL OR ${test})`);
  return column.isNullable === false ? [`${value} IS NOT NULL`, ...conditions] : conditions;
}

function addLimits(tests: string[], value: string, least?: number, most?: number): void {
  if (least !== undefined) {
    tests.push(`${value} >= ${least}`);
  }
  if (most !== undefined) {
    tests.push(`${value} <= ${most}`);
  }
}

/** The value of a column in the type of the schema, in SQL. */
function castText(column: ColumnDefinition): string {
  const value = quoted(column.name);
  switch (column.type) {
    case 'string':
      return value;
    case 'int':
      return `CAST(${value} AS INT)`;
    case 'decimal':
      return `CAST(${value} AS DECIMAL(${column.precision}, ${column.scale}))`;
    case 'timestamp':
      return `to_timestamp(${value}, ${textLiteral(column.mask)})`;
  }
}
