import { SqlError } from '../../errors.ts';
import {
  arrayOf,
  type DataType,
  INTEGER,
  sqlTypeName,
  STRING,
} from '../../types/data-type.ts';
import type { Cell, MapCell } from '../../vector/vector.ts';
import { formatCell } from '../cast.ts';
import { UTC } from '../datetime.ts';
import { constantValue, Literal, RowExpression } from '../expression.ts';
import { formatDouble, formatFloat } from '../format.ts';
import { toPlainBase64 } from './encoding.ts';
import { JsonConverter } from './json-convert.ts';
import { parseJsonPath, selectJson } from './json-path.ts';
import { isBlankJson, JsonObject, type JsonRules, readJson } from './json-reader.ts';
import { inferJsonType, schemaArgument, schemaText } from './json-schema.ts';
import { escapeUnit, floatingJson, quoteJson, writePrettyJson } from './json-writer.ts';
import { FunctionLibrary, implicitCasts } from './library.ts';
import { remember } from './regex.ts';
import { datetimeWriter, TextOptions } from './text-options.ts';

/** Functions that read and write JSON texts. */
const library = new FunctionLibrary();
export { library as jsonFunctions };

/** What the functions without options accept. */
const LOOSE_RULES: JsonRules = { allowSingleQuotes: true, allowUnquotedControlChars: true };

library.scalarFor(
  'get_json_object',
  [{ exactly: STRING }, { exactly: STRING }],
  STRING,
  () => {
    const stepsOf = remember(parseJsonPath);
    return (json: string, path: string) => {
      const steps = stepsOf(path);
      const root = steps && readJson(json, LOOSE_RULES);
      return root === undefined || !steps ? null : selectJson(root, steps);
    };
  },
);

library.scalar('json_array_length', [{ exactly: STRING }], INTEGER, (json: string) => {
  const root = readJson(json, LOOSE_RULES);
  return Array.isArray(root) ? root.length : null;
});

library.scalar('json_object_keys', [{ exactly: STRING }], arrayOf(STRING), (json: string) => {
  const root = readJson(json, LOOSE_RULES);
  return root instanceof JsonObject ? root.names : null;
});

function rulesOf(options: TextOptions): JsonRules {
  return {
    allowComments: options.flag('allowComments'),
    allowUnquotedFieldNames: options.flag('allowUnquotedFieldNames'),
    allowSingleQuotes: options.flag('allowSingleQuotes', true),
    allowNumericLeadingZeros: options.flag('allowNumericLeadingZeros'),
    allowNonNumericNumbers: options.flag('allowNonNumericNumbers', true),
    allowBackslashEscapingAnyCharacter: options.flag('allowBackslashEscapingAnyCharacter'),
    allowUnquotedControlChars: options.flag('allowUnquotedControlChars'),
  };
}

library.define('from_json', {
  arity: [2, 3],
  build: ([json, schema, given], { zone }) => {
    const type = schemaArgument('from_json', schema);
    checkSchema(type);
    const options = new TextOptions(given, zone);
    const args = implicitCasts('from_json', [json], [{ exactly: STRING }], zone);
    return new RowExpression(`from_json ${schemaText(type)}`, args, type, reader(type, options));
  },
});

function checkSchema(type: DataType): void {
  if (type.name !== 'struct' && type.name !== 'array' && type.name !== 'map') {
    throw new SqlError(`JSON holds a struct, an array or a map, not ${sqlTypeName(type)}`);
  }
  if (hasOtherKeys(type)) {
    throw new SqlError('A map that is read from JSON must have strings as keys');
  }
}

function hasOtherKeys(type: DataType): boolean {
  switch (type.name) {
    case 'array':
      return hasOtherKeys(type.element);
    case 'map':
      return type.key.name !== 'string' || hasOtherKeys(type.value);
    case 'struct':
      return type.fields.some((field) => hasOtherKeys(field.type));
    default:
      return false;
  }
}

function reader(type: DataType, options: TextOptions): (json: string) => Cell {
  const rules = rulesOf(options);
  const { failsFast } = options;
  const corruptName = options.text('columnNameOfCorruptRecord') ?? '_corrupt_record';
  const corruptPlace =
    type.name === 'struct' ? type.fields.findLastIndex((field) => field.name === corruptName) : -1;
  if (type.name === 'struct' && corruptPlace >= 0) {
    if (type.fields[corruptPlace].type.name !== 'string') {
      throw new SqlError(`The field ${corruptName} for broken texts must be a string`);
    }
  }
  const converter = new JsonConverter(type, options, corruptPlace);
  return (json) => {
    if (isBlankJson(json)) {
      return null;
    }
    const { cell, isBroken } = converter.convert(readJson(json, rules));
    if (isBroken && failsFast) {
      throw new SqlError(`Malformed JSON: ${json}`);
    }
    return isBroken && corruptPlace >= 0
      ? (cell as readonly Cell[]).with(corruptPlace, json)
      : cell;
  };
}

library.define('schema_of_json', {
  arity: [1, 2],
  build: ([json, given], { zone }) => {
    const text = json.foldable && json.type.name === 'string' ? constantValue(json) : null;
    if (typeof text !== 'string') {
      throw new SqlError('The argument of schema_of_json must be a constant text');
    }
    const options = new TextOptions(given, zone);
    const node = isBlankJson(text) ? null : readJson(text, rulesOf(options));
    if (node === undefined) {
      throw new SqlError(`Malformed JSON: ${text}`);
    }
    return new Literal(STRING, schemaText(inferJsonType(node, options)));
  },
});

library.define('to_json', {
  arity: [1, 2],
  build: ([value, given], { zone }) => {
    const { type } = value;
    const options = new TextOptions(given, zone);
    if (type.name === 'null') {
      return new Literal(STRING, null);
    }
    if (type.name !== 'struct' && type.name !== 'array' && type.name !== 'map') {
      throw new SqlError(`to_json takes a struct, an array or a map, not ${sqlTypeName(type)}`);
    }
    return new RowExpression('to_json', [value], STRING, writer(type, options));
  },
});

/** Writes a value that is not NULL. */
type Writer = (cell: Cell) => string;

function writer(type: DataType, options: TextOptions): Writer {
  const write = writerFor(type, options);
  const isPretty = options.flag('pretty');
  const isAscii = options.flag('writeNonAsciiCharacterAsCodePoint');
  return (cell) => {
    let text = write(cell);
    if (isPretty) {
      text = writePrettyJson(readJson(text, {}) ?? null);
    }
    return isAscii ? escapeOthers(text) : text;
  };
}

function escapeOthers(text: string): string {
  return text.replace(/[^\0-\x7f]/g, escapeUnit);
}

function writerFor(type: DataType, options: TextOptions): Writer {
  switch (type.name) {
    case 'boolean':
    case 'byte':
    case 'short':
    case 'integer':
    case 'long':
      return String;
    case 'float':
      return (cell) => floatingJson(formatFloat(cell as number));
    case 'double':
      return (cell) => floatingJson(formatDouble(cell as number));
    case 'decimal':
      return (cell) => formatCell(cell, type, UTC);
    case 'string':
      return (cell) => quoteJson(cell as string);
    case 'binary':
      return (cell) => `"${toPlainBase64(cell as Uint8Array)}"`;
    case 'date':
    case 'timestamp':
    case 'timestamp_ntz': {
      const write = datetimeWriter(type, options);
      return (cell) => quoteJson(write(cell));
    }
    case 'array': {
      const write = orNull(writerFor(type.element, options));
      return (cell) => `[${(cell as readonly Cell[]).map(write).join(',')}]`;
    }
    case 'map': {
      const write = orNull(writerFor(type.value, options));
      const nameOf = keyWriter(type.key);
      return (cell) => {
        const { keys, values } = cell as MapCell;
        const fields = keys.map((key, i) => `${quoteJson(nameOf(key))}:${write(values[i])}`);
        return `{${fields.join(',')}}`;
      };
    }
    case 'struct': {
      const writers = type.fields.map((field) => orNull(writerFor(field.type, options)));
      const names = type.fields.map((field) => `${quoteJson(field.name)}:`);
      const keepsNulls = !options.flag('ignoreNullFields', true);
      return (cell) => {
        const parts: string[] = [];
        for (const [i, item] of (cell as readonly Cell[]).entries()) {
          if (item !== null || keepsNulls) {
            parts.push(names[i] + writers[i](item));
          }
        }
        return `{${parts.join(',')}}`;
      };
    }
    default:
      return (cell) => quoteJson(formatCell(cell, type, options.zone));
  }
}

function orNull(write: Writer): Writer {
  return (cell) => (cell === null ? 'null' : write(cell));
}

/** Spark shows the keys of a map as it stores them: dates as days, timestamps as microseconds. */
function keyWriter(type: DataType): Writer {
  const isCount =
    type.name === 'date' || type.name === 'timestamp' || type.name === 'timestamp_ntz';
  return isCount ? String : (cell) => formatCell(cell, type, UTC);
}
