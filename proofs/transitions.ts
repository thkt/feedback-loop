import type { FileUpdate } from '../src/records.ts';
import type { ProofContext, HistoricalModule, OldState } from './types.ts';
import { compareBoundaries } from './observations.ts';
// Additional observations on both sides of the production entry points.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

function commitFixture(root: string) {
  execFileSync('git', ['add', '.'], { cwd: root });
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
      'commit',
      '-qm',
      'fixture',
    ],
    { cwd: root },
  );
}

export async function observation<T>(run: () => T) {
  try {
    return { value: await run() };
  } catch (error) {
    assert(error instanceof Error);
    return { error: error.name, message: error.message };
  }
}

function reportFor(cases: (string | undefined)[][]) {
  const count = (rows: (string | undefined)[]) =>
    'tests="' +
    rows.length +
    '" skipped="' +
    rows.filter((item) => item === 'skipped').length +
    '" failures="' +
    rows.filter((item) => item === 'failure').length +
    '"';
  const suites = cases.map(
    ([file, outcome]) =>
      '<testsuite file="' +
      file +
      '" ' +
      count([outcome]) +
      '><testcase file="' +
      file +
      '">' +
      (outcome === 'passed' ? '' : '<' + outcome + '/>') +
      '</testcase></testsuite>',
  );
  return (
    '<testsuites ' +
    count(cases.map(([, outcome]) => outcome)) +
    '>' +
    suites.join('') +
    '</testsuites>'
  );
}

function oldFileUpdate(state: OldState): FileUpdate {
  if (state.status === 'excluded') return 'keep';
  return state.modules ?? 'drop';
}

export function projectOldMap(states: Map<string, OldState>): Map<string, FileUpdate>;
export function projectOldMap(
  states: Map<string, OldState> | undefined,
): Map<string, FileUpdate> | undefined;
export function projectOldMap(states: Map<string, OldState> | undefined) {
  return states && new Map([...states].map(([file, state]) => [file, oldFileUpdate(state)]));
}

export function combinations<T extends unknown[]>(
  ...axes: { [K in keyof T]: readonly T[K][] }
): T[] {
  return axes.reduce<unknown[][]>(
    (rows, axis) => rows.flatMap((row) => axis.map((value) => [...row, value])),
    [[]] as unknown[][],
  ) as T[];
}

async function compareBatches({ temp, sources, expose, baseline }: ProofContext) {
  const [old, now] = await Promise.all([
    expose(sources[0], 'bun.ts', ['statesAfterSuccess', 'statesAfterFailure']),
    expose(sources[1], 'bun.ts', ['batchRecorder']),
  ]);
  async function updates(
    batch: {
      root: string;
      path: string;
      candidates: Set<string>;
      partial: boolean;
      allowSkipped: boolean;
      recorded: Map<string, Set<string>>;
    },
    previous: Map<string, Set<string>>,
    outcome: { code: number; stderr: string },
  ) {
    const { root, allowSkipped, path, candidates, partial, recorded } = batch;
    const { states, apply } = now.batchRecorder({ root, config: { allowSkipped } }, previous);
    const valid = await apply(path, [...candidates], partial, recorded, outcome);
    if (!valid) assert.equal(states.size, 0);
    return valid ? states : undefined;
  }
  const root = join(temp, 'batch');
  mkdirSync(root);
  const path = join(root, 'report.xml');
  const candidates = new Set(['a', 'b']);
  const previous = new Map([['a', new Set(['prior'])]]);
  const stderr = '--changed: 1 changed file, but no test files are affected';
  let batches = 0;
  const reports = [undefined, '<broken>', reportFor([['unknown', 'passed']])];
  const outcomes = [undefined, 'passed', 'skipped', 'failure'];
  for (const [a, b] of combinations(outcomes, outcomes)) {
    reports.push(
      reportFor(
        [
          ['a', a],
          ['b', b],
        ].filter(([, value]) => value !== undefined),
      ),
    );
  }
  for (const text of reports) {
    if (text === undefined) rmSync(path, { force: true });
    else writeFileSync(path, text);
    for (let mask = 0; mask < 8; mask++) {
      const recorded = new Map(
        ['a', 'b', 'unknown'].flatMap((file, i) =>
          mask & (1 << i) ? [[file, new Set(['read-' + file])]] : [],
        ),
      );
      for (const [partial, allowSkipped] of combinations([false, true], [false, true])) {
        for (const code of [0, 1]) {
          const batch = { root, path, candidates, partial, allowSkipped, recorded };
          const before = await observation(async () =>
            projectOldMap(
              await (code === 0
                ? old.statesAfterSuccess(batch, stderr)
                : old.statesAfterFailure(batch, previous)),
            ),
          );
          const after = await observation(() => updates(batch, previous, { code, stderr }));
          assert.deepEqual(
            after,
            before,
            JSON.stringify([text, mask, partial, allowSkipped, code]),
          );
          batches++;
        }
      }
    }
  }
  // Failed partial batches may have more recorder keys than report keys.
  // Keep the matching success case as a control for the stricter equality check.
  const extraRecord = new Map([
    ['a', new Set(['read-a'])],
    ['unknown', new Set(['read-extra'])],
  ]);
  const batch = {
    root,
    path,
    candidates,
    partial: true,
    allowSkipped: true,
    recorded: extraRecord,
  };
  writeFileSync(path, reportFor([['a', 'failure']]));
  const failed = await updates(batch, previous, { code: 1, stderr });
  assert.deepEqual(
    failed,
    new Map<string, Set<string> | string>([
      ['a', new Set(['prior', 'read-a'])],
      ['b', 'keep'],
    ]),
  );
  writeFileSync(path, reportFor([['a', 'passed']]));
  await assert.rejects(
    updates(batch, previous, { code: 0, stderr }),
    /読み込んだテストとJUnitのファイル集合が一致しません/,
  );
  console.log(batches + ' Bun batch results, states and errors match ' + baseline);
}

async function compareHooks({ sources, expose }: ProofContext) {
  const hooks = await Promise.all(
    sources.map((directory) =>
      expose(directory, 'commit-hook.ts', ['invokesGitCommit'], '\nmain();'),
    ),
  );
  const lines = [
    '',
    'true',
    'git commit',
    'X=1 Y=2 git commit -m test',
    'git status && git commit',
    "cat <<A <<-'B'",
    'cat <<"A"',
    'A',
    '\tB',
    'printf ok | cat',
    'git\tcommit',
    'printf "%s" ";git commit example"',
  ];
  let commands = 0;
  for (const first of lines)
    for (const second of lines)
      for (const third of lines) {
        const command = [first, second, third].join('\n');
        assert.equal(
          hooks[0]!.invokesGitCommit(command),
          hooks[1]!.invokesGitCommit(command),
          command,
        );
        commands++;
      }
  for (const hook of hooks) {
    assert.equal(hook.invokesGitCommit('cat <<A <<B\nA\nB\ngit commit'), true);
    assert.equal(hook.invokesGitCommit('cat <<A <<C\nA\nB\ngit commit'), false);
    assert.equal(hook.invokesGitCommit('printf "%s" ";git commit example"'), true);
  }
  console.log(
    commands + ' commit-hook commands match, including a quoted literal that triggers the hook',
  );
}

function compareSetupOutput(
  entries: string[],
  root: string,
  args: string[],
  afterRun?: () => void,
) {
  const results = entries.map((entry) => {
    const result = spawnSync(process.execPath, [entry, ...args], {
      cwd: root,
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.ifError(result.error);
    afterRun?.();
    return {
      code: result.status,
      signal: result.signal,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  });
  assert.deepEqual(results[1]!, results[0]!, JSON.stringify(args));
  return results[0]!;
}

function compareProjectTraversal(entries: string[], root: string, bin: string) {
  const tsc = join(bin, 'tsc');
  const trace = join(root, 'commands.log');
  const args = [
    'test-targets',
    '--repo',
    root,
    '--tsconfig',
    'a',
    '--tsconfig',
    'b',
    '--tsconfig',
    'a',
  ];
  for (const failure of [false, true]) {
    writeFileSync(
      tsc,
      `#!/bin/sh
name=$(basename "$3")
echo "$1 $name" >> commands.log
if [ "$1" = --showConfig ]; then
  case "$name" in
    a) echo '{"references":[{"path":"c"},{"path":"b"},{}]}' ;;
    b) echo '{"references":[{"path":"c"},{"path":"d"}]}' ;;
    c) echo '{"references":[{"path":"a"}]}' ;;
    d) echo '${failure ? 'broken' : '{}'}' ;;
  esac
else
  ${failure ? 'exit 2' : 'echo "$PWD/first.test.ts"'}
fi
`,
      { mode: 0o755 },
    );
    const expected = ['a', 'b', 'c', 'd'].map((name) => '--showConfig ' + name);
    if (!failure) expected.push(...['a', 'b', 'c', 'd'].map((name) => '--listFilesOnly ' + name));
    writeFileSync(trace, '');
    const result = compareSetupOutput(entries, root, args, () => {
      assert.deepEqual(readFileSync(trace, 'utf8').trimEnd().split('\n'), expected);
      writeFileSync(trace, '');
    });
    assert.equal(result.code, failure ? 1 : 0, result.stderr);
    if (failure) assert.match(result.stderr, /showConfig.*JSON/);
    else assert.deepEqual(JSON.parse(result.stdout).typecheck.tsconfigs, ['a', 'b', 'c', 'd']);
  }
  // The queue appends each reference list as call arguments. A streaming Set
  // walk has the same graph traversal but misses Bun's argument limit.
  writeFileSync(
    tsc,
    `#!/bin/sh
if [ "$1" = --showConfig ] && [ "$(basename "$3")" = a ]; then cat refs.json; else echo '{}'; fi
`,
    { mode: 0o755 },
  );
  const file = join(root, 'refs.json');
  for (const count of [638514, 638515, 650000]) {
    writeFileSync(file, JSON.stringify({ references: Array(count).fill({ path: 'b' }) }));
    const wide = compareSetupOutput(entries, root, [
      'test-targets',
      '--repo',
      root,
      '--tsconfig',
      'a',
    ]);
    // The cutoff depends on the Bun build and stack budget. Compare both
    // sides at the observed boundary without imposing that number on every host.
    if (wide.code !== 0) assert.match(wide.stderr, /Maximum call stack size exceeded/);
  }
  rmSync(file);
}

function compareListingTime(entries: string[], root: string, tsc: string) {
  writeFileSync(
    tsc,
    `#!/bin/sh
if [ "$1" = --showConfig ]; then echo '{}'
elif [ "$(basename "$3")" = one ]; then
  ln -sf first.test.ts chosen
  echo "$PWD/chosen"
else
  ln -sf other.test.ts chosen
fi
`,
    { mode: 0o755 },
  );
  const observed = compareSetupOutput(entries, root, [
    'test-targets',
    '--repo',
    root,
    '--tsconfig',
    'one',
    '--tsconfig',
    'two',
  ]);
  assert.equal(observed.code, 0, observed.stderr);
  assert.deepEqual(JSON.parse(observed.stdout).typecheck.outside, ['other.test.ts']);
  // Resolving the first project's output only after both commands instead would
  // count other.test.ts as covered and report first.test.ts as outside.
  assert.equal(realpathSync(join(root, 'chosen')), realpathSync(join(root, 'other.test.ts')));
  rmSync(join(root, 'chosen'));
  console.log('Both CLIs resolve a listed symlink before the next project changes its target.');
}

function compareTargetReports(entries: string[], root: string) {
  for (const file of ['first.test.ts', 'other.test.ts']) writeFileSync(join(root, file), '');
  const bin = join(root, 'node_modules/.bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, 'tsc'),
    '#!/bin/sh\nif [ "$1" = --showConfig ]; then echo "{}"; else echo "$PWD/first.test.ts"; fi\n',
    { mode: 0o755 },
  );
  writeFileSync(
    join(bin, 'eslint'),
    `#!/bin/sh\nif [ "$1" = --print-config ]; then echo '{"rules":{"x":"error"}}'; fi\n`,
    { mode: 0o755 },
  );
  const typeArgs = ['--tsconfig', 'a.json', '--tsconfig', 'b.json'];
  const lintArgs = ['--linter', 'eslint', '--lint-path', 'first.test.ts', '--lint-path', 'missing'];
  const run = (args: string[]) =>
    compareSetupOutput(entries, root, ['test-targets', '--repo', root, ...args]);
  const result = run([...typeArgs, ...lintArgs]);
  assert.equal(result.code, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.typecheck, {
    checker: 'tsc',
    tsconfigs: ['a.json', 'b.json'],
    outside: ['other.test.ts'],
  });
  assert.deepEqual(report.lint, { linter: 'eslint', outside: ['other.test.ts'] });
  for (const args of [
    ['--lint-path', '.'],
    ['--linter', 'eslint'],
    ['--tsconfig', root],
    [...lintArgs, '--linter', 'biome'],
  ]) {
    assert.equal(run(args).code, 1);
  }
  compareProjectTraversal(entries, root, bin);
  compareListingTime(entries, root, join(bin, 'tsc'));
  const oxlint = join(bin, 'oxlint');
  for (const marker of [true, false]) {
    writeFileSync(
      oxlint,
      '#!/bin/sh\n' + (marker ? 'echo "No files found to lint"\n' : '') + 'exit 2\n',
      { mode: 0o755 },
    );
    const result = run(['--linter', 'oxlint', '--lint-path', '.']);
    assert.equal(result.code, marker ? 0 : 1, result.stderr);
    if (marker)
      assert.deepEqual(JSON.parse(result.stdout).lint.outside, ['first.test.ts', 'other.test.ts']);
    else assert.match(result.stderr, /終了2/);
  }
  // Both checkers can list the same canonical file in several projects.
  // The output follows discovery order and only omits files covered at least once.
  rmSync(join(bin, 'tsc'));
  for (const project of ['one.json', 'two.json']) {
    writeFileSync(join(root, project), JSON.stringify({ files: ['first.test.ts'] }));
  }
  const fallback = run([
    '--tsconfig',
    'two.json',
    '--tsconfig',
    'one.json',
    '--tsconfig',
    'two.json',
  ]);
  assert.equal(fallback.code, 0, fallback.stderr);
  assert.deepEqual(JSON.parse(fallback.stdout).typecheck, {
    checker: 'bun check',
    tsconfigs: ['two.json', 'one.json'],
    outside: ['other.test.ts'],
  });
}

function compareSetup({ temp }: ProofContext) {
  // Use the distributed executable without importing or substituting its option parser.
  const repo = resolve(import.meta.dir, '..');
  const installed = 'plugins/setup-feedback-loop/skills/setup-feedback-loop/scripts/setup.mjs';
  // Help, error diagnostics and the new test-targets operation belong to this main revision.
  const setupBaseline = 'ea284c72403a217f3fa63b3f115211603b76b184';
  const before = join(temp, 'main-setup', 'setup.mjs');
  mkdirSync(join(temp, 'main-setup'));
  for (const file of ['setup.mjs', 'runtime.mjs']) {
    const path = installed.replace('setup.mjs', file);
    writeFileSync(
      join(temp, 'main-setup', file),
      execFileSync('git', ['show', setupBaseline + ':' + path], { cwd: repo }),
    );
  }
  const entries = [before, join(repo, installed)];
  const setupRoot = join(temp, 'setup-cli');
  mkdirSync(setupRoot);
  execFileSync('git', ['init', '-q', setupRoot]);
  writeFileSync(join(setupRoot, 'package.json'), '{"packageManager":"bun@1.4.5","scripts":{}}');
  let argvCases = 0;
  for (const name of [
    'inspect',
    'apply',
    'apply --update',
    'install',
    'compare-tests',
    'test-targets',
    'bogus',
    'toString',
  ]) {
    for (const args of [
      [],
      ['--help'],
      ['--', '--help'],
      ['--repo', setupRoot],
      ['--repo', ''],
      ['--repo', setupRoot, '--repo'],
      ['--repo', setupRoot, '--'],
      ['--update', '--update'],
      ['--package', '--repo', setupRoot],
      ['--feedback-command', '--repo', setupRoot],
    ]) {
      compareSetupOutput(entries, setupRoot, [name, ...args]);
      argvCases++;
    }
  }
  console.log(argvCases + ' distributed setup CLI results match ' + setupBaseline);

  // A historical implementation really falls below the target. Exercise it without
  // substituting it into the user's worktree or changing its dependencies.
  const smallRevision = '5ca5a56';
  const runtimePath = 'scripts/feedback-loop/runtime.mjs';
  const smallRuntime = join(temp, 'small-runtime.mjs');
  writeFileSync(
    smallRuntime,
    execFileSync('git', ['show', smallRevision + ':' + runtimePath], { cwd: repo }),
  );
  writeFileSync(
    join(setupRoot, '.feedback-loop.json'),
    JSON.stringify({
      runner: 'bun',
      base: 'HEAD',
      testGlobs: ['**/*.test.ts'],
    }),
  );
  compareTargetReports(entries, setupRoot);
  commitFixture(setupRoot);
  const results = [smallRuntime, join(repo, runtimePath)].map((entry) =>
    spawnSync(process.execPath, [entry, 'mutation', '--check-changes'], {
      cwd: setupRoot,
      encoding: 'utf8',
    }),
  );
  for (const result of results) assert.ifError(result.error);
  assert.equal(results[0]!.status, 1);
  assert.equal(results[1]!.status, 0, results[1]!.stderr);
  assert.match(results[1]!.stderr, /外の変更はありません/);
  console.log(
    'Counterexample: the 2818-line historical revision rejects mutation --check-changes on a clean tree.',
  );
}

async function compareVersions({ sources }: ProofContext) {
  // Distinguish a parsed version string from the numeric comparison it passes through.
  for (const directory of sources) {
    const { generatedVersion } = await import(join(directory, 'installed.ts'));
    const { versionAtLeast } = await import(join(directory, 'values.ts'));
    const left = '9007199254740992.0.0',
      right = '9007199254740993.0.0';
    assert.equal(generatedVersion('// header\n// バージョン: ' + right + '\n'), right);
    assert.equal(versionAtLeast(left, right), true);
    assert.equal(versionAtLeast(right, left), true);
  }
  console.log(
    'Counterexample: two distinct generated major versions above the safe-integer range compare equal.',
  );
}

function lostSave({ temp, current, original }: ProofContext) {
  const cache = join(temp, 'snapshot');
  mkdirSync(cache);
  execFileSync('git', ['init', '-q', cache]);
  const directory = current.recordsDirectory(cache);
  const file = join(directory, 'records.json');
  for (const api of [original, current]) {
    rmSync(file, { force: true });
    const changes = { changed: [], outside: [], ancestorLockfiles: [] };
    const open = () => api.openRecords(cache, changes, ['a', 'b']);
    const left = open(),
      right = open();
    for (const [session, name] of [
      [left, 'a'],
      [right, 'b'],
    ] as const) {
      const ran = new Map([[name, new Set<string>()]]);
      if ('records' in session) session.save({ ran, failed: [], changedAfterRun: [] });
      else session.save(ran, [], true);
      assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8')).tests), [name]);
    }
  }
  console.log(
    'Counterexample: the later of two open sessions drops the earlier disjoint save in both versions.',
  );
}

async function compareClassification({ temp, sources, baseline }: ProofContext) {
  const root = join(temp, 'classify');
  mkdirSync(join(root, 'nested'), { recursive: true });
  for (const path of ['a.test.ts', 'b.spec.ts', 'nested/c.test.ts', 'helper.ts']) {
    writeFileSync(join(root, path), '');
  }
  const classifiers = await Promise.all(
    sources.map(async (dir) => (await import(join(dir, 'classification.ts'))).classification),
  );
  const collected = [
    undefined,
    [],
    ['a.test.ts'],
    ['helper.ts', 'gone.ts'],
    ['a.test.ts', 'a.test.ts'],
    ['a.test.ts', 'nested/c.test.ts'],
    ['nested/c.test.ts', 'b.spec.ts', 'a.test.ts'],
  ];
  let cases = 0;
  for (const testGlobs of [
    ['**/*.test.ts'],
    ['**/*.ts'],
    ['nested/*.ts'],
    ['**/*.test.ts', '**/*.spec.ts'],
  ]) {
    for (const [list, assurance] of combinations(collected, [
      [],
      [{ path: 'b.spec.ts', reason: 'fixture' }],
    ])) {
      const config = {
        testGlobs,
        collect: list === undefined ? undefined : ['collector'],
        assurance,
        dependencies: [],
      };
      const run = async () => ({ stdout: JSON.stringify(list) });
      const [old, current] = await Promise.all(
        classifiers.map((classify) => observation(() => classify(root, config, run))),
      );
      assert.deepEqual(current, old, JSON.stringify([testGlobs, list, assurance]));
      cases++;
    }
  }
  console.log(cases + ' classifications and mismatch diagnostics match ' + baseline);
}

function compareUpgrade({ temp, baseline }: ProofContext) {
  const repo = resolve(import.meta.dir, '..');
  const root = join(temp, 'upgrade');
  const scripts = 'scripts/feedback-loop';
  mkdirSync(join(root, scripts), { recursive: true });
  writeFileSync(join(root, '.gitignore'), scripts + '/\n.feedback-loop-records/\n');
  writeFileSync(join(root, 'package.json'), '{}');
  writeFileSync(
    join(root, '.feedback-loop.json'),
    JSON.stringify({
      base: 'HEAD',
      runner: 'bun',
      testGlobs: ['*.test.ts'],
    }),
  );
  const data = join(root, 'data.txt');
  writeFileSync(data, '0');
  writeFileSync(
    join(root, 'reader.test.ts'),
    "import { test, expect } from 'bun:test'; import { readFileSync } from 'node:fs'; test('data', () => expect(readFileSync('data.txt', 'utf8')).toBeTruthy());",
  );
  writeFileSync(
    join(root, 'other.test.ts'),
    "import { test, expect } from 'bun:test'; test('constant', () => expect(process.env.PROOF_OTHER_TEST).toBe('pass'));",
  );
  execFileSync('git', ['init', '-q', root]);
  commitFixture(root);
  function install(old: boolean) {
    for (const name of ['runtime.mjs', 'record-modules.ts']) {
      const path = join(scripts, name);
      const bytes = old
        ? execFileSync('git', ['show', baseline + ':' + path], { cwd: repo })
        : readFileSync(join(repo, path));
      writeFileSync(join(root, path), bytes);
    }
  }
  function run(other = 'pass', status = 0, env = {}) {
    const result = spawnSync(process.execPath, [join(scripts, 'runtime.mjs'), 'affected'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 60000,
      env: { ...process.env, ...env, PROOF_OTHER_TEST: other },
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stdout + result.stderr);
    return result.stdout + result.stderr;
  }
  function restoreCache() {
    rmSync(cache, { recursive: true });
    cpSync(saved, cache, { recursive: true });
  }
  install(true);
  writeFileSync(data, '1');
  assert.match(run(), /quality選択: 2件/);
  const cache = join(root, '.feedback-loop-records'),
    saved = join(temp, 'before-upgrade');
  cpSync(cache, saved, { recursive: true });
  writeFileSync(data, '2');
  assert.match(run('fail'), /quality選択: 1件/);
  restoreCache();
  install(false);
  assert.match(run('fail', 1), /\(fail\) constant/);
  const recordsAfterFailure = JSON.parse(readFileSync(join(cache, 'records.json'), 'utf8'));
  assert.deepEqual(Object.keys(recordsAfterFailure.tests), ['reader.test.ts']);
  assert.match(run(), /quality選択: 2件/);
  writeFileSync(data, 'recovered');
  assert.match(run('fail'), /quality選択: 1件/);
  console.log(
    'Failed upgrade: the successful reader record survives, retry runs both, and the next edit selects the reader alone.',
  );
  writeFileSync(data, '2');
  restoreCache();
  const first = run();
  assert.match(first, /依存記録が古いため採用しません/);
  assert.match(first, /quality選択: 2件/);
  writeFileSync(data, '3');
  assert.match(run(), /quality選択: 1件/);
  // Establish both records independently on the same working tree, then replay identical inputs.
  function warmTrace(old: boolean) {
    install(old);
    rmSync(cache, { recursive: true, force: true });
    writeFileSync(data, '1');
    assert.match(run(), /quality選択: 2件/);
    return (
      [
        ['2', 0],
        ['', 1],
      ] as const
    ).map(([value, status]) => {
      writeFileSync(data, value);
      const output = run('fail', status);
      const executed = [...output.matchAll(/\((pass|fail)\) (data|constant)\b/g)].map((match) =>
        match.slice(1),
      );
      assert.deepEqual(executed, [[status ? 'fail' : 'pass', 'data']]);
      return {
        status,
        executed,
        selections: output.split('\n').filter((line) => line.startsWith('quality選択:')),
      };
    });
  }
  assert.deepEqual(warmTrace(false), warmTrace(true));
  console.log(
    'Warm records: both distributions select the reader alone, with identical successful and failing outcomes.',
  );
  console.log(
    'Cross-version cache: the same old cache, change and environment give exits 0 and 1. In a passing environment the new runtime runs 2 tests, then 1 after refresh.',
  );
  // At selection time the sources, Git diff and environment are identical.
  // Only the earlier observations differ in which test read data.txt.
  writeFileSync(data, 'initial');
  writeFileSync(join(root, 'other.txt'), 'fixed');
  writeFileSync(
    join(root, 'read.ts'),
    `
import { readFileSync } from 'node:fs';
export const read = (name: string) => readFileSync(process.env[name]!, 'utf8');`,
  );
  const pathsFor = (reader: string) => ({
    reader: reader === 'reader' ? 'data.txt' : 'other.txt',
    other: reader === 'other' ? 'data.txt' : 'other.txt',
  });
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ scripts: { 'test:file': 'bun test --timeout 60000' } }),
  );
  for (const name of ['reader', 'other']) {
    writeFileSync(
      join(root, name + '.test.ts'),
      `
import { test, expect } from 'bun:test';
import { read } from './read.ts';
test('${name}', () => expect(read('${name}')).toBeTruthy());`,
    );
  }
  commitFixture(root);
  const coverage = join(temp, 'coverage');
  for (const name of ['reader', 'other']) {
    const traces = ['reader', 'other'].map((reader) => {
      rmSync(coverage, { recursive: true, force: true });
      execFileSync(
        process.execPath,
        [
          'run',
          'test:file',
          './' + name + '.test.ts',
          '--coverage',
          '--coverage-reporter=lcov',
          '--coverage-dir',
          coverage,
        ],
        { cwd: root, env: { ...process.env, ...pathsFor(reader) }, stdio: 'pipe' },
      );
      const text = readFileSync(join(coverage, 'lcov.info'), 'utf8');
      assert.match(text, /^SF:.*read\.ts$/m);
      return text;
    });
    assert.equal(traces[0], traces[1]);
  }
  let expectedDiff;
  for (const old of [true, false]) {
    install(old);
    for (const reader of ['reader', 'other']) {
      rmSync(cache, { recursive: true, force: true });
      writeFileSync(data, 'warm');
      assert.match(run(reader, 0, pathsFor(reader)), /quality選択: 2件/);
      writeFileSync(data, 'changed');
      const diff = execFileSync('git', ['diff', 'HEAD'], { cwd: root, encoding: 'utf8' });
      expectedDiff ??= diff;
      assert.equal(diff, expectedDiff);
      const output = run('pass', 0, pathsFor('pass'));
      assert.match(output, /quality選択: 1件/);
      assert.deepEqual(
        [...output.matchAll(/\(pass\) (reader|other)\b/g)].map((m) => m[1]),
        [reader],
      );
    }
  }
  console.log(
    'Identical per-test LCOV, sources, Git changes and invocation select opposite tests after different read histories in both versions.',
  );
  compareSupplementCache(root, install, run);
  compareMarker(root, install);
}

// An arbitrary child can consume a proposed checker's answer for its own input.
function compareMarker(root: string, install: (old: boolean) => void) {
  const file = 'diagonal.mjs';
  const child = `import { spawnSync } from 'node:child_process';
const input = process.argv[2];
if (spawnSync(process.execPath, ['guess.mjs', input, input]).status === 0) console.log('PROOF_MARK');`;
  writeFileSync(join(root, file), child);
  writeFileSync(join(root, 'guess.mjs'), 'process.exitCode = Number(process.env.PROOF_GUESS);');
  commitFixture(root);
  writeFileSync(join(root, file), child + '\n');
  for (const old of [true, false]) {
    install(old);
    for (const guess of ['0', '1']) {
      const result = spawnSync(
        process.execPath,
        [
          'scripts/feedback-loop/runtime.mjs',
          'changed',
          '--ext',
          'mjs',
          '--',
          process.execPath,
          file,
        ],
        {
          cwd: root,
          encoding: 'utf8',
          timeout: 30000,
          env: { ...process.env, PROOF_GUESS: guess },
        },
      );
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.split('\n').includes('PROOF_MARK'), guess === '0');
    }
  }
  console.log(
    'The distributed changed command relays both branches of a child that contradicts an executable marker prediction.',
  );
}

function compareSupplementCache(
  root: string,
  install: (old: boolean) => void,
  run: (mode?: string, status?: number) => string,
) {
  const fixture = (name: string, body: string) => writeFileSync(join(root, name), body);
  fixture(
    '.feedback-loop.json',
    JSON.stringify({
      runner: 'bun',
      base: 'HEAD',
      testGlobs: ['*.test.ts'],
      dependencies: [{ inputs: ['watched.ts'], tests: ['other.test.ts'] }],
    }),
  );
  fixture('watched.ts', 'export const n = 0;');
  fixture(
    'reader.test.ts',
    "import {test,expect} from 'bun:test'; import {n} from './watched.ts'; test('first',()=>expect(n).toBeGreaterThan(-1));",
  );
  fixture(
    'other.test.ts',
    `import {test,expect} from 'bun:test';
    if (process.env.PROOF_OTHER_TEST === 'load-error') throw new Error('failed during load');
    test('supplement',()=>expect(process.env.PROOF_OTHER_TEST).not.toBe('fail'));`,
  );
  fixture('untouched.test.ts', "import {test} from 'bun:test'; test('untouched',()=>{});");
  commitFixture(root);
  const cache = join(root, '.feedback-loop-records');
  const read = () => JSON.parse(readFileSync(join(cache, 'records.json'), 'utf8')).tests;
  for (const mode of ['fail', 'load-error']) {
    const saved = [true, false].map((old) => {
      install(old);
      rmSync(cache, { recursive: true, force: true });
      fixture('watched.ts', 'export const n = 1;');
      assert.match(run(), /quality選択: 3件/);
      const basis = read()['reader.test.ts'].basis;
      fixture('watched.ts', 'export const n = 2;');
      const out = run(mode, 1);
      assert.match(out, /\(pass\) first/);
      assert.match(out, mode === 'fail' ? /\(fail\) supplement/ : /failed during load/);
      assert.equal(out.match(/^実行: /gm)?.length, 2);
      const entries = read();
      assert.deepEqual(
        Object.keys(entries).sort(),
        mode === 'fail'
          ? ['other.test.ts', 'reader.test.ts', 'untouched.test.ts']
          : ['untouched.test.ts'],
      );
      return JSON.stringify(entries).replaceAll(basis, '<basis>');
    });
    assert.equal(saved[1], saved[0], mode);
  }
  console.log(
    'After two real Bun batches, a reported failure keeps three warm records; failure during load keeps only the untouched entry in both distributions.',
  );
}

function interruptedApply({ temp }: ProofContext, distribution: string) {
  const repo = resolve(import.meta.dir, '..');
  const skill = 'plugins/setup-feedback-loop/skills/setup-feedback-loop';
  for (const [index, dist] of [distribution, repo].entries()) {
    const root = join(temp, 'write-' + index);
    mkdirSync(root);
    execFileSync('git', ['init', '-q', root]);
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ packageManager: 'bun@1.4.5', scripts: { check: 'true' } }),
    );
    writeFileSync(
      join(root, '.feedback-loop.json'),
      JSON.stringify({ runner: 'bun', mutation: false, testGlobs: ['*.test.ts'] }),
    );
    writeFileSync(join(root, 'ok.test.ts'), '');
    writeFileSync(join(root, 'regular'), '');
    const agents = join(root, 'AGENTS.md');
    symlinkSync('regular/absent', agents);
    function apply() {
      const result = spawnSync(
        process.execPath,
        [
          join(dist, skill, 'scripts/setup.mjs'),
          'apply',
          '--repo',
          root,
          '--feedback-command',
          'true',
        ],
        { cwd: root, encoding: 'utf8', timeout: 15000 },
      );
      assert.ifError(result.error);
      return result;
    }
    const stopped = apply();
    assert.equal(stopped.status, 1, stopped.stdout + stopped.stderr);
    assert.match(stopped.stderr, /ENOTDIR/);
    assert.equal(existsSync(join(root, 'scripts/feedback-loop/runtime.mjs')), true);
    assert.equal(
      JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts['check:feedback'],
      'true',
    );
    rmSync(agents);
    for (let retry = 0; retry < 2; retry++) {
      const finished = apply();
      assert.equal(finished.status, 0, finished.stderr);
      assert.equal(readFileSync(agents, 'utf8').match(/^## 変更後の確認$/gm)?.length, 1);
    }
  }
  console.log(
    'Counterexample: a later ENOTDIR during apply retains the runtime and package scripts. Repair and two retries leave one AGENTS section, in both versions.',
  );
}

function verifySameOutput({ temp, baseline }: ProofContext) {
  const repo = resolve(import.meta.dir, '..');
  const root = join(temp, 'same-output');
  mkdirSync(root);
  const archive = execFileSync('git', ['archive', baseline], {
    cwd: repo,
    maxBuffer: 32 * 1024 * 1024,
  });
  execFileSync('tar', ['-xf', '-', '-C', root], { input: archive });
  const files = readdirSync(join(root, 'src'))
    .filter((file) => file.endsWith('.ts'))
    .map((file) => join('src', file))
    .concat(['scripts/build.ts', 'scripts/lint/fallow.ts']);
  const lines = () =>
    files.reduce((n, file) => n + readFileSync(join(root, file), 'utf8').split('\n').length - 1, 0);
  assert.equal(lines(), 5702);
  execFileSync('git', ['apply', '--unidiff-zero', join(import.meta.dir, 'same-output.patch')], {
    cwd: root,
  });
  assert.equal(lines(), 5668);
  symlinkSync(join(repo, 'node_modules'), join(root, 'node_modules'));
  for (const script of ['typecheck', 'check:generated'] as const) {
    execFileSync(process.execPath, ['run', script], { cwd: root, stdio: 'pipe' });
  }
  console.log(
    'Same-output patch: 34 handwritten lines removed from the baseline with byte-identical distributions and installed files.',
  );
  return root;
}

async function compareArguments({ sources, expose, baseline }: ProofContext) {
  const apis = await Promise.all(
    sources.map((dir) =>
      expose(
        dir,
        'runtime.ts',
        ['changedRequest', 'jsonRequested', 'mutationRequest'],
        '\ntry {\n  const [operation',
      ),
    ),
  );
  const tokens = [
    '',
    '--',
    '--ext',
    '--ext=ts,js',
    'js,,ts',
    '--base',
    '--base=main',
    '--json',
    'lint',
  ];
  let cases = 0;
  for (const argv of combinations(tokens, tokens, tokens)) {
    for (const name of ['changedRequest', 'jsonRequested'] as const) {
      const [old, current] = await Promise.all(
        apis.map((api) => observation(() => api[name](argv))),
      );
      assert.deepEqual(current, old, JSON.stringify([name, argv]));
      cases++;
    }
  }
  const mutationTokens = ['', '--', '--key', '--with-assurance', '--check-changes', 'file'];
  for (const tail of combinations(mutationTokens, mutationTokens, mutationTokens, mutationTokens)) {
    const argv = ['module', ...tail];
    const [old, current] = await Promise.all(
      apis.map((api) => observation(() => api.mutationRequest(argv))),
    );
    assert.deepEqual(current, old, JSON.stringify(argv));
    cases++;
  }
  console.log(cases + ' runtime argument values and diagnostics match ' + baseline);
}

async function compareComparisonStartup({ sources, expose, temp }: ProofContext) {
  const apis = await Promise.all(
    sources.map((dir) => expose(dir, 'runtime.ts', ['operations'], '\ntry {\n  const [operation')),
  );
  const root = join(temp, 'invalid-comparison-config');
  mkdirSync(root);
  writeFileSync(join(root, '.feedback-loop.json'), '{');
  const saved = process.env.FEEDBACK_LOOP_BASE;
  const manager = Object.getOwnPropertyDescriptor(globalThis, 'targetPackageManager');
  const cases = combinations(
    ['affected', 'changed'] as const,
    [[], ['--base', 'explicit'], ['--base=']],
    ['', '  ', ' topic '],
  );
  try {
    (globalThis as typeof globalThis & { targetPackageManager?: string }).targetPackageManager =
      'bun';
    for (const [operation, options, variable] of cases) {
      const args = operation === 'affected' ? options : [...options, '--', 'command'];
      const observations = [];
      for (const api of apis) {
        process.env.FEEDBACK_LOOP_BASE = variable;
        const result = await observation(() => api.operations[operation](root, args));
        observations.push([result, process.env.FEEDBACK_LOOP_BASE] as const);
      }
      assert.deepEqual(observations[1], observations[0]);
      assert.equal(observations[0]![1], options[0] === '--base=' ? variable : undefined);
      assert(observations[0]![0].error);
    }
  } finally {
    if (saved === undefined) delete process.env.FEEDBACK_LOOP_BASE;
    else process.env.FEEDBACK_LOOP_BASE = saved;
    if (manager) Object.defineProperty(globalThis, 'targetPackageManager', manager);
    else
      delete (globalThis as typeof globalThis & { targetPackageManager?: string })
        .targetPackageManager;
  }
  console.log(
    cases.length + ' comparison startup failures preserve diagnostics and environment consumption.',
  );
}

async function compareTermination({ sources, expose, baseline }: ProofContext) {
  const apis = await Promise.all(
    sources.map((dir) => expose(dir, 'command.ts', ['commandResult', 'exitStatus'])),
  );
  const codes = [null, 0, 1, 79],
    signals = [null, 'SIGINT', 'SIGKILL'];
  const statuses = combinations(codes, signals).map(([code, signal]) => ({ code, signal }));
  for (const api of apis) {
    for (const state of statuses) assert.deepEqual(api.exitStatus(state), state);
    assert.throws(() => api.exitStatus({ code: 0, signal: 'unknown' }));
  }
  const flag = [false, true];
  const results = [...statuses, { error: new Error('spawn') }];
  let cases = 0;
  function run(api: HistoricalModule<'commandResult'>, args: unknown[]) {
    const log = console.error;
    const messages: unknown[] = [];
    try {
      console.error = (...parts) => messages.push(parts);
      return { value: api.commandResult(...args), messages };
    } catch (error) {
      assert(error instanceof Error);
      return { error: error.constructor.name, message: error.message, messages };
    } finally {
      console.error = log;
    }
  }
  const inputs = combinations(results, flag, flag, flag, flag, [
    undefined,
    { code: 5, signal: null },
  ]);
  for (const [result, allow, reports, failed, cancelled, report] of inputs) {
    const args = [
      result,
      failed ? { error: 'group' } : undefined,
      cancelled ? 'SIGINT' : undefined,
      { stdout: 'out', stderr: 'err' },
      allow,
      reports,
      report,
    ];
    assert.deepEqual(run(apis[1]!, args), run(apis[0]!, args), JSON.stringify(args));
    cases++;
  }
  console.log(cases + ' command termination outcomes and diagnostics match ' + baseline);
}

async function compareBunfig(context: ProofContext) {
  const readers = await Promise.all(
    context.sources.map((dir) => context.expose(dir, 'mutator.ts', ['assertInstallOnlyBunfig'])),
  );
  const dir = join(context.temp, 'bunfig-lines');
  mkdirSync(dir);
  const file = join(dir, 'bunfig.toml');
  const lines = [
    '[install]',
    '[[install.cache]] # comment',
    '[test]',
    '[ ]',
    '[]',
    '# ignored',
    'install.x = 1',
    'x = 1',
    '',
  ];
  const trials = combinations(lines, lines, lines);
  for (const rows of trials) {
    writeFileSync(file, rows.join('\r\n'));
    const values = await Promise.all(
      readers.map((api) => observation(() => api.assertInstallOnlyBunfig(dir))),
    );
    assert.deepEqual(values[1], values[0], JSON.stringify(rows));
  }
  writeFileSync(file, '[test]\n[install]\nx = 1');
  for (const reader of readers) reader.assertInstallOnlyBunfig(dir);
  const mismatched = '[install]]\nx = 1';
  writeFileSync(file, mismatched);
  for (const reader of readers) reader.assertInstallOnlyBunfig(dir);
  assert.throws(() => Bun.TOML.parse(mismatched), SyntaxError);
  console.log(
    trials.length + ' bunfig decisions and diagnostics agree; an unused [test] header is accepted.',
  );
}

export async function compareTransitions(context: ProofContext) {
  const distribution = verifySameOutput(context);
  await compareBoundaries(context, distribution, commitFixture, observation, combinations);
  const mutators = await Promise.all(
    context.sources.map((dir) => context.expose(dir, 'mutator.ts', ['testTimeoutMs'])),
  );
  const tokens = [
    '',
    '--timeout',
    '--timeout=6',
    '--timeout=',
    '17',
    '0',
    'NaN',
    '9007199254740992',
  ];
  const argumentsToCheck = combinations(tokens, tokens, tokens);
  for (const argv of argumentsToCheck) {
    const [before, after] = await Promise.all(
      mutators.map((api) => observation(() => api.testTimeoutMs(argv))),
    );
    assert.deepEqual(after, before, JSON.stringify(argv));
  }
  console.log(
    argumentsToCheck.length + ' mutation timeout values and diagnostics match ' + context.baseline,
  );
  // Selecting the final alias is sufficient only after validating every occurrence.
  const vitest = await Promise.all(
    context.sources.map((dir) => import(join(dir, 'mutator-vitest.ts'))),
  );
  const flags = ['', '-c', '--config', '--config=a=b', '-c=', 'path', '--configX'];
  const configs = combinations(flags, flags, flags, flags);
  const outputDir = join(context.temp, 'vitest-config-probe');
  mkdirSync(outputDir);
  for (const testArgs of configs) {
    const results = [];
    for (const api of vitest) {
      results.push(
        await observation(() => {
          const write = api.vitestRunnerArgs(context.temp, { testArgs });
          const argv = write(['a[b].test.ts'], outputDir);
          return [argv, readFileSync(join(outputDir, 'vitest.config.mjs'), 'utf8')];
        }),
      );
    }
    assert.deepEqual(results[0]!, results[1]!, JSON.stringify(testArgs));
  }
  console.log(
    configs.length +
      ' Vitest config argument sequences match including diagnostics and generated config.',
  );
  const prepareRoot = join(context.temp, 'late-vitest-config');
  mkdirSync(prepareRoot);
  const writers = vitest.map((api) => api.vitestRunnerArgs(prepareRoot, { testArgs: [] }));
  for (const name of [undefined, 'vite.config.js', 'vitest.config.ts']) {
    if (name) writeFileSync(join(prepareRoot, name), 'export default {};');
    const configs = writers.map((write) => {
      write([], outputDir);
      return readFileSync(join(outputDir, 'vitest.config.mjs'), 'utf8');
    });
    assert.equal(configs[0], configs[1]);
    const expected = name
      ? 'import loaded from ' + JSON.stringify(join(prepareRoot, name))
      : 'const loaded = {}';
    assert.equal(configs[0]!.split('\n')[0], expected + ';');
  }
  console.log(
    'Both Vitest writers observe configurations created after argument validation, in precedence order.',
  );
  await compareBunfig(context);
  await compareComparisonStartup(context);
  await compareArguments(context);
  await compareClassification(context);
  await compareBatches(context);
  await compareTermination(context);
  await compareHooks(context);
  compareSetup(context);
  interruptedApply(context, distribution);
  await compareVersions(context);
  lostSave(context);
  compareUpgrade(context);
}
