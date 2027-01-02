/** Every code a {@link DeequError} can carry. */
export type DeequErrorCode =
  | 'EMPTY_STATE'
  | 'ILLEGAL_ANALYZER_PARAMETER'
  | 'INVALID_ARGUMENT'
  | 'INVALID_DATA'
  | 'INVALID_RULESET'
  | 'INVALID_SQL'
  | 'IO'
  | 'METRIC_CALCULATION'
  | 'MISSING_STATES'
  | 'NO_COLUMNS_SPECIFIED'
  | 'NO_SUCH_COLUMN'
  | 'NUMBER_OF_SPECIFIED_COLUMNS'
  | 'REUSING_NOT_POSSIBLE_RESULTS_MISSING'
  | 'UNSUPPORTED'
  | 'WRONG_COLUMN_TYPE';

/** Base class of every error this package throws or stores on a failed metric. */
export class DeequError extends Error {
  /** A stable identifier to branch on; the message is meant for people. */
  readonly code: DeequErrorCode;

  constructor(code: DeequErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

/** A SQL expression or query that cannot be parsed or resolved. */
export class SqlError extends DeequError {
  constructor(message: string, options?: ErrorOptions) {
    super('INVALID_SQL', message, options);
  }
}

/** Throws an `INVALID_ARGUMENT` error unless the condition holds. */
export function require(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new DeequError('INVALID_ARGUMENT', message);
  }
}

/** The message of anything that was thrown. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Wraps anything that was thrown in an Error. */
export function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/** Explains an overflow of the call stack; any other error stays as it is. */
export function depthError(error: unknown): unknown {
  // The messages of V8 and WebKit, and of Firefox.
  const isOverflow =
    error instanceof Error &&
    (error.message === 'Maximum call stack size exceeded.' ||
      error.message === 'Maximum call stack size exceeded' ||
      error.message === 'too much recursion');
  return isOverflow ? new SqlError('The SQL is nested too deeply', { cause: error }) : error;
}

export function isSqlError<Value extends SqlError['code']>(
  error: unknown, code: Value, ...others: Value[]
): error is SqlError & { readonly code: Value };
export function isSqlError(error: unknown, ...codes: SqlError['code'][]): error is SqlError;
export function isSqlError(error: unknown, ...codes: SqlError['code'][]): error is SqlError {
  return error instanceof SqlError &&
    (codes.length === 0 || codes.includes(error.code));
}
