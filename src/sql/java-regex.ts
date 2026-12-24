import { SqlError } from '../errors.ts';

/** Compiles a java.util.regex pattern to a JavaScript one with the same matches. */
export function compileJavaRegex(pattern: string): RegExp {
  try {
    return new RegExp(pattern, 'u');
  } catch (error) {
    throw new SqlError(`Invalid regular expression '${pattern}'`, { cause: error });
  }
}
