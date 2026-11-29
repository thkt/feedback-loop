import { spawnSync } from 'node:child_process';
import {
  existsSync,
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
import { errorMessage, hasErrorCode, isRecord, sha256 } from './values.ts';
import type { AffectedChanges } from './changes.ts';
import { gitOutput } from './git.ts';
import { lockfileNames } from './lockfiles.ts';
import type { RecordedInputs } from './record-modules.ts';

type LoadedRecords =
  | { kind: 'usable'; records: Map<string, RecordedInputs>; stale: number }
  // reasonは、全qualityを実行する理由として表示する文である。
  | { kind: 'unusable'; reason: string };

type RecordUpdates = {
  ran: Map<string, RecordedInputs>;
  failed: string[];
};

type Snapshot = { basis: string; comparison: string; changed: Record<string, string | null> };
type Entry = { snapshot: string; files: Record<string, string>; incomplete: boolean };
type ValidRecords = {
  kind: 'valid';
  snapshots: Map<string, Snapshot>;
  entries: Map<string, Entry>;
};
type DependencyRecords =
  | { kind: 'missing' }
  | { kind: 'unreadable'; error: unknown }
  | { kind: 'invalid' }
  | { kind: 'outdated' }
  | ValidRecords;

type CurrentChanges = Pick<
  AffectedChanges,
  'comparison' | 'changed' | 'outside' | 'ancestorLockfiles'
>;

const recordsDirectoryName = '.feedback-loop-records';
const recordsVersion = 4;

function recordsPath(root: string): string {
  return join(root, recordsDirectoryName, 'records.json');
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

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const strings: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== 'string') {
      return undefined;
    }
    strings[key] = item;
  }
  return strings;
}

function snapshotFrom(value: unknown): Snapshot | undefined {
  if (
    !isRecord(value) ||
    typeof value.basis !== 'string' ||
    typeof value.comparison !== 'string' ||
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value.comparison) ||
    !isRecord(value.changed)
  ) {
    return undefined;
  }
  const changed: Record<string, string | null> = {};
  for (const [path, hash] of Object.entries(value.changed)) {
    if (typeof hash !== 'string' && hash !== null) {
      return undefined;
    }
    changed[path] = hash;
  }
  return { basis: value.basis, comparison: value.comparison, changed };
}

function entryFrom(value: unknown, snapshots: Map<string, Snapshot>): Entry | undefined {
  if (
    !isRecord(value) ||
    typeof value.snapshot !== 'string' ||
    !snapshots.has(value.snapshot) ||
    typeof value.incomplete !== 'boolean'
  ) {
    return undefined;
  }
  const files = stringRecord(value.files);
  return files === undefined
    ? undefined
    : { snapshot: value.snapshot, files, incomplete: value.incomplete };
}

function recordsFrom(parsed: unknown): DependencyRecords {
  if (isRecord(parsed) && (parsed.version === 2 || parsed.version === 3)) {
    return { kind: 'outdated' };
  }
  if (
    !isRecord(parsed) ||
    parsed.version !== recordsVersion ||
    !isRecord(parsed.snapshots) ||
    !isRecord(parsed.tests)
  ) {
    return { kind: 'invalid' };
  }
  const snapshots = new Map<string, Snapshot>();
  for (const [id, value] of Object.entries(parsed.snapshots)) {
    const snapshot = snapshotFrom(value);
    if (snapshot === undefined) {
      return { kind: 'invalid' };
    }
    snapshots.set(id, snapshot);
  }
  const entries = new Map<string, Entry>();
  for (const [file, value] of Object.entries(parsed.tests)) {
    const entry = entryFrom(value, snapshots);
    if (entry === undefined) {
      return { kind: 'invalid' };
    }
    entries.set(file, entry);
  }
  return { kind: 'valid', snapshots, entries };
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

export function openRecords(root: string, current: CurrentChanges, testFiles: string[]) {
  const path = recordsPath(root);
  const loaded = readDependencyRecords(path);
  const digests = new Map<string, string>();
  const hash = (file: string) => digest(root, file, digests);
  // 実行前に求めた状態とhashを保存にも使う。実行中に変わった入力は、次回に古い記録として選び直される。
  const snapshot = currentSnapshot(root, current, hash);
  const snapshotId = sha256(JSON.stringify(snapshot));
  const { records, adopted } =
    loaded.kind === 'valid' || loaded.kind === 'missing'
      ? validatedRecords(root, loaded, current, testFiles, hash, snapshot.basis)
      : {
          records: { kind: 'unusable', reason: unusableReason(path, loaded) } as const,
          adopted: new Map<string, string[]>(),
        };
  const entryOf = (files: Iterable<string>, incomplete: boolean): Entry => {
    const hashes = [...new Set(files)]
      .sort()
      .map((file) => [file, readableHash(hash, file) ?? unreadable] as const);
    return {
      snapshot: snapshotId,
      files: Object.fromEntries(hashes),
      incomplete: incomplete || hashes.some(([, recorded]) => recorded === unreadable),
    };
  };
  return {
    records,
    save: ({ ran, failed }: RecordUpdates): void => {
      if (loaded.kind === 'unreadable') {
        throw loaded.error;
      }
      const entries = loaded.kind === 'valid' ? loaded.entries : new Map<string, Entry>();
      for (const [file, files] of adopted) {
        entries.set(file, entryOf(files, false));
      }
      const reads = trackedReads(root, ran);
      for (const [file, inputs] of ran) {
        entries.set(
          file,
          entryOf(
            [...inputs.modules, ...[...inputs.reads].filter((read) => reads.has(read))],
            inputs.incomplete,
          ),
        );
      }
      for (const file of failed) {
        entries.delete(file);
      }
      const snapshots = new Map(loaded.kind === 'valid' ? loaded.snapshots : []);
      snapshots.set(snapshotId, snapshot);
      writeRecords(root, snapshots, entries);
    },
  };
}

export function parentDirectory(path: string): string {
  const parent = posix.dirname(path);
  return parent === '.' ? '' : parent;
}

function within(directory: string, path: string): boolean {
  const local = relative(directory, path);
  return local !== '..' && !local.startsWith(`..${sep}`) && !isAbsolute(local);
}

function ignoreQuery(path: string): string {
  return path === '' ? '.' : path;
}

function canonicalPath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

function trackedReads(root: string, ran: Map<string, RecordedInputs>): Set<string> {
  const reads = [...new Set([...ran.values()].flatMap((inputs) => Array.from(inputs.reads)))];
  if (reads.length === 0) {
    return new Set();
  }
  const shown = gitOutput(root, ['rev-parse', '--show-toplevel']);
  const top = shown === undefined ? undefined : (canonicalPath(shown) ?? shown);
  const candidates = reads.filter(
    (path) =>
      !path.split(/[\\/]/).includes('node_modules') &&
      (!isAbsolute(path) || (top !== undefined && within(top, path))),
  );
  if (candidates.length === 0) {
    return new Set();
  }
  const batch = ignoredAmong(root, candidates);
  if (batch !== undefined) {
    return new Set(candidates.filter((path) => !batch.has(ignoreQuery(path))));
  }
  return new Set(candidates.filter((path) => ignoredAmong(root, [path])?.size === 0));
}

function listedNames(root: string, directory: string, names: string[]): string[] {
  const candidates = names.filter((name) => name !== '.git' && name !== recordsDirectoryName);
  const paths = candidates.map((name) => (directory === '' ? name : join(directory, name)));
  const ignored = ignoredAmong(root, paths);
  return candidates
    .filter((_, index) => {
      const path = paths[index] ?? '';
      return ignored === undefined
        ? ignoredAmong(root, [path])?.size !== 1
        : !ignored.has(ignoreQuery(path));
    })
    .sort();
}

function ignoredAmong(root: string, paths: string[]): Set<string> | undefined {
  const result = spawnSync('git', ['check-ignore', '-z', '--stdin'], {
    cwd: root,
    input: paths.map(ignoreQuery).join('\0'),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return result.status === 0 || result.status === 1
    ? new Set(result.stdout.split('\0').filter(Boolean))
    : undefined;
}

const unreadable = 'unreadable';
const noRecords = '依存記録がありません';
const staleRecords = '依存記録が古いため採用しません';

function unusableReason(
  path: string,
  loaded: Exclude<DependencyRecords, { kind: 'valid' }>,
): string {
  switch (loaded.kind) {
    case 'missing':
      return noRecords;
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

function digest(root: string, path: string, digests: Map<string, string>): string {
  const cached = digests.get(path);
  if (cached !== undefined) {
    return cached;
  }
  const absolute = resolve(root, path);
  const hash = !existsSync(absolute)
    ? 'missing'
    : statSync(absolute).isDirectory()
      ? `directory:${sha256(JSON.stringify(listedNames(root, path, readdirSync(absolute))))}`
      : sha256(readFileSync(absolute));
  digests.set(path, hash);
  return hash;
}

function readableHash(hash: (file: string) => string, path: string): string | null {
  try {
    return hash(path);
  } catch {
    return null;
  }
}

function currentSnapshot(
  root: string,
  { comparison, changed, outside, ancestorLockfiles }: CurrentChanges,
  hash: (file: string) => string,
): Snapshot {
  return {
    basis: sourceBasis(hash, ancestorLockfiles),
    comparison,
    changed: Object.fromEntries(
      [...new Set([...changed, ...outside])].sort().map((path) => [path, readableHash(hash, path)]),
    ),
  };
}

function sourceBasis(hash: (file: string) => string, ancestorLockfiles: string[]): string {
  return JSON.stringify([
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
  ]);
}

function committedChanges(root: string, from: string, to: string): string[] | undefined {
  if (from === to) {
    return [];
  }
  const prefix = gitOutput(root, ['rev-parse', '--show-prefix']);
  const diff = spawnSync(
    'git',
    ['diff', '--name-only', '--no-renames', '--no-relative', '-z', from, to],
    { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  if (prefix === undefined || diff.status !== 0) {
    return undefined;
  }
  return diff.stdout
    .split('\0')
    .filter((path) => path !== '')
    .map((path) => posix.relative(prefix, path));
}

function unchangedOutsideDiff(
  root: string,
  snapshot: Snapshot,
  current: CurrentChanges,
  hash: (file: string) => string,
): boolean {
  const committed = committedChanges(root, snapshot.comparison, current.comparison);
  if (committed === undefined) {
    return false;
  }
  const accounted = new Set([...current.changed, ...current.outside]);
  const candidates = new Set([...Object.keys(snapshot.changed), ...committed]);
  return [...candidates]
    .filter((path) => !accounted.has(path))
    .every((path) => {
      const recorded = snapshot.changed[path];
      return recorded !== undefined && recorded !== null && readableHash(hash, path) === recorded;
    });
}

type Hash = (file: string) => string;

function freshEntries(
  root: string,
  { snapshots, entries }: ValidRecords,
  current: CurrentChanges,
  relevant: [string, Entry][],
  accounted: Set<string>,
  hash: Hash,
  basis: string,
): Map<string, Entry> {
  const verdicts = new Map<string, boolean>();
  const snapshotFresh = (id: string) => {
    let fresh = verdicts.get(id);
    if (fresh === undefined) {
      const snapshot = snapshots.get(id);
      fresh =
        snapshot !== undefined &&
        snapshot.basis === basis &&
        unchangedOutsideDiff(root, snapshot, current, hash);
      verdicts.set(id, fresh);
    }
    return fresh;
  };
  return new Map(
    relevant.filter(
      ([file, entry]) =>
        entries.get(file) === entry &&
        snapshotFresh(entry.snapshot) &&
        Object.entries(entry.files).every(
          ([module, recorded]) => accounted.has(module) || recorded === readableHash(hash, module),
        ),
    ),
  );
}

type WorktreeRecords = { top: string; records: ValidRecords };

function otherWorktreeRecords(
  root: string,
): { own: string; others: WorktreeRecords[] } | undefined {
  const prefix = gitOutput(root, ['rev-parse', '--show-prefix']);
  const shown = gitOutput(root, ['rev-parse', '--show-toplevel']);
  const common = gitOutput(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const listed = gitOutput(root, ['worktree', 'list', '--porcelain']);
  const own = shown === undefined ? undefined : canonicalPath(shown);
  if (prefix === undefined || own === undefined || common === undefined || listed === undefined) {
    return undefined;
  }
  const marker = 'worktree ';
  const tops = [
    dirname(common),
    ...listed
      .split('\n')
      .filter((line) => line.startsWith(marker))
      .map((line) => line.slice(marker.length)),
  ];
  const seen = new Set([own]);
  const others: WorktreeRecords[] = [];
  for (const top of tops) {
    const real = canonicalPath(top);
    if (real === undefined || seen.has(real)) {
      continue;
    }
    seen.add(real);
    const records = readDependencyRecords(join(real, prefix, recordsDirectoryName, 'records.json'));
    if (records.kind === 'valid') {
      others.push({ top: real, records });
    }
  }
  return { own, others };
}

function ownPath(path: string, from: string, to: string): string {
  return isAbsolute(path) && within(from, path) ? join(to, relative(from, path)) : path;
}

function adoptedEntries(
  root: string,
  tests: string[],
  accounted: Set<string>,
  hash: Hash,
  basis: string,
): Map<string, string[]> {
  const adopted = new Map<string, string[]>();
  const worktrees = tests.length === 0 ? undefined : otherWorktreeRecords(root);
  if (worktrees === undefined) {
    return adopted;
  }
  for (const test of tests) {
    for (const { top, records } of worktrees.others) {
      const entry = records.entries.get(test);
      if (
        entry === undefined ||
        entry.incomplete ||
        records.snapshots.get(entry.snapshot)?.basis !== basis
      ) {
        continue;
      }
      const files = Object.entries(entry.files).map(
        ([file, recorded]) => [ownPath(file, top, worktrees.own), recorded] as const,
      );
      if (
        files.every(
          ([file, recorded]) => accounted.has(file) || readableHash(hash, file) === recorded,
        )
      ) {
        adopted.set(
          test,
          files.map(([file]) => file),
        );
        break;
      }
    }
  }
  return adopted;
}

function inputsOf(files: Iterable<string>, incomplete: boolean): RecordedInputs {
  return { modules: new Set(files), reads: new Set(), incomplete };
}

function validatedRecords(
  root: string,
  loaded: ValidRecords | { kind: 'missing' },
  current: CurrentChanges,
  testFiles: string[],
  hash: Hash,
  basis: string,
): { records: LoadedRecords; adopted: Map<string, string[]> } {
  try {
    const accounted = new Set([...current.changed, ...current.changed.map(parentDirectory)]);
    const currentTests = new Set(testFiles);
    const entries = loaded.kind === 'valid' ? loaded.entries : new Map<string, Entry>();
    // 対象外の記録の古い基点で、現行qualityの記録を捨てません。
    const relevant = [...entries].filter(([file]) => currentTests.has(file));
    const fresh =
      loaded.kind === 'valid'
        ? freshEntries(root, loaded, current, relevant, accounted, hash, basis)
        : new Map<string, Entry>();
    const adopted = adoptedEntries(
      root,
      testFiles.filter((file) => !entries.has(file)),
      accounted,
      hash,
      basis,
    );
    const valid = new Map([
      ...[...fresh].map(
        ([file, entry]) => [file, inputsOf(Object.keys(entry.files), entry.incomplete)] as const,
      ),
      ...[...adopted].map(([file, files]) => [file, inputsOf(files, false)] as const),
    ]);
    const stale = relevant.length - fresh.size;
    if (valid.size > 0) {
      return { records: { kind: 'usable', records: valid, stale }, adopted };
    }
    return {
      records: { kind: 'unusable', reason: stale > 0 ? staleRecords : noRecords },
      adopted,
    };
  } catch (error) {
    return {
      records: { kind: 'unusable', reason: `依存記録の入力を確認できません: ${String(error)}` },
      adopted: new Map(),
    };
  }
}

/** 一時ファイルへ書いてから置き換える。書く途中で止まっても、pathに書きかけの内容を残さない。 */
function writeAtomically(path: string, content: string): void {
  const temp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, content);
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

function writeRecords(
  root: string,
  snapshots: Map<string, Snapshot>,
  entries: Map<string, Entry>,
): void {
  const referenced = new Set([...entries.values()].map((entry) => entry.snapshot));
  const kept = [...snapshots].filter(([id]) => referenced.has(id));
  const content = {
    version: recordsVersion,
    snapshots: Object.fromEntries(kept),
    tests: Object.fromEntries(entries),
  };
  writeAtomically(
    join(recordsDirectory(root), 'records.json'),
    `${JSON.stringify(content, null, 2)}\n`,
  );
}
