import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { existingText } from './values.ts';

export const packageManagers = ['bun', 'npm', 'pnpm'] as const;
export type PackageManager = (typeof packageManagers)[number];

// 導入先に生成物を配置するディレクトリの、package.jsonからの相対パスです。
export const installedDirectory = 'scripts/rein';

// 導入先に配置するruntimeのパスです。package scriptsと再実行の案内が同じ値を使います。
export const runtimePath = `${installedDirectory}/runtime.mjs`;

// 導入先に配置する記録器のパスです。実行部は、Bunのrunnerでこのパスから記録器を読み込みます。
export const recorderPath = `${installedDirectory}/record-modules.ts`;

export const improveTestsPath = `${installedDirectory}/improve-tests.md`;

export const mutationPreloadPath = `${installedDirectory}/mutation-preload.ts`;

export const configName = '.rein.json';

export const legacyNames = {
  config: '.feedback-loop.json',
  directory: 'scripts/feedback-loop',
  records: '.feedback-loop-records',
} as const;

// 生成したruntime.mjsで、導入時にpackage managerへ置き換える文字列です。
export const packageManagerToken = '__REIN_TARGET_PACKAGE_MANAGER__';

/** 生成物の先頭に書くバージョンの行。apply --updateが、配置済みの生成物のバージョンをこの行から読む。 */
export function versionLine(version: string) {
  return `// バージョン: ${version}\n`;
}

/**
 * 生成物の2行目からバージョンを読む。リリース済みの0.4.2までの生成物にはバージョンの行がなく、undefinedを返す。
 * 改行をCRLFへ変えるcheckoutでは、行末に\rが残る。
 */
export function generatedVersion(body: string): string | undefined {
  return /^\/\/ バージョン: (\d+\.\d+\.\d+)\s*$/.exec(body.split('\n', 2)[1] ?? '')?.[1];
}

/** 導入先へ配置するパスと内容を返す。 */
export function installedFiles(
  readSkillFile: (skillRelativePath: string) => string,
  packageManager: PackageManager,
  runner: 'bun' | 'vitest',
  mutation: boolean,
) {
  const bun = runner === 'bun';
  const runtime = readSkillFile('scripts/runtime.mjs').replaceAll(
    packageManagerToken,
    packageManager,
  );
  const files = new Map([[runtimePath, runtime]]);
  for (const [target, source, enabled] of [
    [recorderPath, 'scripts/record-modules.ts', bun],
    [mutationPreloadPath, 'scripts/mutation-preload.ts', bun && mutation],
    [improveTestsPath, 'references/improve-tests.md', mutation],
  ] as const) {
    if (enabled) {
      files.set(target, readSkillFile(source));
    }
  }
  return files;
}

// 各ファイルは処理する直前に読む。check・再生成・導入の順序と部分書き込みを保つ。
export function* changedPlacements(root: string, files: Iterable<readonly [string, string]>) {
  for (const [path, body] of files) {
    const target = join(root, path);
    const previous = existingText(target);
    if (previous !== body) {
      yield { path, target, body, previous };
    }
  }
}

export function writePlaced(target: string, body: string) {
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, body);
}
