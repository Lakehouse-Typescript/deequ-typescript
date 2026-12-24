import { formatDouble } from '../format.ts';
import { type JsonNode, JsonNumber, JsonObject } from './json-reader.ts';

const SHORT_ESCAPES: Readonly<Record<string, string>> = {
  '"': '\\"',
  '\\': '\\\\',
  '\b': '\\b',
  '\f': '\\f',
  '\n': '\\n',
  '\r': '\\r',
  '\t': '\\t',
};

/** Writes a character as `\\u` and four digits. */
export function escapeUnit(char: string): string {
  return `\\u${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
}

/** Puts a text into quotes with the escapes that Spark writes. */
export function quoteJson(text: string): string {
  return `"${text.replace(/["\\\0-\x1f]/g, (char) => SHORT_ESCAPES[char] ?? escapeUnit(char))}"`;
}

/** Quotes a text that was read before. Spark mostly escapes characters such as emoji then. */
export function quoteAgain(text: string): string {
  return quoteJson(text).replace(/[\ud800-\udfff]/g, escapeUnit);
}

/** Writes a double or float that is given as text; those that are no JSON numbers go in quotes. */
export function floatingJson(text: string): string {
  return /[Nn]/.test(text) ? `"${text}"` : text;
}

/** Writes a value that was read before. Numbers with a fraction or an exponent become doubles. */
export function writeJson(node: JsonNode, quote = quoteAgain): string {
  if (typeof node === 'string') {
    return quote(node);
  }
  if (node === null || typeof node === 'boolean') {
    return String(node);
  }
  if (node instanceof JsonNumber) {
    return node.isInteger
      ? String(BigInt(node.text))
      : floatingJson(formatDouble(Number(node.text)));
  }
  if (node instanceof JsonObject) {
    const fields = node.names.map(
      (name, i) => `${quote(name)}:${writeJson(node.values[i], quote)}`,
    );
    return `{${fields.join(',')}}`;
  }
  return `[${node.map((item) => writeJson(item, quote)).join(',')}]`;
}

/** Writes a value with a line for every field; numbers stay as they are. */
export function writePrettyJson(node: JsonNode, indent = '\n'): string {
  if (node instanceof JsonNumber) {
    return node.text;
  }
  if (node instanceof JsonObject) {
    const deeper = `${indent}  `;
    const fields = node.names.map(
      (name, i) => `${deeper}${quoteJson(name)} : ${writePrettyJson(node.values[i], deeper)}`,
    );
    return fields.length === 0 ? '{ }' : `{${fields.join(',')}${indent}}`;
  }
  if (Array.isArray(node)) {
    const items = node.map((item) => writePrettyJson(item, indent));
    return items.length === 0 ? '[ ]' : `[ ${items.join(', ')} ]`;
  }
  return typeof node === 'string' ? quoteJson(node) : String(node);
}
