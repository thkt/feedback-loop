import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assertObject } from '../src/values.ts';
import { commitPaths, git, recordFile } from './support/runner-affected.ts';
import {
  files,
  fixture,
  header,
  installed,
  run,
  type Fixture,
} from './support/feedback-loop-batch.ts';

const files306 = {
  'package.json': files['package.json'],
  '.feedback-loop.json': files['.feedback-loop.json'],
  'scripts/collect.ts': files['scripts/collect.ts'],
  'src/input.ts': 'export const value = 1;\n',
  'src/other.ts': 'export const other = 1;\n',
  'data/value.txt': '1\n',
  'test/a.test.ts': `${header}import { value } from '../src/input.ts';
test('a', () => { console.log('A_RAN'); expect(value).toBeGreaterThan(0); });\n`,
  'test/b.test.ts': `${header}test('b', () => console.log('B_RAN'));\n`,
  'test/c.test.ts': `${header}import { other } from '../src/other.ts';
test('c', () => { console.log('C_RAN'); expect(other).toBeGreaterThan(0); });\n`,
  'test/d.test.ts': `${header}import { readFileSync } from 'node:fs';
test('d', () => { console.log('D_RAN'); expect(readFileSync('data/value.txt', 'utf8').trim()).toBe('1'); });\n`,
};

const affected = (f: Fixture) => run(f, ['run', 'check:affected']);

async function recordEveryQuality(f: Fixture) {
  await writeFile(join(f.repo, 'seed.txt'), 'seed\n');
  const result = affected(f);
  expect(result.code, result.output).toBe(0);
  expect(result.output).toContain('B_RAN');
  commitPaths(f.repo, 'seed', 'seed.txt');
}

function secondWorktree(f: Fixture): Fixture {
  const second = join(f.signals, 'second');
  git(f.repo, 'worktree', 'add', '-b', 'second', second);
  return { ...f, repo: second };
}

function expectSelectedFromRecords(result: ReturnType<typeof run>) {
  expect(result.code, result.output).toBe(0);
  expect(result.output).not.toContain('依存記録がありません');
  expect(result.output).not.toContain('quality全件の理由:');
}

test('元のworktreeで作った記録を、同じcommitから作った2つ目のworktreeの最初の実行で使い、変更が届くqualityだけを選ぶ', async () => {
  await fixture(files306, async (f) => {
    installed(f);
    await recordEveryQuality(f);
    const original = await readFile(recordFile(f.repo), 'utf8');

    const second = secondWorktree(f);
    await writeFile(join(second.repo, 'src/other.ts'), 'export const other = 2;\n');
    const result = affected(second);
    expectSelectedFromRecords(result);
    expect(result.output).toContain('C_RAN');
    for (const marker of ['A_RAN', 'B_RAN', 'D_RAN']) {
      expect(result.output).not.toContain(marker);
    }
    expect(await Bun.file(recordFile(second.repo)).exists()).toBe(true);
    expect(await readFile(recordFile(f.repo), 'utf8')).toBe(original);
  });
}, 60000);

test('テストが読んだファイルの中身が2つのworktreeで違い、2つ目の差分に無いとき、2つ目ではそのテストを選び、ほかのテストの記録は使う', async () => {
  await fixture(files306, async (f) => {
    installed(f);
    await recordEveryQuality(f);
    const second = secondWorktree(f);
    await writeFile(join(f.repo, 'data/value.txt'), '1 \n');
    const rerecorded = affected(f);
    expect(rerecorded.code, rerecorded.output).toBe(0);
    expect(rerecorded.output).toContain('D_RAN');

    await writeFile(join(second.repo, 'src/other.ts'), 'export const other = 2;\n');
    expect(git(second.repo, 'status', '--porcelain')).toBe('M src/other.ts');
    const result = affected(second);
    expectSelectedFromRecords(result);
    expect(result.output).toContain('C_RAN');
    expect(result.output).toContain('D_RAN');
    expect(result.output).not.toContain('A_RAN');
    expect(result.output).not.toContain('B_RAN');
  });
}, 60000);

async function incompleteFlag(f: Fixture, file: string): Promise<unknown> {
  const records: unknown = JSON.parse(await readFile(recordFile(f.repo), 'utf8'));
  assertObject(records);
  assertObject(records.tests);
  const entry = records.tests[file];
  assertObject(entry);
  return entry.incomplete;
}

test('JSXを含みnode:fsをimportする.tsxを読むテストは、読み込みを記録しきれない印を記録に付け、2つ目のworktreeではその記録を使わずに選ぶ', async () => {
  await fixture(
    {
      ...files306,
      'src/view.tsx': `/** @jsxRuntime classic */
/** @jsx h */
import { readFileSync } from 'node:fs';
const h = (tag: string, _props: unknown, ...children: unknown[]) => [tag, ...children];
export const text = readFileSync('data/value.txt', 'utf8').trim();
export const view = () => <b>{text}</b>;\n`,
      'test/e.test.ts': `${header}import { text } from '../src/view.tsx';
test('e', () => { console.log('E_RAN'); expect(text).toBe('1'); });\n`,
    },
    async (f) => {
      installed(f);
      await recordEveryQuality(f);
      expect(await incompleteFlag(f, 'test/e.test.ts')).toBe(true);
      expect(await incompleteFlag(f, 'test/d.test.ts')).toBe(false);

      const second = secondWorktree(f);
      await writeFile(join(second.repo, 'src/other.ts'), 'export const other = 2;\n');
      const result = affected(second);
      expectSelectedFromRecords(result);
      expect(result.output).toContain('C_RAN');
      expect(result.output).toContain('E_RAN');
      for (const marker of ['A_RAN', 'B_RAN', 'D_RAN']) {
        expect(result.output).not.toContain(marker);
      }
    },
  );
}, 60000);

test('repoのルートを一覧するテストの記録は、保存の後にほかのソースだけを変えた実行で古くならず、2つ目のworktreeの最初の実行でも使う', async () => {
  await fixture(
    {
      ...files306,
      'test/root.test.ts': `${header}import { readdirSync } from 'node:fs';
test('root', () => { console.log('ROOT_RAN'); expect(readdirSync('.').length).toBeGreaterThan(0); });\n`,
    },
    async (f) => {
      installed(f);
      await recordEveryQuality(f);
      const second = secondWorktree(f);

      await writeFile(join(f.repo, 'src/other.ts'), 'export const other = 2;\n');
      const own = affected(f);
      expectSelectedFromRecords(own);
      expect(own.output).not.toContain('依存記録が古い');
      expect(own.output).toContain('C_RAN');
      expect(own.output).not.toContain('ROOT_RAN');

      await writeFile(join(second.repo, 'src/other.ts'), 'export const other = 2;\n');
      const result = affected(second);
      expectSelectedFromRecords(result);
      expect(result.output).toContain('C_RAN');
      expect(result.output).not.toContain('ROOT_RAN');
    },
  );
}, 60000);
