import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { fromParquet } from '../../src/data/parquet.ts';

test('Parquet files fail with a clear error when the package for them is missing', async () => {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'parquet-typescript') {
        throw new Error('Cannot find package');
      }
      return nextResolve(specifier, context);
    },
  });
  try {
    await assert.rejects(fromParquet(new Uint8Array()), {
      code: 'UNSUPPORTED',
      message: 'Parquet files need the package parquet-typescript, which is not installed',
    });
  } finally {
    hooks.deregister();
  }
});
