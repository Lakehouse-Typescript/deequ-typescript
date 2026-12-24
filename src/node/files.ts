import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RangeSource } from '../data/parquet.ts';
import { DeequError } from '../errors.ts';

/** The path of a file or folder, also as a `file:` URL. */
export type PathLike = string | URL;

/** What to do with a file that exists. */
export interface WriteOptions {
  /** Whether a file that exists is replaced; otherwise that is an error. Default: false. */
  readonly overwrite?: boolean;
}

export interface WriteBytesOptions extends WriteOptions {
  /** What the option is called for the caller, for the message of the error. */
  readonly optionName?: string;
}

/** Turns `file:` URLs into paths and rejects the ones of other file systems. */
export function toPath(path: PathLike): string {
  const text = String(path);
  if (/^file:/i.test(text)) {
    return fileURLToPath(text);
  }
  const [, scheme] = /^([a-z][\w+.-]+):\/\//i.exec(text) ?? [];
  if (scheme !== undefined) {
    throw new DeequError('UNSUPPORTED', `Only local files can be used, not ${scheme}: ${text}`);
  }
  return text;
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}

/** Awaits a file operation and gives undefined when there is no such file. */
export async function ifExists<Result>(operation: Promise<Result>): Promise<Result | undefined> {
  try {
    return await operation;
  } catch (error) {
    if (hasCode(error, 'ENOENT')) {
      return undefined;
    }
    throw error;
  }
}

/** The error for a file that is in the way; `option` is the setting that allows to replace it. */
export function alreadyExists(path: string, option: string, cause?: unknown): DeequError {
  return new DeequError('IO', `${path} already exists; ${option}: true replaces it`, { cause });
}

/** The bytes of a file, or undefined when it does not exist. */
export function readBytes(path: string): Promise<Uint8Array | undefined> {
  return ifExists(readFile(path));
}

/** Creates the folder in which a file is to be written. */
export async function createParent(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
}

/** A path next to a file for something that is not finished yet; Spark ignores such names. */
export function temporaryPath(path: string): string {
  return join(dirname(path), `.${randomUUID()}.tmp`);
}

/** Writes a file such that readers never see half of it when it replaces another. */
export async function writeBytes(
  path: string,
  data: Uint8Array | string,
  { overwrite = false, optionName = 'overwrite' }: WriteBytesOptions = {},
): Promise<void> {
  await createParent(path);
  if (!overwrite) {
    try {
      await writeFile(path, data, { flag: 'wx' });
    } catch (error) {
      throw hasCode(error, 'EEXIST') ? alreadyExists(path, optionName, error) : error;
    }
    await removeChecksum(path);
    return;
  }
  const temporary = temporaryPath(path);
  try {
    await writeFile(temporary, data, { flag: 'wx' });
    await removeChecksum(path);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/** Hadoop keeps a checksum next to its files and refuses to read a file that does not match. */
function removeChecksum(path: string): Promise<void> {
  return rm(join(dirname(path), `.${basename(path)}.crc`), { force: true });
}

/**
 * Writes a text, such as the JSON of a verification result, and a line end into a file. Fails
 * when the file exists, unless `overwrite` is set.
 */
export async function writeTextFile(
  path: PathLike,
  text: string,
  options: WriteOptions = {},
): Promise<void> {
  await writeBytes(toPath(path), `${text}\n`, options);
}

/** The files with data at a path: the file itself, or the parts in a folder that Spark wrote. */
export async function dataFiles(path: string): Promise<string[]> {
  const found = await ifExists(stat(path));
  if (found === undefined) {
    throw new DeequError('IO', `There is no file ${path}`);
  }
  if (!found.isDirectory()) {
    return [path];
  }
  const entries = (await readdir(path, { withFileTypes: true })).filter(
    ({ name }) => !name.startsWith('_') && !name.startsWith('.'),
  );
  if (entries.some((entry) => entry.isDirectory())) {
    throw new DeequError('UNSUPPORTED', `${path} contains folders; only files can be read`);
  }
  if (entries.length === 0) {
    throw new DeequError('IO', `There are no files with data in ${path}`);
  }
  return entries.map(({ name }) => join(path, name)).sort();
}

/** Gives access to parts of a file, which is only open while it is read. */
export async function openRange(path: string): Promise<RangeSource> {
  const { size } = await stat(path);
  return {
    name: path,
    size,
    async read(offset, length, signal) {
      signal?.throwIfAborted();
      const file = await open(path);
      try {
        const bytes = new Uint8Array(length);
        let filled = 0;
        while (filled < length) {
          const { bytesRead } = await file.read(bytes, filled, length - filled, offset + filled);
          if (bytesRead === 0) {
            throw new DeequError('IO', `${path} became shorter while it was read`);
          }
          filled += bytesRead;
        }
        return bytes;
      } finally {
        await file.close();
      }
    },
  };
}
