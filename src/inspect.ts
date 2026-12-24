/** The method that Node.js calls to print an object with `console.log`. */
export const INSPECT: unique symbol = Symbol.for('nodejs.util.inspect.custom') as never;

type Inspect = (value: unknown, options: object) => string;

/** Prints an object as its name and the plain values it stands for. */
export function inspected(
  object: { toJSON(): unknown },
  options: object,
  inspect: Inspect,
): string {
  return `${object.constructor.name} ${inspect(object.toJSON(), options)}`;
}
