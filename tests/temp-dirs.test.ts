import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { cleanRecorderEnv } from './support/runner-affected.ts';

const repoRoot = resolve(import.meta.dir, '..');
const skillUser = './tests/config.test.ts';
const skillUserTest = 'collect指定では存在しない固定ディレクトリのglobを空集合として扱う';
const skillReader = './tests/mutation-setup.test.ts';
const skillReaderTest =
  'mutationのpreloadは、@mizchi/mutator-bunの取消の処理の形が違えば、書き換えずに読み込み、書き換えられなかったことを示す';
const largeCommitTest =
  '変えたパスの一覧が1MiBを超えるcommitでも、git statusが空のとき、後ろの層はそのディレクトリを検査する';

function exactName(...names: string[]) {
  return `^(${names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})$`;
}

function runInOwnTmpdir(args: string[]) {
  const directory = mkdtempSync(join(tmpdir(), 'rein-temp-dirs-'));
  try {
    const result = spawnSync(process.execPath, ['test', '--timeout', '60000', ...args], {
      cwd: repoRoot,
      encoding: 'utf8',
      env: cleanRecorderEnv({ ...process.env, TMPDIR: directory }),
    });
    return { result, left: readdirSync(directory) };
  } finally {
    rmSync(directory, { recursive: true, force: true });
    expect(existsSync(directory), `子のbun testの後に${directory}を消し切れませんでした`).toBe(
      false,
    );
  }
}

function startingWith(entries: string[], ...prefixes: string[]) {
  return entries.filter((entry) => prefixes.some((prefix) => entry.startsWith(prefix)));
}

for (const parallel of [[], ['--parallel=2']]) {
  test(`スキルを使う2つのテストファイルを1件ずつ選んで走らせると、${parallel.length === 0 ? '直列' : '並列'}でも通り、rein-skill-の一時ディレクトリを残さない`, () => {
    const { result, left } = runInOwnTmpdir([
      ...parallel,
      '-t',
      exactName(skillUserTest, skillReaderTest),
      skillUser,
      skillReader,
    ]);
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    expect(startingWith(left, 'rein-skill-')).toEqual([]);
  });
}

test('どのテストにも当たらない絞り込みで走らせても、rein-skill-とcommit-hook-の一時ディレクトリを残さない', () => {
  const { result, left } = runInOwnTmpdir([
    '-t',
    '^どのテストにも当たらない名前$',
    skillUser,
    './tests/commit-hook.test.ts',
  ]);
  expect(`${result.stdout}${result.stderr}`).toContain('matched 0 tests');
  expect(startingWith(left, 'rein-skill-', 'commit-hook-')).toEqual([]);
});

test('1MiBを超えるcommitをするテストは、通ってrunner-affected-の一時ディレクトリを残さない', () => {
  const { result, left } = runInOwnTmpdir([
    '-t',
    exactName(largeCommitTest),
    './tests/commit-hook.test.ts',
  ]);
  expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
  expect(startingWith(left, 'runner-affected-')).toEqual([]);
});

function supportImports(source: string) {
  return [...source.matchAll(/^import [^;]*?from '\.\/(?:support\/)?([\w-]+\.ts)';$/gms)].flatMap(
    (match) => match[1] ?? [],
  );
}

function reachesSkill(module: string, seen = new Set<string>()): boolean {
  if (module === 'rein-skill.ts') {
    return true;
  }
  if (seen.has(module)) {
    return false;
  }
  seen.add(module);
  const source = readFileSync(join(import.meta.dir, 'support', module), 'utf8');
  return supportImports(source).some((imported) => reachesSkill(imported, seen));
}

test('生成したスキルを直接か間接に読み込むテストファイルは、最上位で、ほかのbeforeAllより前にuseGeneratedSkillを呼ぶ', () => {
  const users = readdirSync(import.meta.dir)
    .filter((name) => name.endsWith('.test.ts'))
    .filter((name) => {
      const source = readFileSync(join(import.meta.dir, name), 'utf8');
      return supportImports(source).some((imported) => reachesSkill(imported));
    });
  expect(users).toContain('config.test.ts');
  expect(users).toContain('standalone.test.ts');
  const missing = users.filter((name) => {
    const source = readFileSync(join(import.meta.dir, name), 'utf8');
    const call = source.search(/^useGeneratedSkill\(\);$/m);
    const firstBeforeAll = source.search(/^beforeAll\(/m);
    return call === -1 || (firstBeforeAll !== -1 && firstBeforeAll < call);
  });
  expect(missing).toEqual([]);
});
