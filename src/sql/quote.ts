/** Removes the backticks around a quoted column name. */
export function unquoted(column: string): string {
  return column.length > 1 && column.startsWith('`') && column.endsWith('`')
    ? column.slice(1, -1).replaceAll('``', '`')
    : column;
}

/** Writes a column name so that SQL reads it as one name. */
export function quoted(column: string): string {
  return `\`${unquoted(column).replaceAll('`', '``')}\``;
}

/** Names that mean something else than a column when they stand alone in an expression. */
const KEYWORDS = new Set(['true', 'false', 'null', 'not', 'case', 'select', 'with']);

/** A column name in SQL, in backticks only when it needs them. */
export function sqlName(column: string): string {
  const name = unquoted(column);
  const isPlain = /^[a-zA-Z_]\w*$/.test(name) && !KEYWORDS.has(name.toLowerCase());
  return name === column && isPlain ? name : quoted(column);
}

/** Writes a text as an SQL literal. */
export function textLiteral(text: string): string {
  return `'${text.replace(/[\\']/g, '\\$&')}'`;
}
