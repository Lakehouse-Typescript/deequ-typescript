import { SqlError } from '../../errors.ts';
import { type JsonNode, JsonObject } from './json-reader.ts';
import { quoteAgain, quoteJson, writeJson } from './json-writer.ts';

/** A step into a JSON value: to a field, to an element or to all elements. */
type Step =
  | { readonly kind: 'field'; readonly name: string }
  | { readonly kind: 'element'; readonly index: number }
  | { readonly kind: 'elements' }
  /** `.*` is a valid step, but Spark never finds anything with it. */
  | { readonly kind: 'fields' };

const STEP =
  /\s*(\.\*|\['\*'\])|\.\s*([^.[]+)|\s*\['\s*([^'?]+)'\]|\[(\*|\s*\d+)\]/y;

const LONG_MAX = 2n ** 63n - 1n;

/** Splits a path such as `$.a[0]['b']` into steps; undefined if it is not valid. */
export function parseJsonPath(path: string): Step[] | undefined {
  if (!path.startsWith('$')) {
    return undefined;
  }
  const steps: Step[] = [];
  let at = 1;
  while (at < path.length) {
    STEP.lastIndex = at;
    const match = STEP.exec(path);
    if (!match) {
      return path.slice(at).trim() === '' ? steps : undefined;
    }
    steps.push(stepOf(match));
    at = STEP.lastIndex;
  }
  return steps;
}

function stepOf([, all, dotted, quoted, index]: RegExpExecArray): Step {
  if (all !== undefined) {
    return { kind: 'fields' };
  }
  if (index === undefined) {
    return { kind: 'field', name: dotted ?? quoted };
  }
  if (index === '*') {
    return { kind: 'elements' };
  }
  if (BigInt(index) > LONG_MAX) {
    throw new SqlError(`The index ${index} in a JSON path is too large`);
  }
  return { kind: 'element', index: Number(index) };
}

/** How values are written: strings as they are, values as JSON, or arrays without brackets. */
type Style = 'raw' | 'quoted' | 'flat';

interface Output {
  readonly parts: string[];
  readonly quote: (text: string) => string;
}

/** Finds what a path points to and writes it the way `get_json_object` does. */
export function selectJson(root: JsonNode, steps: readonly Step[]): string | null {
  const output: Output = { parts: [], quote: quoteAgain };
  return select(root, steps, 0, 'raw', output) ? output.parts.join(' ') : null;
}

/** Writes what the steps from a position on lead to and tells whether anything was found. */
function select(
  node: JsonNode,
  steps: readonly Step[],
  at: number,
  style: Style,
  output: Output,
): boolean {
  if (at === steps.length) {
    if (style === 'flat' && Array.isArray(node)) {
      return selectAll(node, steps, at, style, output) > 0;
    }
    if (style === 'raw' && typeof node === 'string') {
      output.parts.push((output.parts.pop() ?? '') + node);
    } else {
      output.parts.push(writeJson(node, output.quote));
    }
    return true;
  }
  const step = steps[at];
  if (node instanceof JsonObject && step.kind === 'field') {
    return node.names.some(
      (name, i) =>
        name === step.name &&
        node.values[i] !== null &&
        select(node.values[i], steps, at + 1, style, output),
    );
  }
  if (!Array.isArray(node)) {
    return false;
  }
  if (step.kind === 'element') {
    const next = steps[at + 1]?.kind === 'elements' ? 'quoted' : style;
    return step.index < node.length && select(node[step.index], steps, at + 1, next, output);
  }
  return step.kind === 'elements' && selectElements(node, steps, at, style, output);
}

function selectElements(
  nodes: readonly JsonNode[],
  steps: readonly Step[],
  at: number,
  style: Style,
  { parts, quote }: Output,
): boolean {
  if (steps[at + 1]?.kind === 'elements') {
    const inner: Output = { parts: [], quote };
    const count = selectAll(nodes, steps, at + 2, 'flat', inner);
    parts.push(`[${inner.parts.join(',')}]`);
    return count > 0;
  }
  const inner: Output = { parts: [], quote: style === 'quoted' ? quote : quoteJson };
  const count = selectAll(nodes, steps, at + 1, style === 'flat' ? 'flat' : 'quoted', inner);
  if (count > 1 || style === 'quoted') {
    parts.push(`[${inner.parts.join(',')}]`);
  } else if (count === 1) {
    parts.push(inner.parts.join(','));
  }
  return count > 0;
}

/** Selects from every value and counts those in which something was found. */
function selectAll(
  nodes: readonly JsonNode[],
  steps: readonly Step[],
  at: number,
  style: Style,
  output: Output,
): number {
  let count = 0;
  for (const node of nodes) {
    count += Number(select(node, steps, at, style, output));
  }
  return count;
}
