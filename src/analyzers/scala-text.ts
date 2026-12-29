import { formatDouble } from '../sql/format.ts';

/**
 * Analyzers print themselves like the Scala case classes of Deequ, because these texts are part of
 * constraint names and decide the names of state files.
 */
export function caseClass(name: string, ...fields: readonly string[]): string {
  return `${name}(${fields.join(',')})`;
}

/** Keep the Scala display name while distinguishing separators inside column names. */
export function columnKey(text: string, columns: readonly string[], where?: string): string {
  return columns.some((name) => name === '' || name.includes(','))
    ? JSON.stringify([text, columns, where])
    : text;
}

export function option(value: string | undefined): string {
  return value === undefined ? 'None' : `Some(${value})`;
}

export function list(values: readonly string[]): string {
  return `List(${values.join(', ')})`;
}

export { formatDouble as double };

const ids = new WeakMap<object, number>();
let lastId = 0;

/** A text that differs between any two objects, to compare functions and datasets by identity. */
export function identity(value: object): string {
  let id = ids.get(value);
  if (id === undefined) {
    id = ++lastId;
    ids.set(value, id);
  }
  return `@${id}`;
}
