import { quoted, unquoted } from '../analyzers/preconditions.ts';
import { type ColumnPath, pathParts } from '../data/column-path.ts';
import type { Dataset } from '../data/dataset.ts';
import { require } from '../errors.ts';
import { columnsOf, countSelected, Scope, selection } from '../sql/expression.ts';
import type { Schema } from '../types/schema.ts';

export interface ColumnOptions {
  /** Whether the column may be NULL. Default: true. */
  readonly isNullable?: boolean;
}

export interface StringColumnOptions extends ColumnOptions {
  readonly minLength?: number;
  readonly maxLength?: number;
  /**
   * A Java regular expression that has to occur in the value. The part it finds first must not be
   * empty.
   */
  readonly matches?: string;
}

export interface IntColumnOptions extends ColumnOptions {
  readonly minValue?: number;
  readonly maxValue?: number;
}

export interface DecimalColumnOptions extends ColumnOptions {
  /** The number of digits. */
  readonly precision: number;
  /** How many of the digits are after the point. */
  readonly scale: number;
}

export interface TimestampColumnOptions extends ColumnOptions {
  /** A pattern of Spark, such as `yyyy-MM-dd HH:mm:ss`. */
  readonly mask: string;
}

export interface StringColumnDefinition<Name = string> extends StringColumnOptions {
  readonly type: 'string';
  readonly name: Name;
}

export interface IntColumnDefinition<Name = string> extends IntColumnOptions {
  readonly type: 'int';
  readonly name: Name;
}

export interface DecimalColumnDefinition<Name = string> extends DecimalColumnOptions {
  readonly type: 'decimal';
  readonly name: Name;
}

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

/** What the columns of a table of texts have to look like. Every method returns a new schema. */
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
    return this.#with({ ...options, type: 'string', name });
  }

  /** Declares a column of integers of 32 bits. */
  withIntColumn<Name extends string>(
    name: Name,
    options: IntColumnOptions = {},
  ): RowLevelSchema<Definition | IntColumnDefinition<Name>> {
    for (const value of [options.minValue, options.maxValue]) {
      require(value === undefined || Number.isInteger(value), `${value} is not an integer`);
    }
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

interface CastTypes {
  readonly int: number;
  readonly decimal: string;
  readonly timestamp: Date;
}

type Casts<Definition extends ColumnDefinition> = {
  [D in Definition as D['type'] extends keyof CastTypes ? D['name'] : never]:
    | CastTypes[D['type'] & keyof CastTypes]
    | null;
};

/** A row after its columns were cast to the types of a schema. */
export type ValidRow<Row, Definition extends ColumnDefinition> = Omit<
  Row,
  keyof Casts<Definition>
> &
  Casts<Definition>;

export interface RowLevelSchemaValidationResult<Row extends object, Valid extends object> {
  /** The rows that fit the schema, with the columns cast to its types. */
  readonly validRows: Dataset<Valid>;
  readonly numValidRows: number;
  /** All other rows as they were. */
  readonly invalidRows: Dataset<Row>;
  readonly numInvalidRows: number;
}

/** Separates the rows of a table of texts that fit a schema from those that do not. */
export const RowLevelSchemaValidator = {
  async validate<Row extends object, Definition extends ColumnDefinition<ColumnPath<Row>>>(
    data: Dataset<Row>,
    schema: RowLevelSchema<Definition>,
  ): Promise<RowLevelSchemaValidationResult<Row, ValidRow<Row, Definition>>> {
    const { columnDefinitions } = schema;
    const conditions = columnDefinitions.flatMap((column) => conditionsOf(column, data.schema));
    const condition = conditions.length === 0 ? 'true' : conditions.join(' AND ');
    const isValid = data.resolveCondition(condition);
    let numRows = 0;
    let numValidRows = 0;
    for await (const batch of data.batches(columnsOf([isValid]))) {
      numRows += batch.length;
      numValidRows += countSelected(selection(new Scope(batch).evaluate(isValid)));
    }
    // The last definition of a column says what it is cast to.
    const byName = new Map(columnDefinitions.map((column) => [unquoted(column.name), column]));
    const casts = [...byName]
      .filter(([name, { type }]) => type !== 'string' && data.columns.includes(name))
      .map(([name, column]) => ({
        name,
        expression: data.resolve(castText(column, data.schema)),
      }));
    return {
      validRows: data.filter(isValid).withColumns(casts) as Dataset<any>,
      numValidRows,
      invalidRows: data.where(`(${condition}) IS NOT TRUE`),
      numInvalidRows: numRows - numValidRows,
    };
  },
};

/** The conditions for a column, in SQL. */
function conditionsOf(column: ColumnDefinition, schema: Schema): string[] {
  const value = sqlName(column.name, schema);
  const cast = castText(column, schema);
  const tests: string[] = [];
  switch (column.type) {
    case 'string':
      addLimits(tests, `length(${value})`, column.minLength, column.maxLength);
      if (column.matches !== undefined) {
        tests.push(`regexp_extract(${value}, ${literal(column.matches)}, 0) != ''`);
      }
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
function castText(column: ColumnDefinition, schema: Schema): string {
  const value = sqlName(column.name, schema);
  switch (column.type) {
    case 'string':
      return value;
    case 'int':
      return `CAST(${value} AS INT)`;
    case 'decimal':
      return `CAST(${value} AS DECIMAL(${column.precision}, ${column.scale}))`;
    case 'timestamp':
      return `CAST(unix_timestamp(${value}, ${literal(column.mask)}) AS TIMESTAMP)`;
  }
}

function sqlName(name: string, schema: Schema): string {
  return pathParts(schema, name).map(quoted).join('.');
}

function literal(text: string): string {
  return `'${text.replace(/[\\']/g, '\\$&')}'`;
}
