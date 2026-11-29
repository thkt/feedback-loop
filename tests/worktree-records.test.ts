import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { files, fixture, header, installed, run } from './support/feedback-loop-batch.ts';
import type { Fixture } from './support/feedback-loop-batch.ts';
import { git, recordFile } from './support/runner-affected.ts';

const worktreeFiles = {
  ...files,
  'src/other.ts': 'export const other = 1;\n',
  'test/a.test.ts': `${header}import { value } from '../src/input.ts';
test('a', () => { console.log('A_RAN'); expect(value).toBeGreaterThan(0); });\n`,
  'test/b.test.ts': `${header}test('b', () => console.log('B_RAN'));\n`,
  'test/c.test.ts': `${header}import { other } from '../src/other.ts';
test('c', () => { console.log('C_RAN'); expect(other).toBeGreaterThan(0); });\n`,
};

function affected(f: Fixture) {
  return run(f, ['run', 'check:affected']);
}

function addWorktree(f: Fixture): Fixture {
  const repo = join(f.repo, '..', 'second');
  git(f.repo, 'worktree', 'add', '-b', 'second', repo);
  return { ...f, repo };
}

test('元のworktreeで記録を作った後、同じcommitから作った2つ目のworktreeの最初の実行は、変更が届くqualityだけを選び、自分の記録のファイルへ書く', async () => {
  await fixture(worktreeFiles, async (f) => {
    installed(f);
    await writeFile(join(f.repo, 'seed.txt'), 'seed\n');
    const seeded = affected(f);
    expect(seeded.code, seeded.output).toBe(0);
    expect(seeded.output).toContain('quality選択: 3件');
    await rm(join(f.repo, 'seed.txt'));
    const original = await readFile(recordFile(f.repo), 'utf8');

    const second = addWorktree(f);
    await writeFile(join(second.repo, 'src/input.ts'), 'export const value = 2;\n');
    const result = affected(second);
    expect(result.code, result.output).toBe(0);
    expect(result.output).not.toContain('依存記録がありません');
    expect(result.output).not.toContain('quality全件の理由:');
    expect(result.output).toContain('A_RAN');
    expect(result.output).not.toContain('B_RAN');
    expect(result.output).not.toContain('C_RAN');
    expect(result.output).toContain('quality選択: 1件');
    expect(existsSync(recordFile(second.repo))).toBe(true);
    expect(await readFile(recordFile(f.repo), 'utf8')).toBe(original);
  });
}, 60000);

test('テストの読んだファイルの中身が2つのworktreeで違い、そのファイルが2つ目のworktreeの差分に無いとき、そのテストを選び、ほかのテストの記録は使う', async () => {
  await fixture(worktreeFiles, async (f) => {
    installed(f);
    await writeFile(join(f.repo, 'src/other.ts'), 'export const other = 2;\n');
    const seeded = affected(f);
    expect(seeded.code, seeded.output).toBe(0);
    expect(seeded.output).toContain('quality選択: 3件');

    const second = addWorktree(f);
    await writeFile(join(second.repo, 'src/input.ts'), 'export const value = 2;\n');
    expect(git(second.repo, 'status', '--porcelain')).toBe('M src/input.ts');
    const result = affected(second);
    expect(result.code, result.output).toBe(0);
    expect(result.output).not.toContain('quality全件の理由:');
    expect(result.output).toContain('依存記録が古いため、1件のqualityを記録なしとして選びます');
    expect(result.output).toContain('A_RAN');
    expect(result.output).toContain('C_RAN');
    expect(result.output).not.toContain('B_RAN');
    expect(result.output).toContain('quality選択: 2件');
  });
}, 60000);
