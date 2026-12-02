import assert from 'node:assert/strict';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  readObject,
  nonblank,
  assertObject,
  assertRepoRelativePath,
  assertStringArray,
  hasErrorCode,
} from './values.ts';

export type FeedbackConfig = ReturnType<typeof readConfig>;

function configEntries<T>(value: unknown, key: string, read: (row: Record<string, unknown>) => T) {
  assert(Array.isArray(value), `${key}配列が必要です`);
  return value.map((row: unknown) => {
    assertObject(row);
    return read(row);
  });
}

export function readConfig(root: string) {
  const value = readObject(join(root, '.feedback-loop.json'));
  const {
    runner,
    base,
    collect,
    testGlobs,
    prepare = [],
    testArgs = [],
    globalChanges = [],
    ignoredChanges = [],
    bunArgs = [],
    bunWorkers = 4,
    allowSkipped = true,
    mutation = true,
    commitHook = true,
    assurance: assuranceValue = [],
    dependencies: dependenciesValue = [],
    ...unknown
  } = value;
  const unknownKeys = Object.keys(unknown);
  assert(
    unknownKeys.length === 0,
    `.feedback-loop.jsonの未知のキーです: ${unknownKeys.join(', ')}`,
  );
  assert(runner === 'bun' || runner === 'vitest', 'runnerはbunまたはvitestです');
  assert(base === undefined || nonblank(base), '比較元baseが必要です');
  if (collect !== undefined || runner === 'vitest') {
    assertStringArray(collect, 'collect');
    assert(collect.length > 0, '収集コマンドは空にできません');
  }
  assertStringArray(testGlobs, 'testGlobs');
  assertStringArray(prepare, 'prepare');
  assertStringArray(testArgs, 'testArgs');
  assertStringArray(globalChanges, 'globalChanges');
  assertStringArray(ignoredChanges, 'ignoredChanges');
  assert(testGlobs.length > 0, 'テストglobは必須です');
  assert(typeof allowSkipped === 'boolean', 'allowSkippedはbooleanです');
  assert(typeof mutation === 'boolean', 'mutationはbooleanです');
  assert(typeof commitHook === 'boolean', 'commitHookはbooleanです');
  assertStringArray(bunArgs, 'bunArgs');
  assert(runner === 'bun' || bunArgs.length === 0, 'VitestにはbunArgsを指定できません');
  assert(
    typeof bunWorkers === 'number' && Number.isSafeInteger(bunWorkers) && bunWorkers > 0,
    'bunWorkersは正の安全な整数で指定してください',
  );
  assert(
    runner === 'bun' || value.bunWorkers === undefined,
    'VitestにはbunWorkersを指定できません',
  );
  const isolationFlag = /^--(?:no-)?(?:isolate|parallel)(?:=|$)/;
  assert(
    runner !== 'bun' || ![...bunArgs, ...testArgs].some((arg) => isolationFlag.test(arg)),
    'テストファイルごとの分離は固定です。並列数はbunWorkersで指定してください',
  );
  const assurance = configEntries(assuranceValue, 'assurance', ({ path, reason }) => {
    assert(typeof path === 'string' && nonblank(reason), 'assuranceにはpathと指定理由が必要です');
    assertRepoRelativePath(path);
    return { path, reason };
  });
  const dependencies = configEntries(dependenciesValue, 'dependencies', ({ inputs, tests }) => {
    assertStringArray(inputs, 'dependenciesのinputs');
    assertStringArray(tests, 'dependenciesのtests');
    assert(inputs.length > 0 && tests.length > 0, '依存対応は空にできません');
    inputs.forEach(assertRepoRelativePath);
    tests.forEach(assertRepoRelativePath);
    return { inputs, tests };
  });
  testGlobs.forEach(assertRepoRelativePath);
  globalChanges.forEach(assertRepoRelativePath);
  ignoredChanges.forEach(assertRepoRelativePath);
  return {
    runner,
    base,
    collect,
    testGlobs,
    assurance,
    prepare,
    bunArgs,
    bunWorkers,
    testArgs,
    allowSkipped,
    mutation,
    commitHook,
    globalChanges,
    ignoredChanges,
    dependencies,
  } satisfies Record<string, unknown> & { runner: 'bun' | 'vitest' };
}

// *は同階層、**は階層をまたぐglobです。正規表現の記号はリテラルとして扱います。
const globTokens: Record<string, string> = {
  '**/': '(?:.*/)?',
  '**': '.*',
  '*': '[^/]*',
  '?': '[^/]',
};

export function matchesAny(path: string, globs: string[]): boolean {
  return globs.some((glob) => {
    const pattern = glob.replace(
      /\*\*\/|\*\*|[.*+?^${}()|[\]\\]/g,
      (token) => globTokens[token] ?? `\\${token}`,
    );
    return new RegExp(`^${pattern}$`).test(path);
  });
}

export const mutantsRecordFile = 'mutator.accepted.json';

export function isAssurance(path: string, config: FeedbackConfig): boolean {
  return config.assurance.some((entry) => entry.path === path);
}

export function mappedTests(path: string, config: FeedbackConfig): string[] {
  return config.dependencies
    .filter((entry) => matchesAny(path, entry.inputs))
    .flatMap((entry) => entry.tests);
}

// Gitの候補では長すぎるパスも対象外。依存記録ではその読み取りエラーを保存側へ返す。
export function pathStat(path: string, use: 'candidate' | 'record') {
  try {
    return statSync(path, { throwIfNoEntry: false });
  } catch (error) {
    // 親が通常ファイルのとき、BunはENOTDIRを投げ、Nodeはundefinedを返す。
    if (
      hasErrorCode(error, 'ENOTDIR') ||
      (use === 'candidate' && hasErrorCode(error, 'ENAMETOOLONG'))
    ) {
      return undefined;
    }
    throw error;
  }
}

export function isFile(path: string) {
  return pathStat(path, 'candidate')?.isFile() ?? false;
}

export function relativeInside(root: string, absolute: string): string | undefined {
  const local = relative(root, absolute);
  return local === '..' || local.startsWith(`..${sep}`) || isAbsolute(local)
    ? undefined
    : local.split(sep).join('/');
}

export function repoPath(root: string, path: string): string {
  const absolute = resolve(root, path);
  const canonical = existsSync(absolute) ? realpathSync(absolute) : absolute;
  return relativeInside(root, canonical) ?? absolute;
}
