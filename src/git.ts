import type { ComparisonBase } from './changes.ts';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { posix, resolve } from 'node:path';
import { errorMessage } from './values.ts';

export function gitOutput(root: string, args: string[], env?: NodeJS.ProcessEnv) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', env });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

/**
 * 参照をcommitのobject idへ解決する。subjectは、診断に書く参照の出どころである。
 * 解決できなければ、gitの示す理由を付けて失敗する。
 */
export function resolveCommit(root: string, ref: string, subject: string): string {
  const unreadable = `${subject}をGitのcommitとして読めません: ${ref}`;
  // -で始まる名前は、gitがオプションとして読む。
  assert(!ref.startsWith('-'), unreadable);
  // :/<文>のような参照は、^{commit}を続けて書けない。object idへ解決してから、commitへたどる。
  let commit = ref;
  for (const revision of [(id: string) => id, (id: string) => `${id}^{commit}`]) {
    const result = spawnSync('git', ['rev-parse', '--verify', revision(commit)], {
      cwd: root,
      encoding: 'utf8',
    });
    commit = result.status === 0 ? result.stdout.trim() : '';
    // ^HEADのような除外の指定は、検証を通って^付きのidになる。object idだけを受け取る。
    if (!/^[0-9a-f]{40,64}$/.test(commit)) {
      const reason = result.error?.message ?? result.stderr.trim();
      assert.fail(reason ? `${unreadable}（${reason}）` : unreadable);
    }
  }
  return commit;
}

/** baseは比較元の候補で、commitはその指すcommit。決められない場合はnullで、reasonがその理由である。 */
export type DefaultBase = { base: string; commit: string } | { base: null; reason: string };

/** origin/HEADの指す先を優先し、なければmainとmasterのうち1つだけある方を比較元の候補にする。 */
export function defaultBase(root: string): DefaultBase {
  const verified = (ref: string) => gitOutput(root, ['rev-parse', '--verify', '--quiet', ref]);
  const remoteHead = gitOutput(root, [
    'symbolic-ref',
    '--quiet',
    '--short',
    'refs/remotes/origin/HEAD',
  ]);
  if (remoteHead) {
    // リモートで既定のブランチを改名した後にfetch --pruneすると、指す先のないorigin/HEADが残る。
    const commit = verified(`refs/remotes/${remoteHead}`);
    return commit
      ? { base: remoteHead, commit }
      : { base: null, reason: `origin/HEADの指す先の${remoteHead}がありません` };
  }
  for (const [prefix, label] of [
    ['refs/remotes/origin/', 'origin/'],
    ['refs/heads/', ''],
  ]) {
    const found = ['main', 'master'].flatMap((name) => {
      const commit = verified(`${prefix}${name}`);
      return commit ? [{ base: `${label}${name}`, commit }] : [];
    });
    if (found.length === 1 && found[0]) {
      return found[0];
    }
    if (found.length > 1) {
      return { base: null, reason: `${label}mainと${label}masterの両方があります` };
    }
  }
  return { base: null, reason: 'origin/HEADがなく、mainもmasterもありません' };
}

/** 比較元とHEADに分岐点がない。浅いcloneや、履歴を共有しないbranchがこれに当たる。 */
class NoMergeBase extends Error {}

function git(root: string, args: string[]): Promise<string> {
  return new Promise((done, fail) => {
    execFile(
      'git',
      args,
      { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          fail(new Error(`git ${args.join(' ')} failed: ${stderr}`));
        } else {
          done(stdout);
        }
      },
    );
  });
}

type DiffBase = string | ComparisonBase;

function mergeBase(root: string, base: DiffBase) {
  const commit = typeof base === 'string' ? base : base.commit;
  return git(root, ['merge-base', commit, 'HEAD']).catch((error: unknown) => {
    if (typeof base !== 'string') {
      assert.fail(
        `${base.subject}とHEADの分岐点を求められません: ${base.ref}（${errorMessage(error)}）`,
      );
    }
    throw new NoMergeBase(errorMessage(error));
  });
}

function nulSeparated(text: string): string[] {
  return text.split('\0').filter((path) => path !== '');
}

function prefixOf(root: string) {
  return git(root, ['rev-parse', '--show-prefix']).then((prefix) => prefix.trim());
}

function untrackedPaths(root: string, wholeTree: boolean, paths: string[] = []) {
  const scope = wholeTree ? ['--', ':/'] : paths.length ? ['--', ...paths] : [];
  return git(root, [
    'ls-files',
    '--others',
    '--exclude-standard',
    ...(wholeTree ? ['--full-name'] : []),
    '-z',
    ...scope,
  ]).then(nulSeparated);
}

function outsideRoot(prefix: string, paths: string[]) {
  return paths
    .filter((path) => !path.startsWith(prefix))
    .map((path) => posix.relative(prefix, path));
}

async function trackedChanges(
  root: string,
  base: DiffBase,
  format: '--name-only' | '--name-status',
  existingOnly = false,
) {
  const [merged, untracked, prefix] = await Promise.all([
    mergeBase(root, base),
    untrackedPaths(root, format === '--name-status'),
    prefixOf(root),
  ]);
  const comparison = merged.trim();
  const fields = await git(root, [
    'diff',
    format,
    '--no-renames',
    '--no-relative',
    ...(existingOnly ? ['--diff-filter=d'] : []),
    '-z',
    comparison,
  ]).then(nulSeparated);
  return { fields, untracked, prefix, comparison };
}

/**
 * baseとの分岐点と、そこからの変更を返す。
 * changedはrootの中の変更、outsideはrootの外にある追跡済みファイルの変更で、どちらもrootからの相対パスである。
 * topはGitのルートの絶対パスである。
 * --no-renames により rename は旧パスと新パスの両方を数える。
 * existingOnlyなら、削除したパスと改名前のパスを含めない。
 */
export async function changesSince(root: string, base: DiffBase, existingOnly = false) {
  const { fields, untracked, prefix, comparison } = await trackedChanges(
    root,
    base,
    '--name-only',
    existingOnly,
  );
  const up = '../'.repeat(prefix.split('/').filter(Boolean).length);
  const inside = fields
    .filter((path) => path.startsWith(prefix))
    .map((path) => path.slice(prefix.length));
  return {
    comparison,
    changed: [...new Set([...inside, ...untracked])],
    untracked,
    outside: outsideRoot(prefix, fields),
    top: resolve(root, up),
  };
}

/** pathsのうち、未追跡のファイルを返す。pathsはrootからの相対パスで、rootの外でもよい。 */
export async function untrackedAmong(root: string, paths: string[]): Promise<string[]> {
  return paths.length === 0 ? [] : untrackedPaths(root, false, paths);
}

export async function untrackedOutsideRoot(root: string): Promise<string[]> {
  const [prefix, untracked] = await Promise.all([prefixOf(root), untrackedPaths(root, true)]);
  return outsideRoot(prefix, untracked);
}

export async function changesWithStatus(root: string, base: DiffBase) {
  const { fields, untracked, prefix } = await trackedChanges(root, base, '--name-status');
  const fromRoot = (path: string) => posix.relative(prefix, path);
  return [
    ...fields.flatMap((status, index) =>
      index % 2 === 0 ? [{ status, path: fromRoot(fields[index + 1] ?? '') }] : [],
    ),
    ...untracked.map((path) => ({ status: 'A', path: fromRoot(path) })),
  ];
}
