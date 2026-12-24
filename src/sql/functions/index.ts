import { conditionalFunctions } from './conditional.ts';
import { datetimeFunctions } from './datetime.ts';
import type { FunctionDefinition, FunctionLibrary } from './library.ts';

const LIBRARIES: readonly FunctionLibrary[] = [conditionalFunctions, datetimeFunctions];

/** The definition of a scalar function; `name` is in lower case. */
export function findFunction(name: string): FunctionDefinition | undefined {
  for (const { functions } of LIBRARIES) {
    const found = functions.get(name);
    if (found) {
      return found;
    }
  }
  return undefined;
}

/** The names of all scalar functions, for suggestions in error messages. */
export function functionNames(): string[] {
  return LIBRARIES.flatMap(({ functions }) => [...functions.keys()]);
}
