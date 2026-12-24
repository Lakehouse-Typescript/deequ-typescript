/*
 * Type-checks and runs the TypeScript blocks of the README and the docs. A block that imports
 * `Dataset` starts a program that the following blocks go on with. A text block after it holds
 * what the program prints; `--update` writes it there.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const FOLDER = '.docs-check';
const MARK = '\u0001';
const IMPORT = /^import [^;]*;$/gm;

interface Program {
  readonly page: string;
  readonly file: string;
  readonly place: string;
  readonly parts: string[];
  /** What the program prints between two parts, if the page shows it. */
  readonly outputs: (string | undefined)[];
}

const pages = ['README.md', ...readdirSync('docs').map((name) => join('docs', name))];
const programs = pages.filter((page) => page.endsWith('.md')).flatMap(readPrograms);

rmSync(FOLDER, { recursive: true, force: true });
mkdirSync(FOLDER);
for (const { file, parts } of programs) {
  const imports = parts.flatMap((part) => part.match(IMPORT) ?? []);
  const body = parts.map((part) => `${part.replace(IMPORT, '')}\nconsole.log('${MARK}');`);
  const text = [...imports, ...body].join('\n');
  writeFileSync(join(FOLDER, file), `${text}\nexport {};\n`);
}
writeFileSync(
  join(FOLDER, 'tsconfig.json'),
  JSON.stringify({ extends: '../tsconfig.json', include: ['*.ts'], exclude: [] }),
);
if (spawnSync('npx', ['tsc', '-p', FOLDER], { stdio: 'inherit' }).status !== 0) {
  process.exit(1);
}

let failures = 0;
for (const { page, file, place, parts, outputs } of programs) {
  const args = ['--experimental-strip-types', '--no-warnings', join(FOLDER, file)];
  const { stdout, stderr } = spawnSync('node', args, { encoding: 'utf8' });
  if (stderr !== '') {
    failures++;
    console.log(`${place} fails\n${stderr}`);
    continue;
  }
  const printed = stdout.split(`${MARK}\n`);
  outputs.forEach((expected, i) => {
    if (expected !== undefined && printed[i].trimEnd() !== expected.trimEnd()) {
      failures++;
      console.log(`${place}, part ${i + 1} prints\n${printed[i]}\ninstead of\n${expected}\n`);
      if (process.argv.includes('--update')) {
        const text = readFileSync(page, 'utf8');
        const block = '```text\n';
        const at = text.indexOf(`${block}${expected}`, text.indexOf(parts[i])) + block.length;
        const rest = text.slice(at + expected.length);
        writeFileSync(page, `${text.slice(0, at)}${printed[i].trimEnd()}\n${rest}`);
      }
    }
  });
}
rmSync(FOLDER, { recursive: true });
console.log(`${programs.length} programs, ${failures} failed or printed something else`);
process.exitCode = failures === 0 ? 0 : 1;

function readPrograms(page: string): Program[] {
  const found: Program[] = [];
  const text = readFileSync(page, 'utf8');
  for (const { 1: language, 2: code, index } of text.matchAll(/^```(\w+)\n(.*?)^```$/gms)) {
    const line = text.slice(0, index).split('\n').length;
    const current = found.at(-1);
    if (language === 'ts' && (/^import [^;]*\bDataset\b/m.test(code) || current === undefined)) {
      const file = `${page.replace(/\W/g, '-')}-${line}.ts`;
      found.push({ page, file, place: `${page}:${line}`, parts: [code], outputs: [undefined] });
    } else if (language === 'ts') {
      current!.parts.push(code);
      current!.outputs.push(undefined);
    } else if (language === 'text' && current !== undefined) {
      current.outputs[current.outputs.length - 1] = code;
    }
  }
  return found;
}
