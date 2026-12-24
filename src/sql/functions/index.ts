import { collectionFunctions } from './collection.ts';
import { conditionalFunctions } from './conditional.ts';
import { csvFunctions } from './csv.ts';
import { datetimeFunctions } from './datetime.ts';
import { encodingFunctions } from './encoding.ts';
import { hashFunctions } from './hash.ts';
import { jsonFunctions } from './json.ts';
import { lambdaFunctions } from './lambda.ts';
import type { FunctionDefinition, FunctionLibrary } from './library.ts';
import { mapFunctions } from './maps.ts';
import { mathFunctions } from './math.ts';
import { miscFunctions } from './misc.ts';
import { regexFunctions } from './regex.ts';
import { sequenceFunctions } from './sequence.ts';
import { stringFunctions } from './string.ts';
import { timestampFunctions } from './timestamps.ts';

const LIBRARIES: readonly FunctionLibrary[] = [
  collectionFunctions,
  conditionalFunctions,
  csvFunctions,
  datetimeFunctions,
  encodingFunctions,
  hashFunctions,
  jsonFunctions,
  lambdaFunctions,
  mapFunctions,
  mathFunctions,
  miscFunctions,
  regexFunctions,
  sequenceFunctions,
  stringFunctions,
  timestampFunctions,
];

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
