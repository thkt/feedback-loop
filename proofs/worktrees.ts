import type { ProofContext, RecordsApi } from './types.ts';
import { combinations } from './transitions.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, parse } from 'node:path';

export async function compareWorktrees({
  temp,
  original,
  current,
  baseline,
  sources,
}: ProofContext) {
  const main = join(temp, 'main-tree');
  const peer = join(temp, 'peer-tree');
  const subject = join(temp, 'subject-tree');
  mkdirSync(main);
  function git(...args: string[]) {
    execFileSync(
      'git',
      [
        '-c',
        'user.name=fixture',
        '-c',
        'user.email=fixture@example.org',
        '-c',
        'commit.gpgSign=false',
        '-c',
        'core.hooksPath=/dev/null',
        ...args,
      ],
      { cwd: main },
    );
  }
  git('init', '-q');
  git('commit', '--allow-empty', '-qm', 'fixture');
  git('worktree', 'add', '-q', '--detach', peer);
  git('worktree', 'add', '-q', '--detach', subject);
  const record = (dir: string) => join(current.recordsDirectory(dir), 'records.json');
  const files = ['y', 'x', 'x', 'none'];
  function writeSnapshot(dir: string, mode: string, i: number, basis: string) {
    const file = record(dir);
    rmSync(file, { force: true });
    if (mode === 'missing') return;
    if (mode === 'bad') {
      writeFileSync(file, '{');
      return;
    }
    const inputs = { [join(dir, 'absent')]: 'missing', ['tag-' + i]: 'missing' };
    const valid = { basis, inputs },
      stale = { basis: 'old', inputs };
    const tests = {
      x: mode === 'stale' ? stale : valid,
      y: mode === 'mixed' ? stale : valid,
      untouched: valid,
    };
    writeFileSync(file, JSON.stringify({ version: 4, tests }));
  }
  function observe(api: RecordsApi, a: string, b: string, local: string) {
    const basis = api.treeState(subject, [], []).basis;
    const dirs = [main, peer, subject];
    [a, b, local].forEach((mode, i) => writeSnapshot(dirs[i]!, mode, i, basis));
    const session = api.openRecords(
      subject,
      { changed: [], outside: [], ancestorLockfiles: [] },
      files,
    );
    const old = 'records' in session;
    assert.equal(old, api === original);
    const entries = old ? session.records.records : session.previous;
    const reason = old ? session.records.reason : session.fullRunReason;
    const count = old ? session.records.stale : session.stale;
    // Old records of rejected/missing tests have no exposed stale count.
    const stale = reason === undefined ? count : undefined;
    if (old) session.save({ ran: new Map(), failed: [], changedAfterRun: [] });
    else session.save(new Map(), [], true);
    const bytes = readFileSync(record(subject), 'utf8').replaceAll(
      '"basis": "' + basis + '"',
      '"basis": "<current>"',
    );
    return {
      reason,
      stale,
      inputs: [...(entries ?? [])].map(([key, values]) => [key, [...values]]),
      bytes,
    };
  }
  let cases = 0;
  for (const mainState of ['missing', 'stale', 'mixed', 'valid']) {
    for (const peerState of ['bad', 'stale', 'mixed', 'valid']) {
      for (const local of ['missing', 'bad', 'mixed', 'valid']) {
        const previous = observe(original, mainState, peerState, local);
        assert.deepEqual(
          observe(current, mainState, peerState, local),
          previous,
          [mainState, peerState, local].join('/'),
        );
        cases++;
      }
    }
  }
  console.log(
    cases + ' linked-worktree acquisitions and serialized cache snapshots match ' + baseline,
  );
  await compareLocks(main, git, sources, baseline);
}

async function compareLocks(
  main: string,
  git: (...args: string[]) => void,
  sources: [string, string],
  baseline: string,
) {
  const app = join(main, 'packages', 'app');
  mkdirSync(app, { recursive: true });
  writeFileSync(join(main, 'packages/pnpm-lock.yaml'), 'tracked');
  writeFileSync(join(main, 'bun.lock'), 'tracked');
  writeFileSync(join(app, 'marker'), 'tracked');
  git('add', 'bun.lock', 'packages');
  git('commit', '-qm', 'locks');
  const apis = await Promise.all(sources.map((dir) => import(join(dir, 'changes.ts'))));
  let lockCases = 0;
  const scenarios = combinations(
    ['deleted', 'changed', 'tracked'],
    [false, true],
    [false, true],
    ['bun', 'npm', 'pnpm'],
  );
  for (const [outer, middle, local, manager] of scenarios) {
    const outerPath = join(main, 'bun.lock');
    if (outer === 'deleted') rmSync(outerPath, { force: true });
    else writeFileSync(outerPath, outer);
    for (const [dir, present] of [
      [app, local],
      [join(main, 'packages'), middle],
    ] as const) {
      const file = join(dir, 'bun.lock');
      if (present) writeFileSync(file, 'untracked');
      else rmSync(file, { force: true });
    }
    const [before, after] = await Promise.all(
      apis.map((api) => {
        const base = api.comparisonBase(app, { base: 'HEAD' });
        return api.affectedChanges(app, base, manager);
      }),
    );
    assert.deepEqual(after, before, [outer, middle, local, manager].join('/'));
    lockCases++;
  }
  for (const dir of [main, join(main, 'packages'), app]) {
    rmSync(join(dir, 'bun.lock'), { force: true });
  }
  const inspectors = await Promise.all(sources.map((dir) => import(join(dir, 'inspect.ts'))));
  for (const [i, api] of apis.entries()) {
    const base = api.comparisonBase(app, { base: 'HEAD' });
    assert.equal(inspectors[i].detectPackageManager(app, main, undefined).packageManager, 'pnpm');
    // Simulate Git returning the filesystem root. The shared legacy stop test
    // appends one more separator, so this misses even the known pnpm ancestor.
    assert.equal(
      inspectors[i].detectPackageManager(app, parse(app).root, undefined).packageManager,
      null,
    );
    const deleted = await api.affectedChanges(app, base, 'bun');
    assert.deepEqual(deleted.lockfileChanges, ['../../bun.lock']);
    assert.deepEqual(deleted.ancestorLockfiles, []);
    writeFileSync(join(app, 'yarn.lock'), '');
    try {
      const shadowed = await api.affectedChanges(app, base, 'bun');
      assert.deepEqual(shadowed.lockfileChanges, []);
      assert.deepEqual(shadowed.ancestorLockfiles, []);
    } finally {
      rmSync(join(app, 'yarn.lock'));
    }
  }
  console.log(
    'Both versions select different ancestors for manager detection and deleted lockfile changes; a local yarn.lock masks the latter.',
  );
  console.log(lockCases + ' ancestor lockfile observations match ' + baseline);
}
