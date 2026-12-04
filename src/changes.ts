import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { FeedbackConfig } from './config.ts';
import { changesSince, defaultBase, gitOutput, resolveCommit, untrackedAmong } from './git.ts';
import type { PackageManager } from './installed.ts';
import { nearestLockfiles } from './lockfiles.ts';

/** affectedが比較元から求めた変更。パスはどれもrootからの相対パスである。 */
export type AffectedChanges = Awaited<ReturnType<typeof affectedChanges>>;

/**
 * 差分を取る比較元。subjectは診断に書く参照の出どころ、refはその参照、commitは参照が指すcommitである。
 * runtimeは、実行時に指定した比較元だけが持つ、表示に添える出どころである。
 */
export type ComparisonBase = { subject: string; ref: string; commit: string; runtime?: string };

/** 実行時の比較元を指定する環境変数。&&でつないだscriptと、入れ子のscriptへ、package managerによらず届く。 */
export const baseVariable = 'REIN_BASE';

function undecidable(root: string, reason: string): never {
  // origin/HEADを設定できるのは、originがあるrepoだけである。
  const hasOrigin = gitOutput(root, ['remote', 'get-url', 'origin']) !== undefined;
  return assert.fail(
    `比較元を決められません（${reason}）。差分を取る比較元を、.rein.jsonのbase` +
      (hasOrigin
        ? '（例: "origin/main"）か、git remote set-head origin --autoで決めてください'
        : '（例: "main"）で決めてください'),
  );
}

/** 実行時に指定した比較元。fromは出どころで、--baseの引数か環境変数である。 */
export type RuntimeBase = { ref: string; from: 'option' | 'environment' };

/**
 * --baseの指定と環境変数から、実行時の比較元を決める。--baseを優先する。
 * 環境変数は、この実行の比較元である。起動するコマンドへ引き継がないよう、読んだら消す。
 * 入れ子の実行が、別のrepoで同じ参照を読むためである。
 */
export function runtimeBase(option: string | undefined): RuntimeBase | undefined {
  const variable = process.env[baseVariable];
  delete process.env[baseVariable];
  if (option !== undefined) {
    return { ref: option, from: 'option' };
  }
  if (variable === undefined) {
    return undefined;
  }
  const ref = variable.trim();
  // 未設定の変数を展開した指定は、空になる。既定の比較元へ黙って戻さない。
  assert(ref !== '', `${baseVariable}には参照を指定してください`);
  return { ref, from: 'environment' };
}

/** 変更によらず全qualityを実行する指定の環境変数。REIN_BASEと同じく、package managerによらず届く。 */
export const fullVariable = 'REIN_FULL';

/**
 * 環境変数から、変更によらず全qualityを実行する指定を読む。起動するコマンドへ引き継がないよう、読んだら消す。
 * 空と空白だけの値は指定なしとし、1以外の値は書き損じとして止める。
 */
export function runtimeFull(): boolean {
  const value = process.env[fullVariable]?.trim();
  delete process.env[fullVariable];
  if (!value) {
    return false;
  }
  assert(value === '1', `${fullVariable}に指定できる値は1だけです: ${value}`);
  return true;
}

// subjectは診断に書く参照の出どころ、runtimeは表示に添える出どころである。
const runtimeSources = {
  option: { subject: '--baseに指定した参照', runtime: '実行時の指定' },
  environment: { subject: `${baseVariable}に指定した参照`, runtime: `${baseVariable}の指定` },
};

/**
 * 比較元を決めてcommitへ解決する。runtimeは実行時に指定した比較元で、なければ設定か既定の規則で決める。
 * 同期で終えるので、呼出し側は、決められないか読めないときに収集を始める前に止まる。
 */
export function comparisonBase(
  root: string,
  config: FeedbackConfig,
  runtime?: RuntimeBase,
): ComparisonBase {
  const ref = runtime?.ref ?? config.base;
  if (ref !== undefined) {
    const source =
      runtime === undefined ? { subject: '.rein.jsonのbase' } : runtimeSources[runtime.from];
    return { ...source, ref, commit: resolveCommit(root, ref, source.subject) };
  }
  const found = defaultBase(root);
  if (found.base === null) {
    return undecidable(root, found.reason);
  }
  return { subject: '既定の比較元', ref: found.base, commit: found.commit };
}

/** 比較元からの変更を、祖先のlockfileの変更とあわせて返す。 */
export async function affectedChanges(root: string, base: ComparisonBase, manager: PackageManager) {
  const { comparison, changed, outside, untracked, top } = await changesSince(root, base);
  // 削除されたlockfileも含め、最も近い候補だけを使う。新規ならGitの未追跡パスを照会する。
  const { directory, files } = nearestLockfiles(
    root,
    top,
    (owner, path) => owner === manager && (outside.includes(path) || existsSync(join(root, path))),
  );
  const lockfile = directory === root ? undefined : files[0]?.path;
  const lockfileChanges =
    lockfile !== undefined &&
    (outside.includes(lockfile) || (await untrackedAmong(root, [lockfile])).length > 0)
      ? [lockfile]
      : [];
  const ancestorLockfiles =
    lockfile !== undefined && existsSync(join(root, lockfile)) ? [lockfile] : [];
  return {
    // 比較元とHEADの分岐点のcommit。
    comparison,
    // rootの中の変更と、変更した祖先のlockfile。
    changed: [...changed, ...lockfileChanges],
    // rootの外にある変更。祖先のlockfileは含めない。Vitestだけが、importでつながるテストの選択に使う。
    outside: outside.filter((path) => !lockfileChanges.includes(path)),
    untracked,
    // 変更した祖先のlockfile。記録や依存グラフによらず、全qualityを実行する理由にする。
    lockfileChanges,
    // rootにlockfileがない構成で使う、実在する祖先のlockfile。Bunの依存記録の基点に含める。
    ancestorLockfiles,
  };
}
