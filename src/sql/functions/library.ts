import { SqlError } from '../../errors.ts';
import { type DataType, sameType, sqlTypeName } from '../../types/data-type.ts';
import type { Vector } from '../../vector/vector.ts';
import type { ArithmeticOperator } from '../arithmetic.ts';
import type { CallExpr, Expr } from '../ast.ts';
import { type Expected, implicitType } from '../coercion.ts';
import type { TimeZone } from '../datetime.ts';
import {
  castTo,
  Expression,
  Literal,
  RowExpression,
  type RowKernel,
  type RowOptions,
  type Scope,
  VolatileExpression,
} from '../expression.ts';

/** What a function can ask for while its call is resolved. */
export interface FunctionContext {
  readonly zone: TimeZone;
  /** The time the query started in microseconds since 1970, the same for every row. */
  readonly now: number;
  /** Compares two values after bringing them to a common type. */
  compare(op: '=' | '<=>', left: Expression, right: Expression): Expression;
  /** Applies an operator with the same type rules as in an expression. */
  arithmetic(op: ArithmeticOperator, left: Expression, right: Expression): Expression;
  /** Calls another function with resolved arguments. */
  call(name: string, args: readonly Expression[]): Expression;
  /** Resolves an argument that was passed on unresolved. */
  bind(expr: Expr): Expression;
  /** Resolves the body of a lambda whose parameters have the given types. */
  bindLambda(expr: Expr, parameters: readonly DataType[]): Lambda;
}

/** A resolved lambda; its parameters are extra columns behind those of the input. */
export interface Lambda {
  readonly body: Expression;
  /** The number of parameters the lambda declares. */
  readonly arity: number;
  /** The position of the first parameter among the columns that `body` reads. */
  readonly offset: number;
}

export interface FunctionDefinition {
  /** The least and the most arguments. */
  readonly arity: readonly [number, number];
  /** Builds the expression from resolved arguments. */
  readonly build?: (args: readonly Expression[], context: FunctionContext) => Expression;
  /** Builds the expression from the call as written, for functions that take lambdas or names. */
  readonly special?: (call: CallExpr, context: FunctionContext) => Expression;
}

export type ResultType = DataType | ((types: readonly DataType[]) => DataType);

export interface ScalarOptions extends RowOptions {
  /** How many of the parameters may be left out, counted from the end. */
  readonly optional?: number;
}

/** A group of functions that belong together. */
export class FunctionLibrary {
  readonly functions = new Map<string, FunctionDefinition>();

  /** Adds a function under one or more names. */
  define(names: string | readonly string[], definition: FunctionDefinition): void {
    const { build } = definition;
    const complete: FunctionDefinition = build
      ? { ...definition, build: (args, context) => withConstants(build(args, context), args) }
      : definition;
    for (const name of typeof names === 'string' ? [names] : names) {
      this.functions.set(name, complete);
    }
  }

  /**
   * Adds a function that is computed row by row. Arguments are cast to the expected types; the
   * result type is fixed or follows from the types of the cast arguments.
   */
  scalar(
    names: string | readonly string[],
    parameters: readonly Expected[],
    result: ResultType,
    kernel: RowKernel,
    options: ScalarOptions = {},
  ): void {
    this.scalarFor(names, parameters, result, () => kernel, options);
  }

  /** Like {@link scalar}, for a function that depends on the argument types or the time zone. */
  scalarFor(
    names: string | readonly string[],
    parameters: readonly Expected[],
    result: ResultType,
    kernel: (types: readonly DataType[], context: FunctionContext) => RowKernel,
    options: ScalarOptions = {},
  ): void {
    const name = typeof names === 'string' ? names : names[0];
    this.define(names, {
      arity: [parameters.length - (options.optional ?? 0), parameters.length],
      build: (given, context) => {
        const args = implicitCasts(name, given, parameters, context.zone);
        const types = args.map((arg) => arg.type);
        const type = typeof result === 'function' ? result(types) : result;
        return new RowExpression(name, args, type, kernel(types, context), options);
      },
    });
  }
}

/** A call with constant arguments that its function has read in advance. */
class ConstantsExpression extends Expression {
  readonly type: DataType;
  readonly children: readonly Expression[];
  readonly key: string;
  readonly #call: Expression;

  constructor(call: Expression, constants: readonly Expression[]) {
    super();
    this.type = call.type;
    this.children = [...call.children, ...constants];
    this.key = `${call.key}[${constants.map((constant) => constant.key).join(',')}]`;
    this.#call = call;
  }

  compute(scope: Scope): Vector {
    return this.#call.compute(scope);
  }
}

/**
 * Makes sure that the key of a call names all of its constant arguments. Functions often leave
 * them out of the children, and calls with equal keys are computed only once.
 */
function withConstants(call: Expression, args: readonly Expression[]): Expression {
  if (call instanceof Literal || call instanceof VolatileExpression || args.includes(call)) {
    return call;
  }
  const constants = new Set(args.filter((arg) => arg.foldable));
  const search = (part: Expression): void => {
    if (constants.size > 0 && !constants.delete(part) && !args.includes(part)) {
      part.children.forEach(search);
    }
  };
  search(call);
  return constants.size === 0 ? call : new ConstantsExpression(call, [...constants]);
}

/** Casts arguments to what a function expects, or reports the first one that does not fit. */
export function implicitCasts(
  name: string,
  args: readonly Expression[],
  parameters: readonly Expected[],
  zone: TimeZone,
): Expression[] {
  return args.map((arg, i) => implicitCast(name, arg, parameters[i], i, zone));
}

export function implicitCast(
  name: string,
  arg: Expression,
  expected: Expected,
  position: number,
  zone: TimeZone,
): Expression {
  const type = implicitType(arg.type, expected);
  if (!type) {
    throw new SqlError(
      `Argument ${position + 1} of ${name} cannot be of type ${sqlTypeName(arg.type)}`,
    );
  }
  return sameType(type, arg.type) ? arg : castTo(arg, type, zone);
}
