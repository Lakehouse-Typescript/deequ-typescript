import { SqlError } from '../../errors.ts';
import {
  BOOLEAN,
  type DataType,
  DATE,
  decimal,
  DOUBLE,
  INTEGER,
  LONG,
  sqlTypeName,
  STRING,
  structOf,
  TIMESTAMP,
} from '../../types/data-type.ts';
import { type Cell, wideCell } from '../../vector/vector.ts';
import { castCell, formatCell } from '../cast.ts';
import { UTC } from '../datetime.ts';
import { parseDecimal, toDecimal } from '../decimal.ts';
import { constantValue, Literal, RowExpression } from '../expression.ts';
import { type CsvFormat, type CsvValue, quoteCsv, splitCsvLine } from './csv-line.ts';
import { dateTimePattern } from './date-format.ts';
import { schemaArgument, schemaText } from './json-schema.ts';
import { FunctionLibrary, implicitCasts } from './library.ts';
import { trimBlanks } from './text.ts';
import { datetimeReader, datetimeWriter, TextOptions } from './text-options.ts';

/** Functions that read and write lines of CSV. */
const library = new FunctionLibrary();
export { library as csvFunctions };

const SEPARATORS: Readonly<Record<string, string>> = {
  '\\t': '\t',
  '\\r': '\r',
  '\\b': '\b',
  '\\f': '\f',
  '\\"': '"',
  "\\'": "'",
  '\\\\': '\\',
};

function formatOf(options: TextOptions, trims: boolean): CsvFormat {
  const separator = (options.text('sep') ?? options.text('delimiter') ?? ',').replace(
    /\\[^]?/g,
    (text) => {
      const char = SEPARATORS[text];
      if (char === undefined) {
        throw new SqlError(`'${text}' cannot separate values of CSV`);
      }
      return char;
    },
  );
  if (separator === '') {
    throw new SqlError('The separator of CSV must not be empty');
  }
  return {
    separator,
    quote: characterOf(options, 'quote', '"'),
    escape: characterOf(options, 'escape', '\\'),
    trimsStart: options.flag('ignoreLeadingWhiteSpace', trims),
    trimsEnd: options.flag('ignoreTrailingWhiteSpace', trims),
  };
}

/** A character from an option; an empty text switches it off, for which Spark takes NUL. */
function characterOf(options: TextOptions, name: string, otherwise: string): string {
  const text = options.text(name) ?? otherwise;
  if (text.length > 1) {
    throw new SqlError(`The option ${name} must be a single character`);
  }
  return text || '\0';
}

library.define('to_csv', {
  arity: [1, 2],
  build: ([value, given], { zone }) => {
    const { type } = value;
    const options = new TextOptions(given, zone);
    if (type.name === 'null') {
      return new Literal(STRING, null);
    }
    if (type.name !== 'struct') {
      throw new SqlError(`to_csv takes a struct, not ${sqlTypeName(type)}`);
    }
    const format = formatOf(options, true);
    const writers = type.fields.map((field) => writer(field.type, options));
    const ofNull = options.text('nullValue') ?? '';
    const ofEmpty = options.text('emptyValue') ?? '""';
    return new RowExpression('to_csv', [value], STRING, (row: readonly Cell[]) => {
      const texts = row.map((cell, i) =>
        cell === null ? ofNull : quoteCsv(writers[i](cell), format, i === 0) || ofEmpty,
      );
      const line = texts.join(format.separator);
      return line === '' ? null : line;
    });
  },
});

function writer(type: DataType, options: TextOptions): (cell: Cell) => string {
  switch (type.name) {
    case 'date':
    case 'timestamp':
    case 'timestamp_ntz':
      return datetimeWriter(type, options);
    case 'array':
    case 'map':
    case 'struct':
    case 'binary':
      throw new SqlError(`to_csv cannot write a field of type ${sqlTypeName(type)}`);
    default:
      return (cell) => formatCell(cell, type, UTC);
  }
}

library.define('from_csv', {
  arity: [2, 3],
  build: ([csv, schema, given], { zone }) => {
    const type = schemaArgument('from_csv', schema);
    if (type.name !== 'struct') {
      throw new SqlError(`CSV must be read as a struct, not ${sqlTypeName(type)}`);
    }
    const options = new TextOptions(given, zone);
    const { failsFast } = options;
    const corruptName = options.text('columnNameOfCorruptRecord') ?? '_corrupt_record';
    const format = formatOf(options, false);
    const texts = textReader(options);
    const readers = type.fields.map((field) =>
      field.name === corruptName ? undefined : reader(field.type, options),
    );
    const corruptPlace = readers.indexOf(undefined);
    if (corruptPlace >= 0 && type.fields[corruptPlace].type.name !== 'string') {
      throw new SqlError(`The field ${corruptName} for broken texts must be a string`);
    }
    const count = corruptPlace < 0 ? readers.length : readers.length - 1;
    const read = (line: string): Cell => {
      if (line === '') {
        return readers.map(() => null);
      }
      const values = splitCsvLine(line, format).map(texts);
      let isBroken = values.length !== count;
      let next = 0;
      const row = readers.map((convert) => {
        const text = convert && values[next++];
        if (text === undefined || text === null || !convert) {
          return null;
        }
        const cell = convert(text);
        isBroken ||= cell === undefined;
        return cell ?? null;
      });
      if (isBroken && failsFast) {
        throw new SqlError(`Malformed CSV: ${line}`);
      }
      return isBroken && corruptPlace >= 0
        ? row.with(corruptPlace, line.replace(/(?:\r?\n|\f)$/, ''))
        : row;
    };
    const args = implicitCasts('from_csv', [csv], [{ exactly: STRING }], zone);
    return new RowExpression('from_csv', args, type, read);
  },
});

/** Turns the values of a line into texts or NULL. */
function textReader(options: TextOptions): (value: CsvValue) => string | null {
  const ofNull = options.text('nullValue') ?? '';
  const ofEmpty = options.text('emptyValue') ?? '';
  return ({ text, isQuoted }) => {
    const shown = text === '' ? (isQuoted ? ofEmpty : ofNull) : text;
    return shown === ofNull ? null : shown;
  };
}

const RANGES = { byte: 8, short: 16, integer: 32, long: 64 } as const;

/** Reads a text as a type; undefined if it does not fit. */
function reader(type: DataType, options: TextOptions): (text: string) => Cell | undefined {
  switch (type.name) {
    case 'string':
      return (text) => text;
    case 'byte':
    case 'short':
    case 'integer':
    case 'long': {
      const bits = RANGES[type.name];
      return (text) => integerIn(text, bits);
    }
    case 'float':
    case 'double': {
      const read = floatingReader(options);
      return type.name === 'double'
        ? read
        : (text) => {
            const value = read(text);
            return value === undefined ? undefined : Math.fround(value);
          };
    }
    case 'boolean':
      return booleanIn;
    case 'decimal':
      return (text) => {
        const value = parseDecimal(text.replaceAll(',', ''));
        return (value && toDecimal(value, type)) ?? undefined;
      };
    case 'date':
    case 'timestamp':
    case 'timestamp_ntz': {
      const read = datetimeReader(type, options);
      return (text) => read(text) ?? undefined;
    }
    case 'interval':
      return (text) => castCell(text, STRING, type, UTC);
    default:
      throw new SqlError(`CSV cannot be read as ${sqlTypeName(type)}`);
  }
}

function integerIn(text: string, bits: number): number | bigint | undefined {
  const value = /^[+-]?\d+$/.test(text) ? BigInt(text.replace('+', '')) : undefined;
  return value !== undefined && BigInt.asIntN(bits, value) === value ? wideCell(value) : undefined;
}

function booleanIn(text: string): boolean | undefined {
  const word = text.toLowerCase();
  return word === 'true' ? true : word === 'false' ? false : undefined;
}

const FLOATING = /^[+-]?(?:NaN|Infinity|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?[dDfF]?)$/;

function floatingReader(options: TextOptions): (text: string) => number | undefined {
  const names = new Map([
    [options.text('positiveInf') ?? 'Inf', Number.POSITIVE_INFINITY],
    [options.text('negativeInf') ?? '-Inf', Number.NEGATIVE_INFINITY],
    [options.text('nanValue') ?? 'NaN', Number.NaN],
  ]);
  return (text) => {
    const trimmed = trimBlanks(text, 'both', 0);
    return (
      names.get(text) ??
      (FLOATING.test(trimmed) ? Number(trimmed.replace(/[dDfF]$/, '')) : undefined)
    );
  };
}

library.define('schema_of_csv', {
  arity: [1, 2],
  build: ([csv, given], { zone }) => {
    const line = csv.foldable && csv.type.name === 'string' ? constantValue(csv) : null;
    if (typeof line !== 'string' || line === '') {
      throw new SqlError('The argument of schema_of_csv must be a constant text');
    }
    const options = new TextOptions(given, zone);
    const values = splitCsvLine(line, formatOf(options, false)).map(textReader(options));
    const fields = values.map((text, i) => ({
      name: `_c${i}`,
      type: text === null || text === '' ? STRING : typeOf(text, options),
      nullable: true,
    }));
    return new Literal(STRING, schemaText(structOf(fields)));
  },
});

/** The first type that a value fits, from integers to strings. */
function typeOf(text: string, options: TextOptions): DataType {
  if (integerIn(text, 32) !== undefined) {
    return INTEGER;
  }
  if (integerIn(text, 64) !== undefined) {
    return LONG;
  }
  const value = parseDecimal(text);
  const precision = String(value?.unscaled).replace('-', '').length;
  if (value?.scale === 0 && precision <= 38) {
    return decimal(precision, 0);
  }
  if (floatingReader(options)(text) !== undefined) {
    return DOUBLE;
  }
  const datePattern = dateTimePattern(options.text('dateFormat') ?? 'yyyy-MM-dd', 'reading');
  if (options.flag('preferDate', true) && datePattern.parseLocal(text) !== undefined) {
    return DATE;
  }
  if (datetimeReader(TIMESTAMP, options)(text) != null) {
    return TIMESTAMP;
  }
  return booleanIn(text) === undefined ? STRING : BOOLEAN;
}
