import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { fileURLToPath } from 'node:url';

/** Creates functions that give new empty folders, which are deleted after the tests of the file. */
export function temporaryFolders(): () => Promise<string> {
  const folders: string[] = [];
  after(() => Promise.all(folders.map((folder) => rm(folder, { recursive: true, force: true }))));
  return async () => {
    const folder = await mkdtemp(join(tmpdir(), 'deequ-'));
    folders.push(folder);
    return folder;
  };
}

/** The path of a file that the Scala version of Deequ, Spark or pyarrow has written. */
export function fixture(name: string): string {
  return fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
}
