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

/** A column name in SQL, in backticks only when it needs them. */
export function sqlName(column: string): string {
  const name = unquoted(column);
  return name === column && /^[a-zA-Z_]\w*$/.test(name) ? name : quoted(column);
}

/** Writes a text as an SQL literal. */
export function textLiteral(text: string): string {
  return `'${text.replace(/[\\']/g, '\\$&')}'`;
}
