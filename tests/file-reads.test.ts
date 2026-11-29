import { expect, test } from 'bun:test';
import { chmod, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assertObject } from '../src/values.ts';
import { commitFixture, commitPaths, git, recordFile } from './support/runner-affected.ts';
import {
  files,
  fixture,
  header,
  installed,
  run,
  type Fixture,
} from './support/feedback-loop-batch.ts';

const base = {
  'package.json': files['package.json'],
  '.feedback-loop.json': files['.feedback-loop.json'],
  'scripts/collect.ts': files['scripts/collect.ts'],
  'test/control.test.ts': `${header}test('control', () => console.log('CONTROL_RAN'));\n`,
};

const affected = (f: Fixture) => run(f, ['run', 'check:affected']);

function write(f: Fixture, path: string, body: string) {
  return writeFile(join(f.repo, path), body);
}

async function recordEveryQuality(f: Fixture) {
  await write(f, 'seed.txt', 'seed\n');
  const result = affected(f);
  expect(result.code, result.output).toBe(0);
  expect(result.output).toContain('CONTROL_RAN');
  commitPaths(f.repo, 'seed', 'seed.txt');
}

function expectOnlySelected(result: ReturnType<typeof run>, ran: string[], skipped: string[]) {
  expect(result.code, result.output).toBe(0);
  expect(result.output).not.toContain('quality全件の理由:');
  for (const marker of ran) {
    expect(result.output).toContain(marker);
  }
  for (const marker of skipped) {
    expect(result.output).not.toContain(marker);
  }
}

test('ESMの名前付きimportのreadFileSyncで読むデータのファイルを変えると、全件にせずそのテストを選ぶ', async () => {
  await fixture(
    {
      ...base,
      'data/value.txt': '1\n',
      'test/esm.test.ts': `${header}import { readFileSync } from 'node:fs';
test('esm', () => { console.log('ESM_RAN'); expect(readFileSync('data/value.txt', 'utf8').trim()).toBe('1'); });\n`,
    },
    async (f) => {
      installed(f);
      await recordEveryQuality(f);

      await write(f, 'data/value.txt', '1 \n');
      expectOnlySelected(affected(f), ['ESM_RAN', 'quality選択: 1件'], ['CONTROL_RAN']);
    },
  );
}, 60000);

test("require('node:fs')で読むファイルとBun.fileで読むファイルを変えると、全件にせず、読むテストを選ぶ", async () => {
  await fixture(
    {
      ...base,
      'data/required.txt': '1\n',
      'data/bun-file.txt': '1\n',
      'test/require.test.ts': `${header}const fs = require('node:fs');
test('require', () => { console.log('REQUIRE_RAN'); expect(fs.readFileSync('data/required.txt', 'utf8').trim()).toBe('1'); });\n`,
      'test/bun-file.test.ts': `${header}test('bun file', async () => { console.log('BUN_FILE_RAN'); expect((await Bun.file('data/bun-file.txt').text()).trim()).toBe('1'); });\n`,
    },
    async (f) => {
      installed(f);
      await recordEveryQuality(f);

      await write(f, 'data/required.txt', '1 \n');
      await write(f, 'data/bun-file.txt', '1 \n');
      expectOnlySelected(
        affected(f),
        ['REQUIRE_RAN', 'BUN_FILE_RAN', 'quality選択: 2件'],
        ['CONTROL_RAN'],
      );
    },
  );
}, 60000);

test('readdirSyncで一覧を読むディレクトリにファイルを足すと、全件にせずそのテストを選ぶ', async () => {
  await fixture(
    {
      ...base,
      'data/a.txt': 'a\n',
      'test/listing.test.ts': `${header}import { readdirSync } from 'node:fs';
test('listing', () => { console.log('LISTING_RAN'); expect(readdirSync('data').length).toBeGreaterThan(0); });\n`,
    },
    async (f) => {
      installed(f);
      await recordEveryQuality(f);

      await write(f, 'data/b.txt', 'b\n');
      expectOnlySelected(affected(f), ['LISTING_RAN'], ['CONTROL_RAN']);
    },
  );
}, 60000);

test('existsSyncで確かめる無いファイルを足すと、全件にせずそのテストを選ぶ', async () => {
  await fixture(
    {
      ...base,
      'test/exists.test.ts': `${header}import { existsSync } from 'node:fs';
test('exists', () => { console.log('EXISTS_RAN'); expect(typeof existsSync('data/flag.txt')).toBe('boolean'); });\n`,
    },
    async (f) => {
      installed(f);
      await recordEveryQuality(f);

      await mkdir(join(f.repo, 'data'));
      await write(f, 'data/flag.txt', 'on\n');
      expectOnlySelected(affected(f), ['EXISTS_RAN'], ['CONTROL_RAN']);
    },
  );
}, 60000);

test("テストのファイルの文字列にfrom 'node:fs'を含んでも、その文字列は変えずに、本物のimportで読むファイルの変更でそのテストを選ぶ", async () => {
  await fixture(
    {
      ...base,
      'data/value.txt': '1\n',
      'test/literal.test.ts': `${header}import { readFileSync } from 'node:fs';
const statement = "import { readFileSync } from 'node:fs'";
const template = \`await import('node:fs')\`;
test('literal', () => {
  console.log('LITERAL_RAN');
  expect(statement).toBe('import { readFileSync } from ' + "'node" + ":fs'");
  expect(template).toBe('await import(' + "'node" + ":fs')");
  expect(readFileSync('data/value.txt', 'utf8').trim()).toBe('1');
});\n`,
    },
    async (f) => {
      installed(f);
      await recordEveryQuality(f);

      await write(f, 'data/value.txt', '1 \n');
      expectOnlySelected(affected(f), ['LITERAL_RAN', '(pass) literal'], ['CONTROL_RAN']);
    },
  );
}, 60000);

async function recordedFiles(f: Fixture, file: string): Promise<string[]> {
  const records: unknown = JSON.parse(await readFile(recordFile(f.repo), 'utf8'));
  assertObject(records);
  assertObject(records.tests);
  const entry = records.tests[file];
  assertObject(entry);
  assertObject(entry.files);
  return Object.keys(entry.files);
}

test('node_modulesの下、repoの外、Gitが無視するファイルの読み込みは記録に入れず、追跡するファイルの読み込みは記録に入れる', async () => {
  await fixture(
    {
      ...base,
      '.gitignore': 'ignored.txt\n',
      'data/tracked.txt': 'tracked\n',
      'node_modules/pkg/data.txt': 'package\n',
      'ignored.txt': 'ignored\n',
    },
    async (f) => {
      const outside = join(f.signals, 'outside.txt');
      await writeFile(outside, 'outside\n');
      await write(
        f,
        'test/reads.test.ts',
        `${header}import { readFileSync } from 'node:fs';
test('reads', () => {
  for (const path of ['data/tracked.txt', 'node_modules/pkg/data.txt', 'ignored.txt', ${JSON.stringify(outside)}]) {
    expect(readFileSync(path, 'utf8').length).toBeGreaterThan(0);
  }
});\n`,
      );
      commitFixture(f.repo, 'reads');
      installed(f);
      await recordEveryQuality(f);

      const recorded = await recordedFiles(f, 'test/reads.test.ts');
      expect(recorded).toContain('data/tracked.txt');
      expect(recorded).not.toContain('node_modules/pkg/data.txt');
      expect(recorded).not.toContain('ignored.txt');
      expect(recorded).not.toContain(outside);
    },
  );
}, 60000);

test('submoduleの中のファイルと、repoの外を指すsymlinkの先の無いファイルを読んでも、check:affectedは成功し、そのパスを記録に入れない', async () => {
  await fixture({ ...base, 'data/tracked.txt': 'tracked\n' }, async (f) => {
    const library = join(f.signals, 'library');
    await mkdir(library);
    await writeFile(join(library, 'a.txt'), 'library\n');
    git(library, 'init', '-b', 'main');
    commitFixture(library, 'library');
    git(f.repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', library, 'vendor/lib');
    const outsideDirectory = join(f.signals, 'outside');
    await mkdir(outsideDirectory);
    await symlink(outsideDirectory, join(f.repo, 'outlink'));
    await write(
      f,
      'test/reads.test.ts',
      `${header}import { existsSync, readFileSync } from 'node:fs';
test('reads', () => {
  expect(readFileSync('vendor/lib/a.txt', 'utf8')).toBe('library\\n');
  expect(existsSync('outlink/missing.txt')).toBe(false);
  expect(readFileSync('data/tracked.txt', 'utf8')).toBe('tracked\\n');
});\n`,
    );
    commitFixture(f.repo, 'reads');
    installed(f);
    await recordEveryQuality(f);

    const recorded = await recordedFiles(f, 'test/reads.test.ts');
    expect(recorded).toContain('data/tracked.txt');
    expect(recorded).not.toContain('vendor/lib/a.txt');
    expect(recorded).not.toContain('outlink/missing.txt');
  });
}, 60000);

async function recordedEntry(f: Fixture, file: string): Promise<Record<string, unknown>> {
  const records: unknown = JSON.parse(await readFile(recordFile(f.repo), 'utf8'));
  assertObject(records);
  assertObject(records.tests);
  const entry = records.tests[file];
  assertObject(entry);
  return entry;
}

test('テストが読んだファイルを記録の保存の前に読めなくしても、テストが通ればcheck:affectedは終了0で終わり、そのテストの記録に読み込みを記録しきれない印を付ける', async () => {
  await fixture(
    {
      ...base,
      'data/locked.txt': 'locked\n',
      'test/locked.test.ts': `${header}import { chmodSync, readFileSync } from 'node:fs';
test('locked', () => {
  expect(readFileSync('data/locked.txt', 'utf8')).toBe('locked\\n');
  chmodSync('data/locked.txt', 0o000);
});\n`,
    },
    async (f) => {
      installed(f);
      await write(f, 'seed.txt', 'seed\n');
      const result = affected(f);
      await chmod(join(f.repo, 'data/locked.txt'), 0o644);
      expect(result.code, result.output).toBe(0);
      const entry = await recordedEntry(f, 'test/locked.test.ts');
      expect(entry.incomplete).toBe(true);
      expect(entry.files).toMatchObject({ 'data/locked.txt': 'unreadable' });
    },
  );
}, 60000);

test('readdirSyncで一覧を読むディレクトリにGitが無視するファイルを足しても、次の実行はそのテストを選ばない', async () => {
  await fixture(
    {
      ...base,
      '.gitignore': '*.log\n',
      'data/a.txt': 'a\n',
      'test/listing.test.ts': `${header}import { readdirSync } from 'node:fs';
test('listing', () => { console.log('LISTING_RAN'); expect(readdirSync('data').length).toBeGreaterThan(0); });\n`,
    },
    async (f) => {
      installed(f);
      await recordEveryQuality(f);

      await write(f, 'data/debug.log', 'log\n');
      await write(
        f,
        'test/control.test.ts',
        `${header}test('control', () => console.log('CONTROL_RAN', 2));\n`,
      );
      expectOnlySelected(affected(f), ['CONTROL_RAN'], ['LISTING_RAN', '依存記録が古い']);
    },
  );
}, 60000);

test('Bun.TranspilerのscanImportsが読めないモジュールを読み込むテストは、記録に読み込みを記録しきれない印を付ける', async () => {
  await fixture(
    {
      ...base,
      'data/value.txt': '1\n',
      'src/cli.ts': `#!/usr/bin/env bun
import { readFileSync } from 'node:fs';
export const value = readFileSync('data/value.txt', 'utf8').trim();\n`,
      'test/cli.test.ts': `${header}import { value } from '../src/cli.ts';
test('cli', () => expect(value).toBe('1'));\n`,
    },
    async (f) => {
      installed(f);
      await recordEveryQuality(f);
      expect((await recordedEntry(f, 'test/cli.test.ts')).incomplete).toBe(true);
      expect((await recordedEntry(f, 'test/control.test.ts')).incomplete).toBe(false);
    },
  );
}, 60000);

test('version 3の記録のファイルがあると、依存記録の形が古いため採用しませんを示して全件にする', async () => {
  await fixture(
    {
      ...base,
      'data/value.txt': '1\n',
      'test/esm.test.ts': `${header}import { readFileSync } from 'node:fs';
test('esm', () => { console.log('ESM_RAN'); expect(readFileSync('data/value.txt', 'utf8').trim()).toBe('1'); });\n`,
    },
    async (f) => {
      installed(f);
      await recordEveryQuality(f);
      await writeFile(recordFile(f.repo), '{"version":3,"snapshots":{},"tests":{}}\n');

      await write(f, 'data/value.txt', '1 \n');
      const result = affected(f);
      expect(result.code, result.output).toBe(0);
      expect(result.output).toContain('quality全件の理由:');
      expect(result.output).toContain('依存記録の形が古いため採用しません');
      expect(result.output).toContain('ESM_RAN');
      expect(result.output).toContain('CONTROL_RAN');
    },
  );
}, 60000);
