import { DeequError } from './errors.ts';

export { DeequError, SqlError, type DeequErrorCode, isSqlError } from './errors.ts';

/** Match DeequError and optionally narrow its code. */
export function isDeequError<Code extends DeequError['code']>(
  error: unknown, code: Code, ...others: Code[]
): error is DeequError & { readonly code: Code };
export function isDeequError(
  error: unknown, ...codes: DeequError['code'][]
): error is DeequError;
export function isDeequError(
  error: unknown, ...codes: DeequError['code'][]
): error is DeequError {
  return error instanceof DeequError &&
    (codes.length === 0 || codes.includes(error.code));
}
