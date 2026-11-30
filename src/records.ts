import { spawnSync } from 'node:child_process';
import {
  type Stats,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { repoPath } from './config.ts';
import { errorMessage, hasErrorCode, isRecord, sha256, stringRecord } from './values.ts';
import { gitOutput } from './git.ts';
import { lockfileNames } from './lockfiles.ts';

type LoadedRecords =
  | { kind: 'usable'; records: Map<string, Set<string>>; stale: number }
  // reasonは、全qualityを実行する理由として表示する文である。
  | { kind: 'unusable'; reason: string };

type RecordUpdates = {
  ran: Map<string, Set<string>>;
  failed: string[];
  changedAfterRun: string[] | undefined;
};

type Entry = { basis: string; inputs: Record<string, string> };
type DependencyRecords =
  | { kind: 'missing' }
  | { kind: 'unreadable'; error: unknown }
  | { kind: 'invalid' }
  | { kind: 'outdated' }
  | { kind: 'valid'; entries: Map<string, Entry> };

export type RecordChanges = {
  changed: string[];
  outside: string[];
  ancestorLockfiles: string[];
};

type ListingKind = 'list' | 'tree';
export type RecordedReads = {
  modules: Iterable<string>;
  reads: Iterable<string>;
  lists: Iterable<string>;
  trees: Iterable<string>;
};

const recordsDirectoryName = '.feedback-loop-records';
const recordsVersion = 4;
const unlistedNames = new Set(['.git', recordsDirectoryName]);
const unrecordedSegments = new Set(['node_modules', ...unlistedNames]);

function recordsPath(root: string): string {
  return join(root, recordsDirectoryName, 'records.json');
}

export function verifiedPath(root: string): string {
  return join(root, recordsDirectoryName, 'verified.json');
}

/**
 * 実行部が作業ツリーに置くファイルの置き場を作り、そのパスを返す。
 * Codexの既定サンドボックスではGitのディレクトリへ書けないため、worktreeの下に置き、中身をGitの追跡から外す。
 */
export function recordsDirectory(root: string): string {
  const directory = join(root, recordsDirectoryName);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, '.gitignore'), '*\n');
  return directory;
}

function inputKey(root: string, path: string): string {
  try {
    return repoPath(root, path) || '.';
  } catch {
    return resolve(root, path);
  }
}

function listingKey(path: string, kind: ListingKind): string {
  return `${path}\0${kind}`;
}

function parsedKey(key: string): { path: string; kind: ListingKind | undefined } {
  const [path = key, kind] = key.split('\0');
  return { path, kind: kind === 'list' || kind === 'tree' ? kind : undefined };
}

function recordsFrom(parsed: unknown): DependencyRecords {
  if (isRecord(parsed) && (parsed.version === 2 || parsed.version === 3)) {
    return { kind: 'outdated' };
  }
  if (!isRecord(parsed) || parsed.version !== recordsVersion || !isRecord(parsed.tests)) {
    return { kind: 'invalid' };
  }
  const entries = new Map<string, Entry>();
  for (const [file, value] of Object.entries(parsed.tests)) {
    if (!isRecord(value) || typeof value.basis !== 'string') {
      return { kind: 'invalid' };
    }
    const inputs = stringRecord(value.inputs);
    entries.set(file, { basis: value.basis, inputs });
  }
  return { kind: 'valid', entries };
}

function readDependencyRecords(path: string): DependencyRecords {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    return hasErrorCode(error, 'ENOENT') ? { kind: 'missing' } : { kind: 'unreadable', error };
  }
  try {
    return recordsFrom(JSON.parse(text));
  } catch {
    return { kind: 'invalid' };
  }
}

function ignoredPaths(top: string): (fromTop: string) => boolean {
  let ignored: Set<string> | undefined;
  return (fromTop) => {
    ignored ??= new Set(
      gitText(top, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'])
        .split('\0')
        .filter((path) => path !== '')
        .map((path) => path.replace(/\/$/, '')),
    );
    const segments = fromTop.split('/');
    return segments.some((_, index) => ignored?.has(segments.slice(0, index + 1).join('/')));
  };
}

function gitText(cwd: string, args: string[]): string {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  }
  return result.stdout;
}

function topRelative(top: string, absolute: string): string | undefined {
  const fromTop = relative(top, absolute);
  return fromTop === '..' || fromTop.startsWith(`..${sep}`) || isAbsolute(fromTop)
    ? undefined
    : fromTop.split(sep).join('/');
}

type Workspace = { root: string; top: string; ignored: (fromTop: string) => boolean };

function listedNames(workspace: Workspace, absolute: string) {
  return readdirSync(absolute, { withFileTypes: true }).filter((entry) => {
    const fromTop = topRelative(workspace.top, join(absolute, entry.name));
    return !unlistedNames.has(entry.name) && (fromTop === undefined || !workspace.ignored(fromTop));
  });
}

function treePaths(workspace: Workspace, absolute: string, prefix = '', found: string[] = []) {
  for (const entry of listedNames(workspace, absolute)) {
    found.push(`${prefix}${entry.name}`);
    if (entry.isDirectory()) {
      treePaths(workspace, join(absolute, entry.name), `${prefix}${entry.name}/`, found);
    }
  }
  return found;
}

function typeHash(stats: Stats): string {
  if (stats.isDirectory()) {
    return 'type:directory';
  }
  if (stats.isFIFO()) {
    return 'type:fifo';
  }
  if (stats.isSocket()) {
    return 'type:socket';
  }
  return stats.isCharacterDevice() || stats.isBlockDevice() ? 'type:device' : 'type:other';
}

function statOf(absolute: string): Stats | undefined {
  try {
    return statSync(absolute, { throwIfNoEntry: false });
  } catch (error) {
    if (hasErrorCode(error, 'ENOTDIR')) {
      return undefined;
    }
    throw error;
  }
}

function inputHash(workspace: Workspace, key: string): string {
  const { path, kind } = parsedKey(key);
  const absolute = resolve(workspace.root, path);
  const stats = statOf(absolute);
  if (stats === undefined) {
    return 'missing';
  }
  if (kind !== undefined && stats.isDirectory()) {
    const listed =
      kind === 'tree'
        ? treePaths(workspace, absolute)
        : listedNames(workspace, absolute).map((entry) => entry.name);
    return `${kind}:${sha256(JSON.stringify(listed.sort()))}`;
  }
  return stats.isFile() ? sha256(readFileSync(absolute)) : typeHash(stats);
}

function sourceBasis(hash: (file: string) => string, ancestorLockfiles: string[]): string {
  return sha256(
    JSON.stringify([
      process.version,
      process.versions.bun,
      // 導入先ではimport.meta.urlが同梱のruntime.mjsを指し、実行部の変更はそのhashに現れる。記録器だけが別ファイルである。
      ...[
        fileURLToPath(import.meta.url),
        join(dirname(fileURLToPath(import.meta.url)), 'record-modules.ts'),
      ].map(hash),
      ...['.feedback-loop.json', 'bunfig.toml', 'package.json', ...lockfileNames].map(hash),
      // rootにlockfileがない構成で使う、祖先のlockfile。なければ基点は変わらない。
      ...ancestorLockfiles.map(hash),
    ]),
  );
}

function otherWorktrees(root: string, top: string): string[] {
  const common = gitOutput(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const listed = (gitOutput(root, ['worktree', 'list', '--porcelain']) ?? '')
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length));
  const candidates = [...(common === undefined ? [] : [dirname(common)]), ...listed];
  const seen = new Set([top]);
  return candidates.flatMap((candidate) => {
    let path;
    try {
      path = realpathSync(candidate);
    } catch {
      return [];
    }
    if (seen.has(path)) {
      return [];
    }
    seen.add(path);
    return [path];
  });
}

function translatedEntry(entry: Entry, from: string, to: string): Entry {
  const translate = (key: string) => {
    const { path, kind } = parsedKey(key);
    const fromTop = isAbsolute(path) ? topRelative(from, path) : undefined;
    const translated = fromTop === undefined ? path : join(to, fromTop);
    return kind === undefined ? translated : listingKey(translated, kind);
  };
  return {
    basis: entry.basis,
    inputs: Object.fromEntries(
      Object.entries(entry.inputs).map(([path, hash]) => [translate(path), hash]),
    ),
  };
}

function worktreeEntries(root: string, top: string): Map<string, Entry>[] {
  const prefix = gitOutput(root, ['rev-parse', '--show-prefix']) ?? '';
  return otherWorktrees(root, top).flatMap((other) => {
    const loaded = readDependencyRecords(recordsPath(join(other, prefix)));
    if (loaded.kind !== 'valid') {
      return [];
    }
    return [
      new Map(
        [...loaded.entries].map(([file, entry]) => [file, translatedEntry(entry, other, top)]),
      ),
    ];
  });
}

const noRecords = '依存記録がありません';
const staleRecords = '依存記録が古いため採用しません';

function unusableReason(
  path: string,
  loaded: Exclude<DependencyRecords, { kind: 'valid' | 'missing' }>,
): string {
  switch (loaded.kind) {
    case 'unreadable':
      return `${path} を読めないため、記録なしとして扱います: ${errorMessage(loaded.error)}`;
    case 'invalid':
      return `${path} の形が不正なため、記録なしとして扱います`;
    case 'outdated':
      return '依存記録の形が古いため採用しません';
    default:
      // kindに種類が増えたら、ここで型エラーになる。
      return loaded satisfies never;
  }
}

type Validation = {
  basis: string;
  inDiff: Set<string>;
  hash: (path: string) => string;
};

function usable({ basis, inDiff, hash }: Validation, entry: Entry): boolean {
  try {
    return (
      entry.basis === basis &&
      Object.entries(entry.inputs).every(
        ([path, recorded]) => inDiff.has(path) || hash(path) === recorded,
      )
    );
  } catch {
    return false;
  }
}

function chooseEntries(sources: Map<string, Entry>[], testFiles: string[], validation: Validation) {
  const chosen = new Map<string, Entry>();
  let stale = 0;
  for (const file of new Set(testFiles)) {
    const found = sources.flatMap((entries) => entries.get(file) ?? []);
    const first = found.find((entry) => usable(validation, entry));
    if (first !== undefined) {
      chosen.set(file, first);
    } else if (found.length > 0) {
      stale += 1;
    }
  }
  return { chosen, stale };
}

function loadedRecords(chosen: Map<string, Entry>, stale: number): LoadedRecords {
  if (chosen.size === 0) {
    return { kind: 'unusable', reason: stale > 0 ? staleRecords : noRecords };
  }
  return {
    kind: 'usable',
    records: new Map(
      [...chosen].map(([file, entry]) => [file, new Set(Object.keys(entry.inputs))]),
    ),
    stale,
  };
}

function memoized(compute: (path: string) => string): (path: string) => string {
  const cache = new Map<string, string>();
  return (path) => {
    const cached = cache.get(path);
    if (cached !== undefined) {
      return cached;
    }
    const value = compute(path);
    cache.set(path, value);
    return value;
  };
}

function hashedInputs(hash: (path: string) => string, inputs: Set<string>) {
  try {
    return Object.fromEntries([...inputs].sort().map((path) => [path, hash(path)]));
  } catch {
    return undefined;
  }
}

function readInputs(workspace: Workspace, reads: Iterable<string>, kind?: ListingKind): string[] {
  return [...reads].flatMap((path) => {
    const key = inputKey(workspace.root, path);
    const fromTop = topRelative(workspace.top, resolve(workspace.root, key));
    const recordable =
      fromTop !== undefined &&
      !fromTop.split('/').some((segment) => unrecordedSegments.has(segment)) &&
      !workspace.ignored(fromTop);
    if (!recordable) {
      return [];
    }
    return [kind === undefined ? key : listingKey(key, kind)];
  });
}

function workspaceOf(root: string): Workspace {
  const top = realpathSync(gitText(root, ['rev-parse', '--show-toplevel']).trim());
  return { root, top, ignored: ignoredPaths(top) };
}

function diffHashes(workspace: Workspace, paths: string[]): Map<string, string> {
  return new Map(
    paths.map((path) => {
      const key = inputKey(workspace.root, path);
      try {
        return [key, inputHash(workspace, key)];
      } catch {
        return [key, 'unreadable'];
      }
    }),
  );
}

function ancestors(path: string): string[] {
  const parent = posix.dirname(path);
  return parent === path ? [] : [parent, ...ancestors(parent)];
}

function exists(hash: string | undefined): boolean {
  return hash !== undefined && hash !== 'missing';
}

type DuringRun = { paths: Set<string>; parents: Set<string>; ancestors: Set<string> };

function changedDuringRun(before: Map<string, string>, after: Map<string, string>): DuringRun {
  const during: DuringRun = { paths: new Set(), parents: new Set(), ancestors: new Set() };
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    const [was, now] = [before.get(path), after.get(path)];
    if (was !== now) {
      during.paths.add(path);
    }
    if (before.has(path) !== after.has(path) || exists(was) !== exists(now)) {
      const above = ancestors(path);
      during.parents.add(above[0] ?? path);
      above.forEach((ancestor) => during.ancestors.add(ancestor));
    }
  }
  return during;
}

function changedInput(during: DuringRun, key: string): boolean {
  const { path, kind } = parsedKey(key);
  return (
    during.paths.has(path) ||
    (kind !== undefined && during.parents.has(path)) ||
    (kind === 'tree' && during.ancestors.has(path))
  );
}

export function treeState(root: string, paths: string[], ancestorLockfiles: string[]) {
  const workspace = workspaceOf(root);
  const hash = memoized((file) => inputHash(workspace, file));
  const contents = diffHashes(workspace, paths);
  return {
    basis: sourceBasis(hash, ancestorLockfiles),
    hashes: new Map(
      paths.map((path) => [path, contents.get(inputKey(root, path)) ?? 'unreadable']),
    ),
  };
}

export function openRecords(root: string, current: RecordChanges, testFiles: string[]) {
  const path = recordsPath(root);
  const loaded = readDependencyRecords(path);
  const workspace = workspaceOf(root);
  const hash = memoized((file) => inputHash(workspace, file));
  const beforeRun = diffHashes(workspace, [...current.changed, ...current.outside]);
  const validation: Validation = {
    basis: sourceBasis(hash, current.ancestorLockfiles),
    inDiff: new Set(current.changed),
    hash,
  };
  const adopting = loaded.kind === 'missing';
  const { chosen, stale } =
    loaded.kind === 'valid' || adopting
      ? chooseEntries(
          adopting ? worktreeEntries(root, workspace.top) : [loaded.entries],
          testFiles,
          validation,
        )
      : { chosen: new Map<string, Entry>(), stale: 0 };
  const records: LoadedRecords =
    loaded.kind === 'valid' || loaded.kind === 'missing'
      ? loadedRecords(chosen, stale)
      : { kind: 'unusable', reason: unusableReason(path, loaded) };
  return {
    records,
    top: workspace.top,
    inputsOf: ({ modules, reads, lists, trees }: RecordedReads) =>
      new Set([
        ...[...modules].map((module) => inputKey(root, module)),
        ...readInputs(workspace, reads),
        ...readInputs(workspace, lists, 'list'),
        ...readInputs(workspace, trees, 'tree'),
      ]),
    save: ({ ran, failed, changedAfterRun }: RecordUpdates): void => {
      if (loaded.kind === 'unreadable') {
        throw loaded.error;
      }
      const entries = new Map(loaded.kind === 'valid' ? loaded.entries : adopting ? chosen : []);
      const during =
        changedAfterRun === undefined
          ? undefined
          : changedDuringRun(beforeRun, diffHashes(workspace, changedAfterRun));
      for (const [file, inputs] of ran) {
        const unchanged =
          during !== undefined && ![...inputs].some((input) => changedInput(during, input));
        const hashed = unchanged ? hashedInputs(hash, inputs) : undefined;
        if (hashed === undefined) {
          entries.delete(file);
        } else {
          entries.set(file, { basis: validation.basis, inputs: hashed });
        }
      }
      for (const file of failed) {
        entries.delete(file);
      }
      writeRecords(root, entries);
    },
  };
}

/** 一時ファイルへ書いてから置き換える。書く途中で止まっても、pathに書きかけの内容を残さない。 */
export function writeAtomically(path: string, content: string): void {
  const temp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, content);
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

function writeRecords(root: string, entries: Map<string, Entry>): void {
  const content = { version: recordsVersion, tests: Object.fromEntries(entries) };
  writeAtomically(
    join(recordsDirectory(root), 'records.json'),
    `${JSON.stringify(content, null, 2)}\n`,
  );
}
