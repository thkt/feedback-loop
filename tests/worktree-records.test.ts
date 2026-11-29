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

async function seedOriginal(f: Fixture) {
  installed(f);
  await writeFile(join(f.repo, 'seed.txt'), 'seed\n');
  const seeded = affected(f);
  expect(seeded.code, seeded.output).toBe(0);
  expect(seeded.output).toContain('quality選択: 3件');
  await rm(join(f.repo, 'seed.txt'));
}

function expectOnlyA(result: ReturnType<typeof run>) {
  expect(result.code, result.output).toBe(0);
  expect(result.output).not.toContain('依存記録がありません');
  expect(result.output).not.toContain('quality全件の理由:');
  expect(result.output).toContain('A_RAN');
  expect(result.output).not.toContain('B_RAN');
  expect(result.output).not.toContain('C_RAN');
  expect(result.output).toContain('quality選択: 1件');
}

test('元のworktreeで記録を作った後、同じcommitから作った2つ目のworktreeの最初の実行は、変更が届くqualityだけを選び、自分の記録のファイルへ書く', async () => {
  await fixture(worktreeFiles, async (f) => {
    await seedOriginal(f);
    const original = await readFile(recordFile(f.repo), 'utf8');

    const second = addWorktree(f);
    await writeFile(join(second.repo, 'src/input.ts'), 'export const value = 2;\n');
    expectOnlyA(affected(second));
    expect(existsSync(recordFile(second.repo))).toBe(true);
    expect(await readFile(recordFile(f.repo), 'utf8')).toBe(original);
  });
}, 60000);

test('2つ目のworktreeがほかのworktreeから採った記録は自分の記録のファイルに残り、元のworktreeの記録のファイルを消しても、次の実行はそのテストを記録なしとして選ばない', async () => {
  await fixture(worktreeFiles, async (f) => {
    await seedOriginal(f);
    const second = addWorktree(f);
    await writeFile(join(second.repo, 'src/input.ts'), 'export const value = 2;\n');
    expectOnlyA(affected(second));

    await rm(recordFile(f.repo));
    await writeFile(join(second.repo, 'src/input.ts'), 'export const value = 3;\n');
    const result = affected(second);
    expectOnlyA(result);
    expect(result.output).not.toContain('依存記録が古いため');
  });
}, 60000);

test('2つ目のworktreeでほかのworktreeから採った記録が、skipで消えた後は、ほかのworktreeの記録で埋めず、そのテストを選ぶ', async () => {
  await fixture(
    {
      ...worktreeFiles,
      'test/c.test.ts': `${header}import { other } from '../src/other.ts';
test.skipIf(process.env.SKIP_C === '1')('c', () => { console.log('C_RAN'); expect(other).toBeGreaterThan(0); });\n`,
    },
    async (f) => {
      await seedOriginal(f);
      const second = addWorktree(f);
      await writeFile(join(second.repo, 'src/input.ts'), 'export const value = 2;\n');
      expectOnlyA(affected(second));

      await writeFile(join(second.repo, 'src/other.ts'), 'export const other = 2;\n');
      const skipped = run(second, ['run', 'check:affected'], { SKIP_C: '1' });
      expect(skipped.output).not.toContain('C_RAN');
      await writeFile(join(second.repo, 'src/other.ts'), worktreeFiles['src/other.ts']);

      const result = affected(second);
      expect(result.code, result.output).toBe(0);
      expect(result.output).not.toContain('quality全件の理由:');
      expect(result.output).toContain('A_RAN');
      expect(result.output).toContain('C_RAN');
      expect(result.output).not.toContain('B_RAN');
      expect(result.output).toContain('quality選択: 2件');
    },
  );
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

const nestedFiles = {
  'package.json': '{"private":true}\n',
  'shared/data.txt': 'shared\n',
  ...Object.fromEntries(
    Object.entries({
      ...worktreeFiles,
      'test/shared.test.ts': `${header}import { readFileSync } from 'node:fs';
test('shared', () => { console.log('SHARED_RAN'); expect(readFileSync('../shared/data.txt', 'utf8')).not.toBe(''); });\n`,
    }).map(([path, body]) => [`workspace/${path}`, body]),
  ),
};

for (const { label, differs } of [
  { label: '同じなら記録を使う', differs: false },
  { label: '違えばそのテストを選ぶ', differs: true },
]) {
  test(`元のworktreeの中を指す絶対パスの入力は、2つ目のworktreeの同じ位置のファイルで確かめ、中身が${label}`, async () => {
    await fixture(nestedFiles, async (top) => {
      const f = { ...top, repo: join(top.repo, 'workspace') };
      installed(f);
      await writeFile(join(top.repo, 'shared/data.txt'), differs ? 'changed\n' : 'shared\n');
      await writeFile(join(f.repo, 'seed.txt'), 'seed\n');
      const seeded = affected(f);
      expect(seeded.code, seeded.output).toBe(0);
      expect(seeded.output).toContain('quality選択: 4件');
      await rm(join(f.repo, 'seed.txt'));
      const records = await readFile(recordFile(f.repo), 'utf8');
      expect(records).toContain(JSON.stringify(join(top.repo, 'shared/data.txt')));

      const secondTop = join(top.repo, '..', 'second');
      git(top.repo, 'worktree', 'add', '-b', 'second', secondTop);
      const second = { ...f, repo: join(secondTop, 'workspace') };
      await writeFile(join(second.repo, 'src/input.ts'), 'export const value = 2;\n');
      const result = affected(second);
      expect(result.code, result.output).toBe(0);
      expect(result.output).not.toContain('quality全件の理由:');
      expect(result.output).toContain('A_RAN');
      expect(result.output).not.toContain('B_RAN');
      expect(result.output).not.toContain('C_RAN');
      if (differs) {
        expect(result.output).toContain('SHARED_RAN');
        expect(result.output).toContain('依存記録が古いため、1件のqualityを記録なしとして選びます');
        expect(result.output).toContain('quality選択: 2件');
      } else {
        expect(result.output).not.toContain('SHARED_RAN');
        expect(result.output).toContain('quality選択: 1件');
      }
    });
  }, 60000);
}
