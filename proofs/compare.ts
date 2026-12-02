import type { FileUpdate } from '../src/records.ts';
import type {
  ProofContext,
  RecordsApi,
  HistoricalModule,
  HistoricalSession,
  OldState,
  Change,
} from './types.ts';
import { compareWorktrees } from './worktrees.ts';
import { compareTransitions, projectOldMap } from './transitions.ts';
// Run with bun proofs/compare.ts. Both versions operate on the same disposable Git checkout.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  chmodSync,
  cpSync,
  symlinkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { formatMutationTestingJson } from '@mizchi/mutator';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as current from '../src/records.ts';
import * as currentGit from '../src/git.ts';
import { selectBunQuality } from '../src/bun.ts';
import { isFullRunInput, selectQuality } from '../src/selection.ts';
import { classification, mutationTestFiles } from '../src/classification.ts';
import { mappedTests, matchesAny, readConfig } from '../src/config.ts';

const baseline = '854785f1096de501e58a28faf1420dd173e89570';
const temp = realpathSync(mkdtempSync(join(tmpdir(), 'feedback-records-proof-')));
try {
  const archive = execFileSync('git', ['archive', baseline, 'src'], {
    cwd: resolve(import.meta.dir, '..'),
  });
  execFileSync('tar', ['-x', '-C', temp], { input: archive });
  const original = await import(pathToFileURL(join(temp, 'src/records.ts')).href);
  const root = join(temp, 'repo');
  mkdirSync(root);
  execFileSync('git', ['init', '-q', root]);
  const record = join(current.recordsDirectory(root), 'records.json');
  const directory = join(root, 'data');
  mkdirSync(directory);
  const input = 'data/input';
  const absolute = join(root, input);
  const tests = ['first', 'second', 'untouched'];
  const fixtures = {
    missing: undefined,
    unreadable: 'directory',
    truncated: '{',
    v2: '{"version":2}',
    v3: '{"version":3}',
    future: '{"version":5,"tests":{}}',
    badInputs: '{"version":4,"tests":{"first":{"basis":"old","inputs":{"x":42}}}}',
    empty: '{"version":4,"tests":{}}',
    current: 'valid',
    mixed: 'mixed',
    stale: 'stale',
  };

  // Git does not track empty directories. Recursive listing dependencies do.
  const walk = join(root, 'walk-input');
  mkdirSync(join(walk, 'nested'), { recursive: true });
  const listKey = 'walk-input\0list';
  const treeKey = 'walk-input\0tree';
  const inventory = () =>
    execFileSync(
      'git',
      ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', 'walk-input'],
      { cwd: root },
    );
  function listingHashes(api: RecordsApi) {
    rmSync(record, { force: true });
    const session = api.openRecords(
      root,
      { changed: [], outside: [], ancestorLockfiles: [] },
      tests,
    );
    const ran = new Map([['first', new Set([listKey, treeKey])]]);
    if ('records' in session) session.save({ ran, failed: [], changedAfterRun: [] });
    else session.save(ran, [], true);
    return JSON.parse(readFileSync(record, 'utf8')).tests.first.inputs;
  }
  const filesBefore = inventory();
  const beforeEmpty = listingHashes(original);
  assert.deepEqual(listingHashes(current), beforeEmpty);
  mkdirSync(join(walk, 'nested', 'empty'));
  const afterEmpty = listingHashes(original);
  assert.deepEqual(listingHashes(current), afterEmpty);
  assert.deepEqual(inventory(), filesBefore);
  assert.equal(afterEmpty[listKey], beforeEmpty[listKey]);
  assert.notEqual(afterEmpty[treeKey], beforeEmpty[treeKey]);
  const empty = join(walk, 'nested', 'empty');
  rmSync(empty, { recursive: true });
  writeFileSync(empty, 'a file occupying the old directory name');
  assert.deepEqual(listingHashes(original), afterEmpty);
  assert.deepEqual(listingHashes(current), afterEmpty);
  rmSync(empty);
  symlinkSync(directory, empty, 'dir');
  writeFileSync(join(directory, 'link-target-input'), 'outside the recorded tree');
  assert.deepEqual(listingHashes(original), afterEmpty);
  assert.deepEqual(listingHashes(current), afterEmpty);
  rmSync(join(directory, 'link-target-input'));
  console.log(
    'Counterexample: both versions give an empty directory, a same-named file and a link to a populated directory the same recursive name hash.',
  );
  rmSync(walk, { recursive: true });
  rmSync(record);
  console.log(
    'Counterexample: adding an empty grandchild changes the recursive listing hash in both versions while Git inventory and shallow hash stay equal.',
  );

  function seedRecord(fixture: string | undefined, basis: string) {
    rmSync(record, { recursive: true, force: true });
    if (fixture === 'directory') mkdirSync(record);
    else if (fixture !== undefined && ['valid', 'mixed', 'stale'].includes(fixture)) {
      const entries = Object.fromEntries(
        tests.map((file) => [
          file,
          {
            basis:
              fixture === 'stale' || (fixture === 'mixed' && file === 'second') ? 'old' : basis,
            inputs: {},
          },
        ]),
      );
      writeFileSync(record, JSON.stringify({ version: 4, tests: entries }));
    } else if (fixture !== undefined) writeFileSync(record, fixture);
  }

  function visibleSession(session: HistoricalSession) {
    const old = 'records' in session;
    const previous = old ? session.records.records : session.previous;
    const reason = old ? session.records.reason : session.fullRunReason;
    const count = old ? session.records.stale : session.stale;
    return {
      prior: [...(previous ?? [])].map(([file, paths]) => [file, [...paths]]),
      reason,
      stale: reason === undefined ? count : undefined,
    };
  }

  function changeInput(event: string) {
    if (event === 'edited' || event === 'restored') writeFileSync(absolute, 'new');
    if (event === 'restored') {
      assert.equal(readFileSync(absolute, 'utf8'), 'new');
      writeFileSync(absolute, 'original');
    }
    if (event === 'removed') rmSync(absolute);
  }

  function observe(api: RecordsApi, fixture: string | undefined, event: string) {
    writeFileSync(absolute, 'original');
    const basis = api.treeState(root, [], []).basis;
    seedRecord(fixture, basis);
    const before = event === 'enters-diff' ? [] : [input];
    const changes = { changed: before, outside: [], ancestorLockfiles: [] };
    const session = api.openRecords(root, changes, tests);
    const old = 'records' in session;
    assert.equal(old, api === original);
    const { prior, reason, stale } = visibleSession(session);
    const inputs = session.inputsOf({
      modules: [],
      reads: [absolute],
      lists: [directory],
      trees: [root],
    });
    const ran = new Map([
      ['first', inputs],
      ['empty-inputs', new Set<string>()],
      ['parent-list', new Set(['data\0list'])],
      ['ancestor-list', new Set(['.\0list'])],
      ['ancestor-tree', new Set(['.\0tree'])],
      ['parent-tree', new Set(['data\0tree'])],
      ['other-file', new Set(['other'])],
    ]);
    const failed = ['second'];
    const after = event === 'unknown' ? undefined : event === 'leaves-diff' ? [] : [input];
    changeInput(event);
    const save = () => {
      if (old) session.save({ ran, failed, changedAfterRun: after });
      else
        session.save(
          new Map<string, FileUpdate>([...ran, ...failed.map((file) => [file, 'drop'] as const)]),
          after,
          true,
        );
    };
    let saved;
    if (fixture === 'directory') {
      assert.throws(save, (error) => {
        assert(error instanceof Error && 'code' in error);
        saved = { code: error.code, message: error.message };
        return error.code === 'EISDIR';
      });
    } else {
      save();
      // A runtime revision changes its own basis by design. Match only this version's exact hash.
      saved = readFileSync(record, 'utf8').replaceAll(
        '"basis": "' + basis + '"',
        '"basis": "<this revision>"',
      );
    }
    return { reason, stale, prior, inputs: [...inputs], saved };
  }

  // Check the actual adapters on both sides of the per-key Lean model.
  const currentSnapshot = join(temp, 'current');
  cpSync(resolve(import.meta.dir, '../src'), currentSnapshot, { recursive: true });
  const expose: ProofContext['expose'] = async (directory, file, symbols, stopBefore) => {
    const path = join(directory, 'probe-' + symbols.join('-') + '-' + file);
    let source = readFileSync(join(directory, file), 'utf8');
    if (stopBefore !== undefined) {
      const index = source.lastIndexOf(stopBefore);
      assert(index >= 0);
      source = source.slice(0, index);
    }
    writeFileSync(path, source + '\nexport { ' + symbols.join(', ') + ' };\n');
    const api = await import(pathToFileURL(path).href);
    for (const symbol of symbols) assert(Object.hasOwn(api, symbol), symbol);
    return api;
  };
  function observeCall(fn: () => unknown) {
    try {
      return { result: fn() };
    } catch (error) {
      assert(error instanceof Error);
      return { name: error.name, message: error.message };
    }
  }
  const sources: [string, string] = [join(temp, 'src'), currentSnapshot];
  const oldConfig = await import(pathToFileURL(join(sources[0], 'config.ts')).href);
  const patterns = [
    '*',
    '**',
    '**/*.ts',
    '?',
    'a[1]',
    'a+b',
    'a.b',
    'a/b',
    'a\\b',
    '$',
    '(a)',
    'package.json',
    '',
  ];
  const paths = [
    ...patterns,
    'a.ts',
    'x/a.ts',
    'a1',
    'a\nb',
    'scripts/feedback-loop/runtime.mjs',
    'bun.lock',
  ];
  const defaults = readConfig(resolve(import.meta.dir, '..'));
  const baseChanges = {
    comparison: 'HEAD',
    changed: [],
    outside: [],
    untracked: [],
    ancestorLockfiles: [],
    lockfileChanges: [],
  };
  const unexpectedRun = (): never => {
    throw new Error('unexpected command execution');
  };
  let globCases = 0;
  for (const path of paths) {
    for (const first of patterns) {
      for (const second of patterns) {
        const globs = [first, second];
        const config = {
          ...defaults,
          testGlobs: globs,
          ignoredChanges: globs,
          globalChanges: globs,
          dependencies: [
            { inputs: globs, tests: ['first', 'first'] },
            { inputs: [second], tests: ['second'] },
          ],
        };
        assert.equal(matchesAny(path, globs), oldConfig.isTestFile(path, config));
        assert.equal(matchesAny(path, globs), oldConfig.ignoresChange(path, config));
        assert.equal(
          isFullRunInput(path, { ...baseChanges, lockfileChanges: [] }, config),
          oldConfig.requiresFullRun(path, config),
        );
        assert.equal(
          isFullRunInput(path, { ...baseChanges, lockfileChanges: [path] }, config),
          true,
        );
        assert.deepEqual(mappedTests(path, config), oldConfig.mappedTests(path, config));
        globCases++;
      }
    }
  }
  console.log(
    globCases +
      ' ordered glob pairs and paths preserve classification, exemptions, full runs and duplicate dependency targets.',
  );
  await compareWorktrees({ temp, expose, original, current, baseline, sources });
  await compareTransitions({ temp, sources, expose, baseline, original, current });
  const [oldRecorder, newRecorder] = await Promise.all(
    sources.map((directory) =>
      expose(directory, 'record-modules.ts', ['fileReaders', 'readKind', 'recordLine']),
    ),
  );
  assert(oldRecorder && newRecorder);
  assert.deepEqual(newRecorder.fileReaders, oldRecorder.fileReaders);
  let recorderCases = 1;
  for (const name of [...oldRecorder.fileReaders, 'file']) {
    for (const options of [
      null,
      'utf8',
      {},
      { recursive: false },
      { recursive: true },
      Object.create({ recursive: true }),
      {
        get recursive() {
          throw Error('getter invoked');
        },
      },
    ]) {
      assert.deepEqual(
        observeCall((): unknown => newRecorder.readKind(name, options)),
        observeCall((): unknown => oldRecorder.readKind(name, options)),
      );
      recorderCases++;
    }
  }
  for (const kind of [
    'module',
    'read',
    'list',
    'tree',
    '',
    '__proto__',
    'constructor',
    'toString',
    null,
    0,
    {},
    [],
  ]) {
    for (const fields of [
      ['owner', 'path', kind],
      [null, 'path', kind],
      ['owner', 3, kind],
      ['owner', 'path', kind, 'extra'],
    ]) {
      const args = [JSON.stringify(fields), 'record.jsonl'] as const;
      assert.deepEqual(
        observeCall((): unknown => newRecorder.recordLine(...args)),
        observeCall((): unknown => oldRecorder.recordLine(...args)),
      );
      recorderCases++;
    }
  }
  console.log(recorderCases + ' recorder observations match ' + baseline);

  const inspectors = await Promise.all(
    sources.map((directory) => import(pathToFileURL(join(directory, 'inspect.ts')).href)),
  );
  const top = join(temp, 'managers');
  const parent = join(top, 'workspace');
  const project = join(parent, 'app');
  mkdirSync(project, { recursive: true });
  const lockfiles = ['bun.lock', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml'];
  function seedLocks(directory: string, mask: number) {
    for (const [i, file] of lockfiles.entries()) {
      const path = join(directory, file);
      if (mask & (1 << i)) writeFileSync(path, '');
      else rmSync(path, { force: true });
    }
  }
  writeFileSync(join(top, 'pnpm-lock.yaml'), '');
  let managerCases = 0;
  for (const ancestor of [
    undefined,
    '{',
    '{}',
    '{"packageManager":"@1"}',
    '{"packageManager":"bun@1"}',
  ]) {
    const manifest = join(parent, 'package.json');
    if (ancestor === undefined) rmSync(manifest, { force: true });
    else writeFileSync(manifest, ancestor);
    for (let above = 0; above < 16; above++) {
      seedLocks(parent, above);
      for (let local = 0; local < 16; local++) {
        seedLocks(project, local);
        for (const declared of [
          undefined,
          null,
          1,
          {},
          '',
          '@2',
          'bun@1',
          'npm',
          'pnpm@8',
          'yarn',
          '__proto__',
        ]) {
          const [old, updated] = inspectors.map((api) =>
            observeCall(() => api.detectPackageManager(project, top, declared)),
          );
          assert.deepEqual(updated, old, JSON.stringify({ ancestor, above, local, declared }));
          managerCases++;
        }
      }
    }
  }
  console.log(managerCases + ' package manager decisions and errors match ' + baseline);
  const { recordUpdates: oldUpdates } = await expose(sources[0], 'bun.ts', ['recordUpdates']);
  const recordChanges = { changed: [], outside: [], ancestorLockfiles: [] };
  // Keep the same two open sessions across trials: each save starts with its own seed.
  function recordWriter(api: RecordsApi, seeded: boolean) {
    const basis = api.treeState(root, [], []).basis;
    const tests = seeded ? { second: { basis, inputs: {} }, retained: { basis, inputs: {} } } : {};
    writeFileSync(record, JSON.stringify({ version: 4, tests }));
    const session = api.openRecords(root, recordChanges, ['first', 'second']);
    return (batch: Map<string, OldState>, settled: boolean) => {
      if ('records' in session)
        session.save({ ...oldUpdates(batch, settled), changedAfterRun: [] });
      else session.save(projectOldMap(batch), [], settled);
      return readFileSync(record, 'utf8').replaceAll(basis, '<basis>');
    };
  }
  const writers = [false, true].map(
    (seeded) => [recordWriter(original, seeded), recordWriter(current, seeded)] as const,
  );
  const states = [
    ...['running', 'excluded', 'skipped'].map((status) => ({ status })),
    { status: 'passed', modules: new Set<string>() },
    { status: 'passed', modules: new Set([input]) },
    { status: 'failed', modules: undefined },
    { status: 'failed', modules: new Set([input]) },
  ];
  let updatesCompared = 0;
  for (const left of states) {
    for (const right of states) {
      for (const settled of [false, true]) {
        const batch = new Map([
          ['first', left],
          ['second', right],
        ]);
        for (const [before, after] of writers) {
          assert.equal(after(batch, settled), before(batch, settled));
          updatesCompared++;
        }
      }
    }
  }
  console.log(updatesCompared + ' serialized Bun cache updates match ' + baseline);

  const originalGit = await import(pathToFileURL(join(temp, 'src/git.ts')).href);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
  writeFileSync(join(directory, 'tracked'), 'initial');
  git('add', 'data/tracked');
  git('-c', 'user.name=Proof', '-c', 'user.email=proof@localhost', 'commit', '-qm', 'fixture');
  git('mv', 'data/tracked', 'renamed');
  writeFileSync(join(directory, 'new file'), '');
  writeFileSync(join(root, 'outside'), '');
  const priorHead = git('rev-parse', 'HEAD').toString().trim();
  const status = () => git('status', '--porcelain=v1', '-z', '--untracked-files=all');
  const beforeCommit = status();
  const committedChanges = (api: typeof currentGit) => api.changesSince(root, priorHead);
  const prior = await committedChanges(currentGit);
  assert.deepEqual(prior, await committedChanges(originalGit));
  const spaced = join(root, ' leading space');
  mkdirSync(spaced);
  writeFileSync(join(spaced, 'tracked'), 'before');
  git('add', ' leading space/tracked');
  git(
    '-c',
    'user.name=Proof',
    '-c',
    'user.email=proof@localhost',
    'commit',
    '--only',
    '-qm',
    'space prefix',
    '--',
    ' leading space/tracked',
  );
  // A porcelain-only implementation sees identical bytes before and after this commit.
  assert.deepEqual(status(), beforeCommit);
  const afterCommit = await committedChanges(currentGit);
  assert.deepEqual(afterCommit, await committedChanges(originalGit));
  assert(!prior.changed.includes(' leading space/tracked'));
  assert(afterCommit.changed.includes(' leading space/tracked'));
  writeFileSync(join(spaced, 'tracked'), 'after');
  writeFileSync(join(directory, 'line\nbreak'), '');
  const spacedPath = ' leading space/tracked';
  const inventoryArgs = ['ls-files', '-z', '--', spacedPath];
  const legacyRecords = await expose(sources[0], 'records.ts', ['gitText']);
  const blob = 'x'.repeat(2 * 1024 * 1024);
  const oid = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: root, input: blob })
    .toString()
    .trim();
  const blobArgs = ['cat-file', 'blob', oid];
  for (const strictRead of [legacyRecords.gitText, currentGit.gitText]) {
    assert.equal(strictRead(root, inventoryArgs), spacedPath + '\0');
    assert.equal(strictRead(root, blobArgs), blob);
    assert.throws(() => strictRead(root, ['invalid-command']), /git invalid-command failed:/);
  }
  for (const api of [originalGit, currentGit]) {
    assert.equal(api.gitOutput(root, inventoryArgs), spacedPath.trimStart() + '\0');
    assert.equal(api.gitOutput(root, ['invalid-command']), undefined);
    assert.equal(api.gitOutput(root, blobArgs), undefined);
  }
  for (const api of [originalGit, currentGit]) {
    const result = await api.changesSince(spaced, 'HEAD');
    // --show-prefix is trimmed. A physically local tracked edit can be classified outside.
    assert(!result.changed.includes('tracked'));
    assert(result.outside.includes('../ leading space/tracked'));
    assert.deepEqual(await api.untrackedAmong(directory, []), []);
    assert((await api.untrackedAmong(directory, ['*'])).includes('line\nbreak'));
  }
  let gitCases = 0;
  for (const cwd of [root, directory, spaced]) {
    const probes: ((api: typeof currentGit) => Promise<unknown>)[] = [
      (api) => api.changesSince(cwd, 'HEAD', false),
      (api) => api.changesSince(cwd, 'HEAD', true),
      (api) => api.changesWithStatus(cwd, 'HEAD'),
      (api) => api.untrackedOutsideRoot(cwd),
      (api) => api.untrackedAmong(cwd, []),
      (api) => api.untrackedAmong(cwd, ['new file']),
    ];
    for (const probe of probes) {
      assert.deepEqual(await probe(currentGit), await probe(originalGit), String(probe));
      gitCases++;
    }
  }

  const changeReaders = await Promise.all(sources.map((dir) => import(join(dir, 'changes.ts'))));
  const gitFailure = async (call: () => unknown) => {
    try {
      await call();
      return undefined;
    } catch (error) {
      assert(error instanceof Error);
      return [error.name, 'code' in error ? error.code : undefined, error.message] as const;
    }
  };
  for (const commit of ['missing-comparison', 'HEAD']) {
    const base = { subject: 'chosen base', ref: 'fixture', commit };
    if (commit === 'HEAD') {
      // A valid merge-base followed by an unreadable index is a different failure.
      git('rev-parse', 'HEAD');
      const path = join(root, '.git/index');
      const index = readFileSync(path);
      try {
        writeFileSync(path, 'broken index');
        const first = await gitFailure(() => changeReaders[0].statusChangesFrom(root, base));
        assert(first && !first[2].includes('chosen base'), JSON.stringify(first));
        assert.deepEqual(await gitFailure(() => currentGit.changesWithStatus(root, base)), first);
      } finally {
        writeFileSync(path, index);
      }
    } else {
      for (const [before, after] of [
        [
          () => changeReaders[0].existingChanges(root, base),
          () => currentGit.changesSince(root, base, true),
        ],
        [
          () => changeReaders[0].statusChangesFrom(root, base),
          () => currentGit.changesWithStatus(root, base),
        ],
        [
          () => changeReaders[0].affectedChanges(root, base, 'bun'),
          () => changeReaders[1].affectedChanges(root, base, 'bun'),
        ],
      ] as const) {
        const first = await gitFailure(before);
        assert(first && first[2].includes('chosen baseとHEADの分岐点'), JSON.stringify(first));
        assert.deepEqual(await gitFailure(after), first);
      }
    }
  }
  console.log(
    'All three contextual comparisons retain the merge-base diagnostic; a damaged index retains the original Git diagnostic.',
  );

  const { selectQuality: previousSelection } = await import(
    pathToFileURL(join(temp, 'src/selection.ts')).href
  );

  const quality = ['first', 'second'];
  let selections = 0;
  for (const runner of ['bun', 'vitest'] as const) {
    for (const path of ['first', 'outside', 'nonexistent', 'mutator.accepted.json']) {
      for (let mask = 0; mask < 1024; mask++) {
        const bit = (index: number) => Boolean(mask & (1 << index));
        const config = {
          ...defaults,
          runner,
          ignoredChanges: bit(0) ? [path] : [],
          globalChanges: bit(1) ? [path] : [],
          assurance: [{ path: 'assurance', reason: 'fixture' }],
          dependencies: bit(2) ? [{ inputs: [path], tests: [bit(3) ? 'assurance' : 'first'] }] : [],
        };
        const ctx = {
          root,
          run: unexpectedRun,
          quality,
          config,
          verified: new Set(bit(4) ? [path] : []),
          changes: {
            ...baseChanges,
            changed: [path],
            outside: bit(5) ? ['../x'] : [],
            lockfileChanges: [],
            untracked: bit(6) ? [path] : [],
          },
        };
        async function observeSelection(select: typeof selectQuality) {
          const calls: unknown[] = [];
          const result = await select(ctx, {
            fullRunReason: bit(7) ? 'record unavailable' : undefined,
            async reach(changes, known) {
              calls.push({ changes, known });
              return bit(8)
                ? undefined
                : {
                    always: [],
                    unrecorded: [],
                    reached: new Map([[path, bit(9) ? ['second'] : []]]),
                    reachesAssurance: new Set([path]),
                  };
            },
          });
          return { calls, result };
        }
        assert.deepEqual(
          await observeSelection(selectQuality),
          await observeSelection(previousSelection),
          runner + '/' + path + '/' + mask,
        );
        selections++;
      }
    }
  }
  console.log(gitCases + ' Git observations and ' + selections + ' selections match ' + baseline);
  // Outside and unrecorded tests both run, but only unrecorded tests suppress the
  // untracked-file advice. Compare ordered selections and the actual console output.
  const selectionApis = await Promise.all(
    sources.map((directory) => import(pathToFileURL(join(directory, 'selection.ts')).href)),
  );
  for (const api of selectionApis) {
    const changed = ['first', 'ignored'];
    const ctx = {
      root,
      quality,
      config: {
        ...defaults,
        runner: 'bun',
        dependencies: [],
        globalChanges: [],
        ignoredChanges: ['ignored', 'late'],
      },
      verified: new Set(),
      changes: { changed, outside: [], untracked: [], lockfileChanges: [] },
    };
    const selected = await api.selectQuality(ctx, {
      async reach(requests: Change[]) {
        await Promise.resolve();
        changed.push('late');
        requests[1]!.targets.push('second');
        return { reached: new Map(), unrecorded: [], always: [] };
      },
    });
    assert.deepEqual(selected.files, quality);
    assert.deepEqual(selected.ignoredButUsed, []);
  }
  console.log(
    'Warnings use the requested paths and runner evidence even if the input list or explicit targets change during the query.',
  );
  for (const api of selectionApis) {
    const ctx = {
      root,
      quality,
      config: defaults,
      verified: new Set(),
      changes: { changed: [], outside: [], untracked: [], lockfileChanges: [] },
    };
    const selected = await api.selectQuality(ctx, {
      reach: async () => ({ reached: new Map(), unrecorded: ['first'], always: ['second'] }),
    });
    assert.deepEqual(selected.files, ['second']);
  }
  let evidenceCases = 0;
  for (const queried of [false, true]) {
    for (let mask = 0; mask < 64; mask++) {
      const files = (shift: number) => quality.filter((_, index) => mask & (1 << (index + shift)));
      const [unrecorded, outside, local] = [files(0), files(2), files(4)];
      for (const changed of [[], ['input'], ['input', 'input']]) {
        const ctx = {
          root,
          config: {
            ...defaults,
            runner: 'bun',
            dependencies: [],
            ignoredChanges: [],
            globalChanges: [],
          },
          quality,
          verified: new Set(),
          changes: { changed, outside: [], untracked: ['input'], lockfileChanges: [] },
        };
        const observations = [];
        for (const [index, api] of selectionApis.entries()) {
          const reached = new Map([['input', local]]);
          const evidence: { reached: typeof reached; unrecorded: string[]; always?: string[] } = {
            reached,
            unrecorded,
          };
          if (index === 0 || outside.length) evidence.always = [...unrecorded, ...outside];
          const selected = await api.selectQuality(ctx, {
            reach: async () => (queried ? evidence : undefined),
          });
          const lines: string[] = [];
          const log = console.log;
          try {
            console.log = (line) => lines.push(line);
            if (index === 1) await api.runSelection(selected, async () => {});
            else if (selected.kind === 'all') lines.push(...api.fullRunReport(selected.reasons));
          } finally {
            console.log = log;
          }
          observations.push({ selected, lines });
        }
        assert.deepEqual(observations[1], observations[0]);
        if (queried && changed.length && !local.length) {
          assert.equal(observations[0]!.selected.kind, 'all');
          assert.equal(
            observations[0]!.lines.some((line) => line.startsWith('未追跡のファイルが')),
            !unrecorded.length,
          );
        }
        evidenceCases++;
      }
    }
  }
  console.log(
    evidenceCases +
      ' reach queries match, including skipped queries, selected order and untracked advice.',
  );
  // One recorded edge per test. Count actual lookups independent of machine load.
  const sparsePaths = Array.from({ length: 512 }, (_, i) => 'src/' + i);
  const sparseQuality = sparsePaths.map((_, i) => 'test/' + i);
  class CountedRecords extends Map<string, Set<string>> {
    lookups = 0;
    get(key: string) {
      this.lookups++;
      return super.get(key);
    }
  }
  const sparseRecords = new CountedRecords(
    sparseQuality.map((file, i) => [file, new Set([sparsePaths[i]!])]),
  );
  const sparse = await selectBunQuality(
    {
      root,
      run: unexpectedRun,
      config: {
        ...defaults,
        runner: 'bun',
        dependencies: [],
        globalChanges: [],
        ignoredChanges: [],
      },
      quality: sparseQuality,
      verified: new Set(),
      changes: {
        ...baseChanges,
        changed: sparsePaths,
        outside: [],
        untracked: [],
        lockfileChanges: [],
      },
    },
    sparseRecords,
  );
  assert.equal(sparse.kind, 'some');
  assert.deepEqual(sparse.files, sparseQuality);
  assert.equal(sparseRecords.lookups, sparseQuality.length);
  console.log(
    '512 distinct changes and 512 tests select the same ordered list with 512 dependency-map lookups.',
  );
  // Keep the reach request, diagnostics and their path order visible across changes.
  const mixed = ['nonexistent', 'outside', 'first', 'assurance', 'mutator.accepted.json'];
  let mixedCases = 0;
  for (const runner of ['bun', 'vitest'] as const) {
    const config = {
      ...defaults,
      runner,
      globalChanges: ['outside'],
      ignoredChanges: ['nonexistent'],
      assurance: [{ path: 'assurance', reason: 'fixture' }],
      dependencies: [{ inputs: ['first'], tests: ['assurance'] }],
    };
    for (let mask = 0; mask < 1 << mixed.length; mask++) {
      const chosen = mixed.filter((_, index) => mask & (1 << index));
      for (const changed of [chosen, chosen.toReversed(), chosen.concat(chosen)]) {
        const ctx = {
          root,
          run: unexpectedRun,
          quality,
          config,
          verified: new Set(['assurance']),
          changes: {
            ...baseChanges,
            changed,
            outside: [],
            lockfileChanges: [],
            untracked: ['nonexistent'],
          },
        };
        async function observe(select: typeof selectQuality) {
          const calls: unknown[] = [];
          const result = await select(ctx, {
            async reach(changes, known) {
              calls.push([changes, known]);
              return { reached: new Map(), always: [], unrecorded: [] };
            },
          });
          return { result, calls };
        }
        assert.deepEqual(await observe(selectQuality), await observe(previousSelection));
        mixedCases++;
      }
    }
  }
  console.log(mixedCases + ' mixed selections preserve requests, order and duplicate paths.');
  // Expose the private listing function in the disposable baseline copy without changing its body.
  const { bunTestFiles } = await expose(sources[0], 'mutator.ts', ['bunTestFiles']);
  const { classification: oldClassification } = await import(
    pathToFileURL(join(temp, 'src/classification.ts')).href
  );
  writeFileSync(join(root, 'real.test.ts'), '');
  symlinkSync('real.test.ts', join(root, 'alias.test.ts'));
  const scanConfig = {
    ...defaults,
    collect: undefined,
    testGlobs: ['**/*.test.ts'],
    assurance: [],
    dependencies: [],
  };
  const scanRoot = join(temp, 'walk-errors');
  const blocked = join(scanRoot, 'visible');
  mkdirSync(blocked, { recursive: true });
  chmodSync(blocked, 0);
  try {
    const expectedError = observeCall(() => readdirSync(blocked + '/', { withFileTypes: true }));
    if (expectedError.name) {
      for (const inspect of [oldClassification, classification]) {
        await assert.rejects(inspect(scanRoot, scanConfig), { message: expectedError.message });
      }
      const mutationError = observeCall(() => bunTestFiles(scanRoot));
      assert.equal(mutationError.message, observeCall(() => readdirSync(blocked)).message);
      assert.deepEqual(
        observeCall(() => mutationTestFiles(scanRoot)),
        mutationError,
      );
      console.log(
        'Unreadable nested directory: both classifications report the native path and both mutation walks propagate EACCES.',
      );
    } else {
      console.log('Unreadable directory probe skipped: process can enumerate mode 000.');
    }
  } finally {
    chmodSync(blocked, 0o700);
  }
  const ignored = join(scanRoot, 'node_modules');
  mkdirSync(ignored);
  chmodSync(ignored, 0);
  try {
    for (const list of [bunTestFiles, mutationTestFiles]) assert.deepEqual(list(scanRoot), []);
    for (const classify of [oldClassification, classification]) {
      assert.deepEqual((await classify(scanRoot, scanConfig)).all, []);
    }
    const native = observeCall(() =>
      readdirSync(scanRoot, { recursive: true, withFileTypes: true }),
    );
    if (native.name) {
      assert.match(native.message, /EACCES/);
      console.log(
        'Counterexample: one eager recursive scan fails on a pruned unreadable node_modules; both discovery implementations succeed.',
      );
    }
  } finally {
    chmodSync(ignored, 0o700);
  }
  const classes = await classification(root, scanConfig, unexpectedRun);
  assert.deepEqual(classes, await oldClassification(root, scanConfig));
  assert.deepEqual(classes.quality, ['real.test.ts']);
  assert.deepEqual(mutationTestFiles(root), bunTestFiles(root).sort());
  assert.deepEqual(mutationTestFiles(root), ['alias.test.ts', 'real.test.ts']);
  console.log(
    'Test-named symlink: both versions omit it from classification and include it in mutation discovery.',
  );

  for (const stdout of [
    '',
    'not JSON',
    'null',
    '{}',
    '[""]',
    '["../x"]',
    '["missing.test.ts"]',
    '["real.test.ts","real.test.ts"]',
    '["real.test.ts"]',
    'bad\n' + 'x'.repeat(220),
  ]) {
    async function collectWith(classify: typeof classification) {
      const calls: unknown[] = [];
      try {
        const result = await classify(
          root,
          { ...scanConfig, collect: ['probe'] },
          async (...args) => {
            calls.push(args);
            return { stdout, stderr: '', code: 0, signal: null };
          },
        );
        return { calls, result };
      } catch (error) {
        assert(error instanceof Error);
        return { calls, error: [error.name, error.message] };
      }
    }
    const before = await collectWith(oldClassification);
    assert.equal(before.calls.length, 1);
    assert.equal(Boolean(before.result), stdout === '["real.test.ts"]');
    assert.deepEqual(await collectWith(classification), before);
  }
  const mutations = await Promise.all(
    sources.map((directory) => import(pathToFileURL(join(directory, 'mutation.ts')).href)),
  );
  const observedChanges = await Promise.all(
    mutations.map((api) => api.changesOutsideImprovement(root, { ...scanConfig, base: 'HEAD' })),
  );
  assert(observedChanges[0].some((reason: string) => reason.includes('削除')));
  assert.deepEqual(observedChanges[1], observedChanges[0]);
  console.log('10 collector outputs and 1 mutation change list match ' + baseline);

  const vitestAdapters = await Promise.all(
    sources.map((directory) => expose(directory, 'vitest.ts', ['reachByVitest'])),
  );
  const [oldVitest, newVitest] = vitestAdapters;
  assert(oldVitest && newVitest);
  let reachCases = 0;
  for (const records of [false, true]) {
    for (const graph of [[], ['q'], ['a'], ['a', 'a'], ['q', 'a'], ['unknown']]) {
      for (const saved of [[], ['q'], ['a'], ['q', 'a']]) {
        for (const sentinel of [[], ['q'], ['a'], ['a', 'q']]) {
          async function reach(api: HistoricalModule<'reachByVitest'>) {
            const calls: unknown[] = [];
            const config: { experimental: { recordDependencies: boolean }; related?: string[] } = {
              experimental: { recordDependencies: records },
            };
            const context = {
              config,
              async getRelevantTestSpecifications() {
                const record = config.experimental.recordDependencies;
                const paths = config.related!;
                calls.push([record, paths]);
                const files = paths[0]!.endsWith('/runtime.mjs')
                  ? sentinel
                  : record
                    ? saved
                    : graph;
                return files.map((moduleId) => ({ moduleId }));
              },
            };
            try {
              const result = await api.reachByVitest(
                context,
                {
                  root,
                  config: { assurance: [{ path: 'a' }] },
                  quality: ['q'],
                  changes: { outside: ['../x'] },
                },
                ['input', 'a'],
              );
              return { calls, result };
            } catch (error) {
              assert(error instanceof Error);
              return { calls, error: [error.name, error.message] };
            }
          }
          const original = await reach(oldVitest);
          assert(original.calls.length > 0);
          assert.equal(Boolean(original.error), graph.includes('unknown'));
          assert.deepEqual(await reach(newVitest), original);
          reachCases++;
        }
      }
    }
  }
  console.log(reachCases + ' Vitest graph and record query traces match ' + baseline);

  // Exercise mutation's normal entry point with a deterministic external tool report.
  // The trace includes collection, preparation, and whether the tool actually ran.
  const newMutator = await import(pathToFileURL(join(currentSnapshot, 'mutator.ts')).href);
  const oldMutator = await import(pathToFileURL(join(sources[0], 'mutator.ts')).href);
  const pkgDir = join(root, 'node_modules/@mizchi/mutator');
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), '{}');
  const lang = 'real.test.ts';
  const mutationConfig = {
    ...scanConfig,
    runner: 'vitest',
    collect: ['collect'],
    prepare: ['prepare'],
  };
  const accepted = join(root, 'mutator.accepted.json');
  async function simulateMutation(
    api: HistoricalModule<'mutationByKey' | 'mutation'>,
    statuses: string[],
    key?: string,
    config: typeof mutationConfig = mutationConfig,
    overrides: Record<string, unknown>[] = [],
  ) {
    const calls: unknown[] = [];
    async function run(
      argv: string[],
      options: { cwd?: string; stdout?: string; allowFailure?: boolean },
    ) {
      // argv and output policy are part of the observable contract.
      calls.push([argv, options.cwd, options.stdout, options.allowFailure]);
      if (argv[0] === 'collect') return { stdout: JSON.stringify([lang]) };
      if (argv[0] === 'prepare') return {};
      const dir = argv[argv.indexOf('--report-dir') + 1];
      assert(dir);
      mkdirSync(dir, { recursive: true });
      const spot = { line: 1, column: 1 };
      const mutant = {
        id: 'k',
        replacement: '2',
        mutatorName: 'probe',
        location: { start: spot, end: { ...spot, column: 2 } },
      };
      writeFileSync(
        join(dir, 'mutation.json'),
        JSON.stringify({
          files: {
            [lang]: {
              source: '1',
              mutants: statuses.map((status, i) => ({
                ...mutant,
                status,
                replacement: String(i + 2),
                ...overrides[i],
              })),
            },
          },
        }),
      );
      return {};
    }
    const execute = api === oldMutator && key !== undefined ? api.mutationByKey : api.mutation;
    try {
      return {
        calls,
        result: await execute(root, config, run, {
          module: lang,
          key,
          withAssurance: false,
        }),
      };
    } catch (error) {
      assert(error instanceof Error);
      return { calls, error: [error.name, error.message] };
    }
  }
  let mutationCases = 0;
  for (const stored of [
    undefined,
    '{',
    '{"k":{"reason":""}}',
    '{"k":{"reason":"ok"},"later":false}',
  ]) {
    if (stored === undefined) rmSync(accepted, { force: true });
    else writeFileSync(accepted, stored);
    for (const status of [
      'Killed',
      'Survived',
      'NoCoverage',
      'Timeout',
      'Ignored',
      'CompileError',
      'RuntimeError',
      '__proto__',
    ]) {
      for (const key of [undefined, 'k', 'absent']) {
        const before = await simulateMutation(oldMutator, [status], key);
        const savedReason = () =>
          existsSync(accepted) ? readFileSync(accepted, 'utf8') : undefined;
        assert.equal(savedReason(), stored);
        if (stored === undefined && key === 'k' && status === 'Killed') {
          assert.equal(before.result.verdict, 'killed');
          assert.equal(before.calls.length, 3);
        }
        assert.deepEqual(await simulateMutation(newMutator, [status], key), before);
        assert.equal(savedReason(), stored);
        mutationCases++;
      }
    }
  }
  console.log(mutationCases + ' mutation outcomes and invocation traces match ' + baseline);
  // A runner report can reuse the same key for multiple rows. Observe both report modes,
  // the checker inputs in order, and which rows are suppressed by a type error on that key.
  const checker = join(root, 'node_modules/@mizchi/mutator-typecheck');
  mkdirSync(checker, { recursive: true });
  writeFileSync(
    join(checker, 'package.json'),
    JSON.stringify({ main: './bun.js', type: 'module' }),
  );
  writeFileSync(
    join(checker, 'bun.js'),
    `
    import { appendFileSync } from 'node:fs';
    import { join } from 'node:path';
    export function createBunChecker({ root }) {
      const log = entry => appendFileSync(join(root, 'checker.log'), JSON.stringify(entry) + '\\n');
      return {
        check(changes) {
          log(changes.map(c => c.replacement));
          return new Map([['k', '']]);
        },
        close() { log('close'); }
      };
    }`,
  );
  rmSync(accepted, { force: true });
  writeFileSync(join(root, 'tsconfig.json'), '{}');
  mkdirSync(join(root, 'scripts/feedback-loop'), { recursive: true });
  writeFileSync(join(root, 'scripts/feedback-loop/mutation-preload.ts'), '');
  const bunConfig = { ...mutationConfig, runner: 'bun', bunArgs: [], bunWorkers: 1, testArgs: [] };
  async function duplicate(
    api: HistoricalModule<'mutationByKey' | 'mutation'>,
    statuses: string[],
    key?: string,
  ) {
    const file = join(root, 'checker.log');
    writeFileSync(file, '');
    const response = await simulateMutation(api, statuses, key, bunConfig);
    assert(!response.error, JSON.stringify(response.error));
    return {
      ...response,
      checked: readFileSync(file, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((x) => JSON.parse(x)),
    };
  }
  for (const statuses of [
    ['Killed', 'Survived', 'Timeout'],
    ['Survived', 'Killed', 'Timeout'],
    ['NoCoverage', 'Survived'],
  ]) {
    for (const key of [undefined, 'k']) {
      const before = await duplicate(oldMutator, statuses, key);
      assert.deepEqual(await duplicate(newMutator, statuses, key), before);
      if (key === undefined) {
        assert.deepEqual(before.result, { survived: [], uncovered: [], timedOut: [], errors: [] });
        assert.deepEqual(before.checked, [
          statuses.flatMap((s, i) =>
            ['Survived', 'NoCoverage'].includes(s) ? [String(i + 2)] : [],
          ),
          'close',
        ]);
      } else if (statuses[0] === 'Killed') {
        assert.deepEqual(before.checked, []);
        assert.equal(before.result.verdict, 'killed');
      } else {
        assert.deepEqual(before.checked, [['2'], 'close']);
        assert.equal(before.result.verdict, 'error');
        assert.equal(before.result.reason, '');
      }
    }
  }
  console.log(
    'Duplicate mutation keys: both versions query only the first keyed row; a list-mode type error suppresses every row sharing its key, even a timeout.',
  );
  // Selecting by key early would mask an invalid location in an unrelated later row.
  for (const api of [oldMutator, newMutator]) {
    const result = await simulateMutation(api, ['Killed', 'Timeout'], 'k', mutationConfig, [
      {},
      { id: 'other', location: { start: { line: 8, column: 1 }, end: { line: 8, column: 2 } } },
    ]);
    assert.equal(result.error?.[1], 'mutatorの報告の行がソースにありません: 8');
  }
  console.log(
    'A keyed mutation request rejects an unrelated later row with an out-of-source position in both versions.',
  );
  const reports = await Promise.all(
    sources.map((dir) => expose(dir, 'mutator.ts', ['readJudged'])),
  );
  // The public run API carries the instrumentation-time original, while its MTE
  // reporter reads source from disk. Both readers intentionally use that report.
  const mutatorRequire = createRequire(import.meta.resolve('@mizchi/mutator'));
  const { instrument } = await import(mutatorRequire.resolve('@mizchi/mutator-core'));
  const sourceName = 'instrumented.ts';
  const sourceFile = join(temp, sourceName);
  const source = 'export const value = (n: number) => n + 1;';
  writeFileSync(sourceFile, source);
  const mutant = instrument(sourceFile, source, { arid: false }).mutants.find(
    (m: { replacement: string }) => m.replacement === 'n - 1',
  );
  assert.equal(mutant.original, 'n + 1');
  for (const operator of ['+', '-']) {
    writeFileSync(sourceFile, source.replace('+', operator));
    const report = formatMutationTestingJson(
      {
        scope: 'all',
        executed: 1,
        dryRunFiles: [],
        score: 0,
        durationMs: 0,
        notRun: { sampled: 0, budget: 0 },
        entries: [{ source: 'run', mutant, status: 'Survived', killedBy: [], coveredBy: [] }],
      },
      temp,
    );
    writeFileSync(join(temp, 'mutation.json'), JSON.stringify(report));
    for (const [i, api] of reports.entries()) {
      const [row] =
        i === 0
          ? api.readJudged({ report: temp, path: sourceName })
          : api.readJudged(temp, sourceName);
      assert.equal(row.item.original, 'n ' + operator + ' 1');
      assert.equal(row.item.key, mutant.key);
    }
  }
  console.log(
    'Real mutator 0.5.5 instrumented n + 1; after editing the source, its JSON and both readers report n - 1 for the same key.',
  );
  const spot = { line: 2, column: 1 };
  const beyondSource = {
    id: 'k',
    mutatorName: 'probe',
    replacement: '',
    status: 'Killed',
    location: { start: spot, end: spot },
  };
  for (const [index, api] of reports.entries()) {
    function inspectMutants(mutants: unknown[]) {
      writeFileSync(
        join(temp, 'mutation.json'),
        JSON.stringify({
          files: { [lang]: { source: '1', mutants } },
        }),
      );
      return index === 0
        ? api.readJudged({ report: temp, path: lang })
        : api.readJudged(temp, lang);
    }
    // Processing the first item individually would lose the later shape error.
    assert.throws(() => inspectMutants([beyondSource, {}]), /壊し方の形が想定と違います/);
    assert.throws(() => inspectMutants([beyondSource]), /報告の行がソースにありません/);
  }
  console.log('Both mutation readers validate every shape before looking up source positions.');

  const { readConfig: originalConfig } = await import(
    pathToFileURL(join(temp, 'src/config.ts')).href
  );
  function configurationResult(read: typeof readConfig) {
    try {
      const value = read(root);
      return { value, keys: Object.keys(value), json: JSON.stringify(value) };
    } catch (error) {
      assert(error instanceof Error);
      return {
        name: error.name,
        message: error.message,
        actual: 'actual' in error ? error.actual : undefined,
        expected: 'expected' in error ? error.expected : undefined,
        operator: 'operator' in error ? error.operator : undefined,
      };
    }
  }
  let configurations = 0;
  const configValues = [
    null,
    false,
    true,
    0,
    2,
    '',
    'bun',
    'vitest',
    [],
    ['x'],
    ['--parallel'],
    {},
    [{ path: 'x', reason: 'r' }],
    [{ inputs: ['x'], tests: ['t'] }],
  ];
  for (const runner of ['bun', 'vitest'] as const) {
    for (const key of [...Object.keys(defaults), 'extra']) {
      for (const value of configValues) {
        const config = {
          runner,
          testGlobs: ['tests/*'],
          ...(runner === 'vitest' ? { collect: ['list'] } : {}),
          [key]: value,
        };
        writeFileSync(join(root, '.feedback-loop.json'), JSON.stringify(config));
        assert.deepEqual(
          configurationResult(readConfig),
          configurationResult(originalConfig),
          JSON.stringify(config),
        );
        configurations++;
      }
    }
  }
  // One bad field at a time cannot detect a change in diagnostic precedence.
  const faults: Record<string, unknown>[] = [
    { unknown: 1 },
    { runner: false },
    { base: '' },
    { collect: [] },
    { testGlobs: [] },
    { prepare: 0 },
    { testArgs: 0 },
    { globalChanges: 0 },
    { ignoredChanges: 0 },
    { allowSkipped: 0 },
    { mutation: 0 },
    { commitHook: 0 },
    { bunArgs: ['--parallel'] },
    { bunWorkers: 0 },
    { assurance: [null] },
    { assurance: [{ path: '../a', reason: 'x' }] },
    { dependencies: [null] },
    { dependencies: [{ inputs: ['../a'], tests: [] }] },
    { globalChanges: ['../x'] },
  ];
  for (const first of faults) {
    for (const second of faults) {
      const config = { runner: 'bun', testGlobs: ['*.ts'], ...first, ...second };
      writeFileSync(join(root, '.feedback-loop.json'), JSON.stringify(config));
      const original = configurationResult(originalConfig);
      assert('message' in original);
      assert.deepEqual(configurationResult(readConfig), original, JSON.stringify(config));
      configurations++;
    }
  }
  console.log(configurations + ' configuration values and diagnostics match ' + baseline);

  let count = 0;
  for (const [name, fixture] of Object.entries(fixtures)) {
    for (const event of [
      'unchanged',
      'edited',
      'removed',
      'enters-diff',
      'leaves-diff',
      'unknown',
    ]) {
      assert.deepEqual(
        observe(current, fixture, event),
        observe(original, fixture, event),
        name + '/' + event,
      );
      count++;
    }
  }
  for (const api of [original, current]) {
    const restored = observe(api, fixtures.current, 'restored');
    assert.deepEqual(restored, observe(api, fixtures.current, 'unchanged'));
    assert(typeof restored.saved === 'string');
    assert(Object.hasOwn(JSON.parse(restored.saved).tests, 'first'));
  }
  console.log(
    'Counterexample: read changed bytes, restore original bytes before saving; both versions retain the record.',
  );
  console.log(count + ' record transitions match ' + baseline);

  for (const api of [original, current]) {
    const changes = { changed: [], outside: [], ancestorLockfiles: [] };
    seedRecord('current', api.treeState(root, [], []).basis);
    const session = api.openRecords(root, changes, tests);
    const saveOne = (name: string, inputs: string[] = [], writer = session) => {
      const ran = new Map([[name, new Set(inputs)]]);
      if (api === original) writer.save({ ran, failed: [], changedAfterRun: [] });
      else writer.save(ran, [], true);
    };
    const disk = () => JSON.parse(readFileSync(record, 'utf8')).tests;
    const initial = readFileSync(record, 'utf8');
    const temporary = record + '.' + process.pid + '.tmp';
    mkdirSync(temporary); // Interrupt the temporary write without changing the destination.
    try {
      assert.throws(() => saveOne('extra'));
      assert.equal(readFileSync(record, 'utf8'), initial);
    } finally {
      rmSync(temporary, { recursive: true });
    }
    saveOne('extra');
    const retried = readFileSync(record, 'utf8');
    assert(Object.hasOwn(disk(), 'extra'));
    saveOne('extra');
    assert.equal(readFileSync(record, 'utf8'), retried);
    saveOne('other');
    assert(Object.hasOwn(disk(), 'other'));
    assert(!Object.hasOwn(disk(), 'extra'));
    // Both sessions have observed 'other'. The second writer has never seen 'left'.
    const left = api.openRecords(root, changes, tests);
    const right = api.openRecords(root, changes, tests);
    saveOne('left', [], left);
    assert(Object.hasOwn(disk(), 'left'));
    saveOne('right', [], right);
    const keys = Object.keys(disk());
    assert(keys.includes('other') && keys.includes('right') && !keys.includes('left'));
    saveOne('left', [], left);
    assert(Object.hasOwn(disk(), 'left') && !Object.hasOwn(disk(), 'right'));
    const path = join(root, 'retry-input');
    symlinkSync('retry-input', path);
    try {
      saveOne('reader', ['retry-input']);
      assert(!Object.hasOwn(disk(), 'reader'));
      rmSync(path);
      writeFileSync(path, 'readable');
      saveOne('reader', ['retry-input']);
      assert.equal(typeof disk().reader.inputs['retry-input'], 'string');
    } finally {
      rmSync(path, { force: true });
    }
  }
  console.log(
    'Both writers preserve prior bytes on a temporary-write failure. Retrying the same update reproduces its bytes; disjoint saves do not accumulate on one session or across overlapping sessions.',
  );

  // The relay counts bytes drained after exit. It cannot infer when those bytes
  // were written. End the writer before draining, with the entire input queued.
  for (const src of sources) {
    await expose(src, 'command.ts', ['drainRelay']);
    const probe = join(src, 'queued-output.ts');
    writeFileSync(
      probe,
      `import { PassThrough } from 'node:stream';
import { once } from 'node:events';
import { drainRelay } from './probe-drainRelay-command.ts';
const stream = new PassThrough();
stream.end(Buffer.alloc(Number(process.argv[2])));
if (!stream.writableEnded || stream.readableLength !== Number(process.argv[2])) throw Error('fixture not buffered');
const closed = once(stream, 'close');
drainRelay(stream);
await closed;
`,
    );
    for (const bytes of [1048576, 1048577]) {
      const outcome = spawnSync(process.execPath, [probe, String(bytes)], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 2 * 1024 * 1024,
        timeout: 10000,
      });
      assert.equal(outcome.status, 0, String(outcome.error ?? outcome.stderr));
      assert.equal(outcome.stderr.includes('出力のpipe'), bytes > 1048576);
      assert.equal(outcome.stdout.length, bytes > 1048576 ? 0 : bytes);
    }
  }
  console.log(
    'Counterexample: both relays report a continuing writer on 1 MiB + 1 byte of already buffered output, even after the writer ended.',
  );

  // A read can succeed on retry after the recorder failed to append its first observation.
  const recorderFixture = join(temp, 'recorder-retry');
  mkdirSync(recorderFixture);
  const file = join(recorderFixture, 'retry.test.ts');
  const target = join(recorderFixture, 'observed.txt');
  writeFileSync(target, 'ok');
  writeFileSync(
    file,
    `import { test, expect } from 'bun:test';
import { mkdirSync, readFileSync, renameSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
test('retry after failed log append', () => {
  const log = join(process.env.FEEDBACK_LOOP_RECORD_DIR, process.pid + '.jsonl');
  const target = join(import.meta.dir, 'observed.txt');
  renameSync(log, log + '.saved');
  mkdirSync(log);
  try {
    expect(() => readFileSync(target, 'utf8')).toThrow(/EISDIR|is a directory/i);
  } finally {
    rmdirSync(log);
    renameSync(log + '.saved', log);
  }
  expect(readFileSync(target, 'utf8')).toBe('ok');
});
`,
  );
  for (const [i, src] of sources.entries()) {
    const dir = join(temp, 'record-output-' + i);
    const result = execFileSync(
      process.execPath,
      ['run', 'test:file', '--preload', join(src, 'record-modules.ts'), file],
      {
        cwd: resolve(import.meta.dir, '..'),
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8',
        env: {
          ...process.env,
          BUN_OPTIONS: '',
          FEEDBACK_LOOP_RECORD_DIR: dir,
          FEEDBACK_LOOP_RECORD_TOP: recorderFixture,
          FEEDBACK_LOOP_RECORD_TEST: 'probe',
        },
      },
    );
    const entries = readdirSync(dir).flatMap((name) =>
      readFileSync(join(dir, name), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    );
    assert(
      entries.some(
        ([owner, path, kind]) => owner === 'probe' && path === file && kind === 'module',
      ),
      result,
    );
    assert(!entries.some(([, path]) => path === target));
  }
  console.log(
    'Counterexample: after a failed log append, retrying the same file read succeeds without recording that input in either version.',
  );
} finally {
  rmSync(temp, { recursive: true, force: true });
}
