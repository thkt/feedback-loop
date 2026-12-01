import type { observation, combinations as product } from './transitions.ts';
import type { ProofContext } from './types.ts';
// Differential checks against the archived baseline. All writes use the caller's disposable tree.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, posix, resolve } from 'node:path';

function snapshotHook(
  { temp }: ProofContext,
  distribution: string,
  commitFixture: (root: string) => void,
) {
  const root = join(temp, 'hook-snapshot');
  const log = join(temp, 'hook-checked');
  mkdirSync(root);
  for (const dir of ['a', 'b']) {
    mkdirSync(join(root, dir));
    writeFileSync(
      join(root, dir, 'package.json'),
      JSON.stringify({
        packageManager: 'bun@1.4.5',
        scripts: { 'check:feedback': 'bun ../check.mjs' },
      }),
    );
    writeFileSync(join(root, dir, '.feedback-loop.json'), '{}');
    writeFileSync(join(root, dir, 'data'), 'base');
  }
  writeFileSync(
    join(root, 'check.mjs'),
    `import {appendFileSync,writeFileSync} from 'node:fs';
import {basename} from 'node:path';
const dir=basename(process.cwd());
appendFileSync(process.env.HOOK_SNAPSHOT_LOG, dir+'\\n');
if(dir==='a') writeFileSync('../b/data', process.env.HOOK_SNAPSHOT_NEXT);`,
  );
  execFileSync('git', ['init', '-q', root]);
  commitFixture(root);
  writeFileSync(join(root, 'a/data'), 'dirty');
  const hook = 'plugins/setup-feedback-loop/hooks/commit-hook.mjs';
  for (const [initial, next, expected] of [
    ['dirty', 'base', 'a\nb\n'],
    ['base', 'dirty', 'a\n'],
  ] as const) {
    for (const version of [distribution, resolve(import.meta.dir, '..')]) {
      writeFileSync(log, '');
      writeFileSync(join(root, 'b/data'), initial);
      const result = spawnSync(process.execPath, [join(version, hook)], {
        cwd: root,
        input: JSON.stringify({ cwd: root, tool_input: { command: 'git commit' } }),
        env: { ...process.env, HOOK_SNAPSHOT_LOG: log, HOOK_SNAPSHOT_NEXT: next },
        encoding: 'utf8',
        timeout: 30000,
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, '');
      assert.equal(readFileSync(log, 'utf8'), expected);
      assert.equal(readFileSync(join(root, 'b/data'), 'utf8'), next);
    }
  }
  console.log(
    'Hook eligibility is fixed before the first check, both when it cleans a sibling and when it dirties one.',
  );
}

async function vitestResults({ temp, sources }: ProofContext, observe: typeof observation) {
  const root = join(temp, 'vitest-report-contract');
  mkdirSync(root);
  symlinkSync(resolve(import.meta.dir, '../node_modules'), join(root, 'node_modules'));
  const quality: [string, string] = ['one.test.ts', 'two.test.ts'];
  for (const file of quality) writeFileSync(join(root, file), '');
  const apis = await Promise.all(sources.map((dir) => import(join(dir, 'vitest.ts'))));
  const candidates = [
    [],
    [quality[0]],
    [quality[0], quality[0]],
    [quality[1]],
    [...quality],
    ['outside'],
    ['outside', null],
    [null, 'outside'],
  ];
  let cases = 0;
  const scenarios = candidates.map((names) => ({
    names,
    changed: [quality[0]] as readonly string[],
    kind: 'some',
    fail: false,
  }));
  for (const [kind, changed] of [
    ['all', ['package.json']],
    ['some', [quality[0]]],
    ['exempt', ['mutator.accepted.json']],
    ['none', []],
  ] as const) {
    for (const fail of [false, true]) scenarios.push({ names: quality, kind, changed, fail });
  }
  for (const { names, changed, kind, fail } of scenarios) {
    const outcomes = [];
    for (const api of apis) {
      const messages: unknown[][] = [];
      const oldLog = console.log;
      console.log = (...args) => messages.push(args);
      try {
        const value = await observe(() =>
          api.runVitestTests({
            root,
            quality,
            verified: new Set(),
            config: {
              runner: 'vitest',
              assurance: [],
              testArgs: [],
              dependencies: [],
              globalChanges: [],
              ignoredChanges: [],
              allowSkipped: true,
            },
            changes: { changed, outside: [], untracked: [], lockfileChanges: [] },
            run: async (argv: string[]) => {
              messages.push(['started']);
              if (fail) throw new Error('execution failed');
              const file = argv
                .find((arg) => arg.startsWith('--outputFile='))!
                .slice('--outputFile='.length);
              writeFileSync(
                file,
                JSON.stringify({
                  success: true,
                  numTotalTests: 1,
                  numPassedTests: 1,
                  testResults: names.map((name) => (name === null ? null : { name })),
                }),
              );
            },
          }),
        );
        outcomes.push({ value, messages });
      } finally {
        console.log = oldLog;
      }
    }
    assert.equal(outcomes.length, 2);
    assert.deepEqual(outcomes[1], outcomes[0]);
    const [first] = outcomes;
    assert(first);
    const runnable = kind === 'all' || kind === 'some';
    assert.equal(first.messages.filter(([s]) => s === 'started').length, Number(runnable));
    if (!runnable) assert.equal(first.value.value.kind, kind);
    else if (fail) assert.deepEqual(first.value, { error: 'Error', message: 'execution failed' });
    else if (
      names.length &&
      names.every((name) => name !== null && quality.includes(name)) &&
      names.includes(quality[0])
    ) {
      assert.deepEqual(first.value.value, { kind: 'ran', full: kind === 'all' });
      assert.deepEqual(first.messages.at(-1), [
        `quality選択: ${new Set(names).size}件（Vitestの実行結果）`,
      ]);
    } else assert(first.value.error);
    cases++;
  }
  console.log(
    cases + ' Vitest result validations match, including extra quality files and repeated names.',
  );
}

function warmDistributionSnapshot(
  { temp }: ProofContext,
  distribution: string,
  commitFixture: (root: string) => void,
) {
  const root = join(temp, 'distribution-snapshot');
  mkdirSync(root);
  const installed = 'scripts/feedback-loop';
  mkdirSync(join(root, installed), { recursive: true });
  const runtime = join(installed, 'runtime.mjs');
  const pins = (name: string) =>
    JSON.parse(
      readFileSync(
        join(import.meta.dir, '../tests/fixtures/distribution-' + name + '.json'),
        'utf8',
      ),
    );
  for (const [name, ref] of [
    ['0.5.6', 'v0.5.6'],
    ['baseline', '854785f1096de501e58a28faf1420dd173e89570'],
  ] as const) {
    for (const [path, hash] of Object.entries(pins(name))) {
      assert.equal(
        createHash('sha256')
          .update(execFileSync('git', ['show', ref + ':' + path]))
          .digest('hex'),
        hash,
      );
    }
  }
  const originalHash = createHash('sha256')
    .update(readFileSync(join(distribution, runtime)))
    .digest('hex');
  writeFileSync(join(root, 'expected.sha256'), originalHash);
  writeFileSync(join(root, '.gitignore'), installed + '/\n.feedback-loop-records/\n');
  writeFileSync(join(root, 'package.json'), '{}');
  writeFileSync(
    join(root, '.feedback-loop.json'),
    JSON.stringify({ runner: 'bun', base: 'HEAD', testGlobs: ['*.test.ts'] }),
  );
  writeFileSync(join(root, 'release-mode'), 'off');
  writeFileSync(
    join(root, 'release.test.ts'),
    `import {test, expect} from 'bun:test';
import {createHash} from 'node:crypto'; import {readFileSync} from 'node:fs';
test('distribution checksum',()=>{
  const expected=readFileSync('expected.sha256','utf8');
  const actual=createHash('sha256').update(readFileSync('${runtime}')).digest('hex');
  if (readFileSync('release-mode','utf8')==='on') expect(actual).toBe(expected);
});`,
  );
  execFileSync('git', ['init', '-q', root]);
  commitFixture(root);
  for (const [version, status] of [
    [distribution, 0],
    [resolve(import.meta.dir, '..'), 1],
  ] as const) {
    for (const file of [runtime, join(installed, 'record-modules.ts')])
      cpSync(join(version, file), join(root, file));
    rmSync(join(root, '.feedback-loop-records'), { recursive: true, force: true });
    function check(mode: string, expectedStatus: number) {
      writeFileSync(join(root, 'release-mode'), mode);
      const result = spawnSync(process.execPath, [runtime, 'affected'], {
        cwd: root,
        encoding: 'utf8',
        timeout: 60000,
      });
      assert.ifError(result.error);
      assert.equal(result.status, expectedStatus, result.stderr + result.stdout);
      return result;
    }
    assert.match(check('warm', 0).stdout, /quality選択: 1件/);
    assert.deepEqual(
      Object.keys(
        JSON.parse(readFileSync(join(root, '.feedback-loop-records/records.json'), 'utf8')).tests,
      ),
      ['release.test.ts'],
    );
    const verification = check('on', status);
    assert.doesNotMatch(verification.stdout, /依存記録が古いため採用しません/);
    assert.match(
      verification.stderr,
      status === 0 ? /\(pass\) distribution checksum/ : /\(fail\) distribution checksum/,
    );
    if (status === 1) {
      writeFileSync(join(root, 'expected.sha256'), pins('0.5.7')[runtime]);
      assert.match(check('on', 0).stderr, /\(pass\) distribution checksum/);
    }
  }
  console.log(
    'Warm counterexample: a release test pins the installed runtime checksum. Each version records it successfully; the same release-mode edit then gives exits 0 and 1.',
  );
}

function wrappedScript(
  { temp }: ProofContext,
  distribution: string,
  commitFixture: (root: string) => void,
) {
  const setup = 'plugins/setup-feedback-loop/skills/setup-feedback-loop/scripts/setup.mjs';
  const command = 'bun scripts/feedback-loop/runtime.mjs affected';
  const script = "echo '" + command + "'";
  for (const [i, version] of [distribution, resolve(import.meta.dir, '..')].entries()) {
    const root = join(temp, 'wrapped-script-' + i);
    mkdirSync(root);
    const pkg = join(root, 'package.json');
    writeFileSync(
      pkg,
      JSON.stringify({
        packageManager: 'bun@1.4.5',
        scripts: { check: 'bun test', 'check:affected': script },
      }),
    );
    writeFileSync(
      join(root, '.feedback-loop.json'),
      JSON.stringify({
        runner: 'bun',
        base: 'HEAD',
        testGlobs: ['**/*.test.ts'],
        mutation: false,
      }),
    );
    const test = join(root, 'first.test.ts');
    writeFileSync(test, "import {test} from 'bun:test'; test('test', () => {});");
    execFileSync('git', ['init', '-q', root]);
    commitFixture(root);
    execFileSync(
      process.execPath,
      [
        join(version, setup),
        'apply',
        '--repo',
        root,
        '--feedback-command',
        'bun run check:affected',
      ],
      { cwd: root, stdio: 'pipe' },
    );
    assert.equal(JSON.parse(readFileSync(pkg, 'utf8')).scripts['check:affected'], script);
    writeFileSync(
      test,
      "import {test} from 'bun:test'; test('test', () => {throw Error('reader-test-failed')});",
    );
    const run = (...args: string[]) => {
      const out = spawnSync(process.execPath, args, {
        cwd: root,
        encoding: 'utf8',
        timeout: 30000,
      });
      assert.ifError(out.error);
      return out;
    };
    const wrapped = run('run', 'check:affected');
    assert.equal(wrapped.status, 0);
    assert.equal(wrapped.stdout.trim(), command);
    const direct = run('scripts/feedback-loop/runtime.mjs', 'affected');
    assert.equal(direct.status, 1);
    assert.match(direct.stdout + direct.stderr, /reader-test-failed/);

    // Execute the displayed command through a shell, as a user would paste it.
    const classification = command.replace(/affected$/, 'classification');
    writeFileSync(pkg, JSON.stringify({ scripts: { 'quality check': classification } }));
    const named = run('run', 'quality check');
    assert.equal(named.status, 0, named.stderr);
    const retry = /（パスの一覧: (.*)）/.exec(named.stdout)?.[1];
    assert.equal(retry, 'bun run quality check --json');
    const pasted = spawnSync('/bin/sh', ['-c', retry], { cwd: root, encoding: 'utf8' });
    assert.ifError(pasted.error);
    assert.equal(pasted.status, 1);
    assert.match(pasted.stderr, /Script not found "quality"/i);
    assert.equal(run('run', 'quality check', '--json').status, 0);
    writeFileSync(
      pkg,
      JSON.stringify({ scripts: { first: classification, second: classification } }),
    );
    const configPath = join(root, '.feedback-loop.json');
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    config.collect = ['node', '-e', 'console.log(JSON.stringify(["first.test.ts"]))'];
    writeFileSync(configPath, JSON.stringify(config));
    const preload = join(root, 'observe-read.cjs');
    writeFileSync(
      preload,
      `
const fs = require('node:fs');
const read = fs.readFileSync;
fs.readFileSync = function(path, ...args) {
  if (path === require('node:path').join(process.cwd(), 'package.json')) {
    process.env.npm_lifecycle_event = 'second';
  }
  return read.call(this, path, ...args);
};
require('node:module').syncBuiltinESMExports();`,
    );
    const changedEvent = spawnSync(
      'node',
      ['--require', preload, 'scripts/feedback-loop/runtime.mjs', 'classification'],
      {
        cwd: root,
        env: { ...process.env, npm_lifecycle_event: 'first' },
        encoding: 'utf8',
      },
    );
    assert.ifError(changedEvent.error);
    assert.equal(changedEvent.status, 0, changedEvent.stderr);
    assert.match(changedEvent.stderr, /収集: [^\n]+; 再実行: bun run second/);
  }
  console.log(
    'Both distributions run the script named "quality check", but pasting their suggested retry exits 1.',
  );
  console.log(
    'Counterexample: apply preserves a script that only prints the expected command. The script exits 0 while the selected failing test exits 1 through the runtime, in both versions.',
  );
}

async function statPolicies({ temp, sources, expose }: ProofContext) {
  const dir = join(temp, 'stat-policy');
  mkdirSync(dir);
  writeFileSync(join(dir, 'file'), 'contents');
  symlinkSync('missing', join(dir, 'broken'));
  execFileSync('mkfifo', [join(dir, 'fifo')]);
  const probe = join(temp, 'stat-policy.mjs');
  // Load the actual filesystem APIs under both runtimes used by the distribution.
  writeFileSync(
    probe,
    `
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { constants, statSync } from 'node:fs';
const [root, ...sources] = process.argv.slice(2);
const paths = [
  'file',
  '.',
  'missing',
  'broken',
  'file/child',
  'fifo',
  '/dev/null',
  'x'.repeat(300),
];
const capture = (f) => {
  try {
    return f();
  } catch (e) {
    return { code: e.code, message: e.message };
  }
};
const results = [];
for (const dir of sources) {
  const { isFile } = await import(join(dir, 'config.ts'));
  const { inputHash } = await import(join(dir, 'probe-inputHash-records.ts'));
  const ws = { root, top: root, ignored: () => false };
  results.push(
    paths.map((path) => [
      capture(() => isFile(path.startsWith('/') ? path : join(root, path))),
      capture(() => inputHash(ws, path)),
    ]),
  );
}
assert.deepEqual(results[0], results[1]);
const rows = results[0];
assert.equal(rows[0][0], true);
assert.deepEqual(rows.slice(1, 7), [
  [false, 'type:directory'],
  [false, 'missing'],
  [false, 'missing'],
  [false, 'missing'],
  [false, 'type:fifo'],
  [false, 'type:device'],
]);
assert.equal(rows[7][0], false);
assert.equal(rows[7][1].code, 'ENAMETOOLONG');
const { typeHash } = await import(join(sources[0], 'probe-typeHash-records.ts'));
const { specialTypes } = await import(join(sources[1], 'probe-specialTypes-records.ts'));
const stats = statSync(root);
for (let mode = 0; mode <= 0xffff; mode++) {
  stats.mode = mode;
  assert.equal(
    specialTypes.get(mode & constants.S_IFMT) ?? 'type:other',
    typeHash(stats),
    String(mode),
  );
}
`,
  );
  for (const dir of sources) await expose(dir, 'records.ts', ['inputHash']);
  await expose(sources[0], 'records.ts', ['typeHash']);
  await expose(sources[1], 'records.ts', ['specialTypes']);
  for (const runtime of [process.execPath, 'node'] as const) {
    execFileSync(runtime, [probe, dir, ...sources], { encoding: 'utf8' });
  }
  console.log(
    'Bun and Node agree with their baselines on all 65,536 mode values and eight stat cases; a too-long path is a noncandidate but an error while hashing.',
  );
}

function installRequests({ temp }: ProofContext, distribution: string) {
  const root = join(temp, 'install-requests');
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  execFileSync('git', ['init', '-q', root]);
  const setup = 'plugins/setup-feedback-loop/skills/setup-feedback-loop/scripts/setup.mjs';
  const manifest = join(root, 'package.json');
  const npm = join(bin, 'npm');
  writeFileSync(
    npm,
    `#!/usr/bin/env node
const fs = require('node:fs');
const pkg = JSON.parse(fs.readFileSync('package.json'));
const args = process.argv.slice(2);
fs.writeFileSync('args.json', JSON.stringify(args));
for (const spec of args.slice(3)) {
  const at = spec.lastIndexOf('@');
  pkg.devDependencies[spec.slice(0, at)] = spec.slice(at + 1);
}
fs.writeFileSync('package.json', JSON.stringify(pkg));`,
  );
  chmodSync(npm, 0o755);
  for (const [requested, expectedStatus, added] of [
    [['oxlint@1.0.0'], 0, []],
    [['oxlint@2.0.0'], 1, []],
    [
      ['oxfmt@2.3.4-beta.1', 'fallow@3.4.5', 'oxfmt@2.3.4-beta.1'],
      0,
      ['oxfmt@2.3.4-beta.1', 'fallow@3.4.5'],
    ],
    [['fallow@1.0.0', 'fallow@2.0.0'], 1, []],
    [['oxlint@1.0.0', 'oxlint@2.0.0'], 1, []],
    [['fallow@1.0.0', '@other/tool@2.0.0'], 1, []],
  ] as const) {
    const observations = [];
    for (const version of [distribution, resolve(import.meta.dir, '..')]) {
      const pkg = {
        packageManager: 'npm@11.0.0',
        devDependencies: { oxlint: '1.0.0' },
        dependencies: { oxlint: '2.0.0' },
      };
      writeFileSync(manifest, JSON.stringify(pkg));
      const log = join(root, 'args.json');
      rmSync(log, { force: true });
      const args = requested.flatMap((spec) => ['--package', spec]);
      const proc = spawnSync(
        process.execPath,
        [join(version, setup), 'install', '--repo', root, ...args],
        {
          cwd: root,
          env: { ...process.env, PATH: bin + ':' + process.env.PATH },
          encoding: 'utf8',
        },
      );
      assert.ifError(proc.error);
      assert.equal(proc.status, expectedStatus, proc.stderr);
      const call = existsSync(log) ? JSON.parse(readFileSync(log, 'utf8')) : [];
      assert.deepEqual(
        call,
        added.length ? ['install', '--save-dev', '--save-exact', ...added] : [],
      );
      const after = JSON.parse(readFileSync(manifest, 'utf8'));
      assert.deepEqual(after.dependencies, pkg.dependencies);
      observations.push([proc.status, proc.stdout, proc.stderr, call, after]);
    }
    assert.equal(observations.length, 2);
    assert.deepEqual(observations[1], observations[0]);
  }
  console.log(
    'Six install plans match on exit, diagnostics, exact package-manager argv and manifest; a matching devDependency masks a conflicting regular dependency.',
  );
}

async function directoryListings(
  { temp, sources, expose }: ProofContext,
  observe: typeof observation,
  combinations: typeof product,
) {
  const root = join(temp, 'directory-listings');
  for (const dir of ['nested/deep', '.git', '.feedback-loop-records', 'empty']) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  for (const path of [
    'nested/deep/file',
    'nested/a',
    'a',
    '.git/internal',
    '.feedback-loop-records/data',
  ]) {
    writeFileSync(join(root, path), '');
  }
  symlinkSync(root, join(root, 'nested/link-to-root'));
  symlinkSync('missing', join(root, 'broken'));
  const before = await expose(sources[0], 'records.ts', ['listedNames', 'treePaths']);
  const after = await expose(sources[1], 'records.ts', ['listedPaths']);
  let count = 0;
  for (const [dir, ignored, kind] of combinations(
    ['', 'nested', 'empty', 'missing'],
    ['', 'nested', 'nested/deep', 'a'],
    ['list', 'tree'] as const,
  )) {
    const absolute = join(root, dir);
    const ws = { top: root, root, ignored: (path: string) => path === ignored };
    const old = await observe(() =>
      kind === 'tree'
        ? before.treePaths(ws, absolute)
        : before.listedNames(ws, absolute).map((entry: { name: string }) => entry.name),
    );
    const now = await observe(() => after.listedPaths(ws, absolute, kind));
    assert.deepEqual(now, old);
    count++;
  }
  const ws = { top: root, root, ignored: () => false };
  const listed = after.listedPaths(ws, root, 'tree');
  assert(listed.includes('nested/link-to-root') && listed.includes('broken'));
  assert(!listed.some((p: string) => p.startsWith('nested/link-to-root/') || p.startsWith('.git')));
  console.log(
    count +
      ' ordered directory listings and read errors agree, including a symlink cycle and ignored subtrees.',
  );
}

async function retryDiagnostics(
  { temp, sources, expose }: ProofContext,
  combinations: typeof product,
) {
  const root = join(temp, 'retry-diagnostics');
  mkdirSync(root);
  const apis = await Promise.all(
    sources.map((dir) =>
      expose(dir, 'runtime.ts', ['retryCommand', 'callsOperation'], '\ntry {\n  const [operation'),
    ),
  );
  const path = 'scripts/feedback-loop/runtime.mjs';
  const pkg = join(root, 'package.json');
  const event = process.env.npm_lifecycle_event;
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'targetPackageManager');
  function setEvent(name?: string) {
    if (name === undefined) delete process.env.npm_lifecycle_event;
    else process.env.npm_lifecycle_event = name;
  }
  function compareInvocations(op: string, legacy: string) {
    let count = 0;
    for (const [name, manager, options] of combinations(
      [undefined, '', 'custom', legacy],
      ['npm', 'pnpm', 'bun'],
      [[], ['--json'], ['--base', "topic's branch"]],
    )) {
      setEvent(name);
      (globalThis as typeof globalThis & { targetPackageManager?: string }).targetPackageManager =
        manager;
      const [old, now] = apis.map((api) => api.retryCommand(root, op, options));
      assert.equal(now, old);
      count++;
    }
    return count;
  }
  let cases = 0;
  try {
    for (const op of ['affected', 'classification', 'changed', 'mutation']) {
      const call = path + ' ' + op;
      const connected = 'check:' + op;
      const legacy = 'test:' + op;
      for (const api of apis) {
        assert.equal(api.callsOperation(call + path, op), true);
        assert.equal(api.callsOperation(call + 'suffix', op), false);
      }
      for (const scripts of [
        undefined,
        {},
        { [connected]: '' },
        { [connected]: 1, custom: call },
        { custom: call, [legacy]: call, [connected]: 'wrapper' },
        { custom: call, [legacy]: call },
        { '': call },
        { custom: call + path },
        { custom: 'echo ' + path + "'\t" + op },
        { custom: call + 'suffix' },
      ]) {
        if (scripts === undefined) rmSync(pkg, { force: true });
        else writeFileSync(pkg, JSON.stringify({ scripts }));
        cases += compareInvocations(op, legacy);
      }
    }
    const body = path + ' classification';
    setEvent(undefined);
    (globalThis as typeof globalThis & { targetPackageManager?: string }).targetPackageManager =
      'bun';
    writeFileSync(
      pkg,
      JSON.stringify({ scripts: { 'test:affected': body, 'test:classification': body } }),
    );
    for (const api of apis) {
      assert.equal(api.retryCommand(root, 'classification', []), 'bun run test:classification');
    }
  } finally {
    if (previous) Object.defineProperty(globalThis, 'targetPackageManager', previous);
    else
      delete (globalThis as typeof globalThis & { targetPackageManager?: string })
        .targetPackageManager;
    setEvent(event);
  }
  console.log(
    cases + ' retry commands agree across script priorities, managers, options and fallbacks.',
  );
}

async function jsonReaders(
  { temp, sources }: ProofContext,
  distribution: string,
  observe: typeof observation,
) {
  const root = join(temp, 'json-boundaries');
  mkdirSync(root);
  execFileSync('git', ['init', '-q', root]);
  const readers = await Promise.all(
    sources.map(async (directory) => ({
      config: (await import(join(directory, 'config.ts'))).readConfig,
      inspect: (await import(join(directory, 'inspect.ts'))).inspect,
    })),
  );
  const hook = 'plugins/setup-feedback-loop/hooks/commit-hook.mjs';
  const inputs = [
    '',
    '{',
    'null',
    'false',
    '0',
    '"text"',
    '[]',
    '{}',
    '{"scripts":[]}',
    '{"scripts":{"check":"run"}}',
    '{"tool_input":null}',
    '{"tool_input":{"command":0}}',
  ];
  for (const input of inputs) {
    writeFileSync(join(root, 'package.json'), input);
    writeFileSync(join(root, '.feedback-loop.json'), input);
    const seen = [];
    for (const { config, inspect } of readers) {
      seen.push([await observe(() => config(root)), await observe(() => inspect(root).scripts)]);
    }
    assert.deepEqual(seen[1], seen[0], input);
    const outcomes = [distribution, resolve(import.meta.dir, '..')].map((version) => {
      const result = spawnSync(process.execPath, [join(version, hook)], {
        cwd: root,
        input,
        encoding: 'utf8',
      });
      assert.ifError(result.error);
      return [result.status, result.stdout, result.stderr] as const;
    });
    assert.equal(outcomes[0]![0], 0);
    assert.equal(outcomes[0]![1], '');
    if (input === '{') assert.match(outcomes[0]![2], /package\.json/);
    assert.deepEqual(outcomes[1], outcomes[0], input);
  }
  console.log(inputs.length * 3 + ' config, package inspection and hook JSON observations match.');
}

async function recordKeyRoundTrip({ temp, sources }: ProofContext) {
  const root = join(temp, 'verified-key-roundtrip');
  mkdirSync(root);
  execFileSync('git', ['init', '-q', root]);
  const paths = ['ordinary', '__proto__', 'constructor'];
  for (const path of paths) writeFileSync(join(root, path), 'unchanged');
  const changes = { changed: paths, comparison: 'same', ancestorLockfiles: [] };
  for (const dir of sources) {
    const { openVerified } = await import(join(dir, 'verified.ts'));
    const record = join(root, '.feedback-loop-records', 'verified.json');
    rmSync(record, { force: true });
    openVerified(root, changes).save(paths);
    const saved = JSON.parse(readFileSync(record, 'utf8'));
    assert.deepEqual(Object.keys(saved.files), paths);
    assert.equal(saved.files.ordinary, saved.files['__proto__']);
    assert.deepEqual([...openVerified(root, changes).unchanged], ['ordinary', 'constructor']);
  }
  console.log(
    'Both versions persist the digest of a file named __proto__ but do not reuse it after reopening.',
  );
}

async function assuranceControl({ sources, expose, temp }: ProofContext) {
  for (const dir of sources) {
    const { reachByVitest } = await expose(dir, 'vitest.ts', ['reachByVitest']);
    for (const recorded of [false, true]) {
      const calls: unknown[] = [];
      const context = {
        config: { experimental: { recordDependencies: true } } as {
          experimental: { recordDependencies: boolean };
          related?: string[];
        },
        async getRelevantTestSpecifications() {
          const saved = this.config.experimental.recordDependencies;
          const control = this.config.related![0]!.endsWith('/runtime.mjs');
          calls.push([control, saved]);
          const hit = control ? !saved : saved === recorded;
          return hit ? [{ moduleId: 'a' }] : [];
        },
      };
      const reach = await reachByVitest(
        context,
        {
          root: temp,
          config: { assurance: [{ path: 'a' }] },
          quality: ['q'],
          changes: { outside: [] },
        },
        ['input'],
      );
      assert.deepEqual(calls, [
        [true, true],
        [false, false],
        [false, true],
        [true, false],
      ]);
      assert.equal(reach.reachesAssurance.has('input'), recorded);
    }
  }
  console.log(
    'The same assurance target is rejected for a graph-only hit and accepted for a recorded hit; both versions perform the control query in both cases.',
  );
}

async function changedDirectories({ sources, expose }: ProofContext, combinations: typeof product) {
  const [old, now] = await Promise.all([
    expose(sources[0], 'records.ts', ['changedDuringRun', 'changedInput']),
    expose(sources[1], 'records.ts', ['changedDuringRun']),
  ]);
  const files = ['a/b/left', 'a/b/right', 'a/c', '../outside/file'];
  const keys = [
    '.',
    '..',
    '/',
    'a',
    'a/b',
    'a/c',
    '../outside',
    'a/b/left',
    'a/.',
    'a/b/right',
    '../outside/file',
  ].flatMap((name) => [
    name,
    name + '\0list',
    name + '\0tree',
    name + '\0unknown',
    name + '\0tree\0extra',
  ]);
  let checked = 0;
  // insert, remove, edit, stable missing: each produces a different combination
  // of direct and listing updates. Repeat with the opposite encounter order.
  const rows = [
    [undefined, 'hash'],
    ['hash', undefined],
    ['old', 'new'],
    ['missing', 'missing'],
  ];
  for (const changes of combinations(rows, rows, rows, rows)) {
    for (const filesInOrder of [files, files.toReversed()]) {
      const before = new Map(),
        after = new Map();
      filesInOrder.forEach((name) => {
        const [was, next] = changes[files.indexOf(name)]!;
        if (was !== undefined) before.set(name, was);
        if (next !== undefined) after.set(name, next);
      });
      const reference = old.changedDuringRun(before, after);
      const matches = now.changedDuringRun(before, after);
      assert.deepEqual(
        keys.map(matches),
        keys.map((key) => old.changedInput(reference, key)),
      );
      checked += keys.length;
    }
  }
  const siblings = new Map(Array.from({ length: 128 }, (_, i) => ['a/b/c/file' + i, 'hash']));
  const counts = [old, now].map((api) => {
    const dirname = posix.dirname;
    let count = 0;
    posix.dirname = (path) => {
      count++;
      return dirname(path);
    };
    try {
      api.changedDuringRun(new Map(), siblings);
    } finally {
      posix.dirname = dirname;
    }
    return count;
  });
  assert.deepEqual(counts, [640, 132]);
  console.log('128 changed siblings require ' + counts.join(' versus ') + ' dirname calls.');
  console.log(checked + ' per-file, directory listing and recursive listing decisions match.');
}

async function placementRules(
  { sources }: ProofContext,
  observe: typeof observation,
  combinations: typeof product,
) {
  const versions = await Promise.all(sources.map((dir) => import(join(dir, 'installed.ts'))));
  const files = [
    'scripts/runtime.mjs',
    'scripts/record-modules.ts',
    'scripts/mutation-preload.ts',
    'references/improve-tests.md',
  ];
  let cases = 0;
  for (const [manager, runner, mutation] of combinations(
    ['bun', 'npm', 'pnpm'] as const,
    ['bun', 'vitest'] as const,
    [false, true],
  )) {
    const enabled = [true, runner === 'bun', runner === 'bun' && mutation, mutation];
    for (let mask = 0; mask < 16; mask++) {
      async function readPlan({
        installedFiles,
        packageManagerToken,
      }: typeof import('../src/installed.ts')) {
        const reads: string[] = [];
        const result = await observe(() => [
          ...installedFiles(
            (path) => {
              reads.push(path);
              if (mask & (1 << files.indexOf(path))) throw new Error('unreadable ' + path);
              return path + packageManagerToken.repeat(2);
            },
            manager,
            runner,
            mutation,
          ),
        ]);
        const expected = files.filter((_, index) => enabled[index]);
        const failed = expected.findIndex((path) => mask & (1 << files.indexOf(path)));
        assert.deepEqual(reads, failed < 0 ? expected : expected.slice(0, failed + 1));
        if (failed < 0) {
          const bodies = expected.map((path) => path + packageManagerToken.repeat(2));
          bodies[0] = files[0] + manager.repeat(2);
          assert(result.value);
          assert.deepEqual(
            result.value.map(([, body]) => body),
            bodies,
          );
        } else assert.equal(result.message, 'unreadable ' + expected[failed]);
        return [reads, result];
      }
      const outcomes = await Promise.all(versions.map(readPlan));
      assert.deepEqual(outcomes[1], outcomes[0]);
      cases++;
    }
  }
  console.log(cases + ' placement read traces, installed bytes and first errors match.');
}

async function instructionPlans({ sources, temp }: ProofContext, combinations: typeof product) {
  const root = join(temp, 'instructions');
  const nested = join(root, "owner's package");
  mkdirSync(nested, { recursive: true });
  execFileSync('git', ['init', '-q', root]);
  const planners = await Promise.all(sources.map((dir) => import(join(dir, 'agents.ts'))));
  let plans = 0;
  const fenced = '~~~text\n## 変更後の確認\n~~~\n';
  writeFileSync(join(root, 'CLAUDE.local.md'), 'private instructions');
  for (const [dir, agents, claude, check] of combinations(
    [root, nested],
    [undefined, '', 'previous', 'previous\r\n', fenced],
    [undefined, '', 'instructions', '~~~text\n@AGENTS.md\n~~~\n'],
    [undefined, 'custom --verify'],
  )) {
    for (const [name, value] of [
      ['AGENTS.md', agents],
      ['CLAUDE.md', claude],
    ] as const) {
      if (value !== undefined) writeFileSync(join(root, name), value);
      else rmSync(join(root, name), { force: true });
    }
    const recorded = planners.map(({ planAgentInstructions }) => {
      const logs: string[] = [];
      const log = console.log;
      console.log = (message) => logs.push(message);
      try {
        return { writes: [...planAgentInstructions(dir, 'npm', check)], logs };
      } finally {
        console.log = log;
      }
    });
    assert.deepEqual(recorded[1], recorded[0]);
    const writes = recorded[0]!.writes.map(([path]) => path.split('/').at(-1));
    if (agents === fenced) assert(!writes.includes('AGENTS.md'));
    if (claude === undefined) assert(!writes.includes('CLAUDE.md'));
    if (claude === '') assert(writes.includes('CLAUDE.md'));
    if (claude?.startsWith('~~~')) assert(!writes.includes('CLAUDE.md'));
    plans++;
  }
  console.log(
    plans +
      ' instruction placements match. Markers solely inside fenced examples suppress both real instructions.',
  );
}

export async function compareBoundaries(
  context: ProofContext,
  distribution: string,
  commitFixture: (root: string) => void,
  observe: typeof observation,
  combinations: typeof product,
) {
  warmDistributionSnapshot(context, distribution, commitFixture);
  snapshotHook(context, distribution, commitFixture);
  wrappedScript(context, distribution, commitFixture);
  await changedDirectories(context, combinations);
  await placementRules(context, observe, combinations);
  await instructionPlans(context, combinations);
  await jsonReaders(context, distribution, observe);
  await recordKeyRoundTrip(context);
  await assuranceControl(context);
  await retryDiagnostics(context, combinations);
  await directoryListings(context, observe, combinations);
  installRequests(context, distribution);
  await vitestResults(context, observe);
  await statPolicies(context);
  const [old, now] = await Promise.all(
    context.sources.map((dir, i) =>
      context.expose(dir, 'record-modules.ts', [i ? 'moduleLoader' : 'loaders', 'recordedPattern']),
    ),
  );
  assert(old && now);
  const endings = ['', 'js', 'ts', 'jsx', 'tsx', 'j', 's', 'JS', 'json', 'jsx\n'];
  let cases = 0;
  for (const [prefix, end, parent] of combinations(['', 'm', 'c', 'cm', 'mm'], endings, [
    'src',
    'node_modules',
    'not_node_modules',
  ])) {
    const file = '/project/' + parent + '/name.' + prefix + end;
    const oldValue = old.loaders.get(prefix + end);
    assert.equal(old.recordedPattern.test(file), now.recordedPattern.test(file));
    if (oldValue === undefined)
      assert.throws(() => now.moduleLoader(file), {
        message: 'No loader for recorded module: ' + file,
      });
    else assert.equal(now.moduleLoader(file), oldValue);
    cases++;
  }
  assert(now.recordedPattern.test('/project/src/name.mtsx'));
  assert.throws(() => now.moduleLoader('/project/src/name.mtsx'));
  console.log(cases + ' module filter and loader cases match, including matches with no loader.');
  const apis = await Promise.all(
    context.sources.map((dir) =>
      context.expose(dir, 'runtime.ts', ['batches'], '\ntry {\n  const [operation'),
    ),
  );
  const inputs = ['a', 'あ'.repeat(33333), 'é'.repeat(50000), 'b'.repeat(49999)];
  let batches = 0;
  for (const files of [[], ...combinations(inputs, inputs, inputs, inputs)]) {
    const [before, after] = apis.map((api) => Array.from(api.batches(files)));
    assert.deepEqual(after, before);
    assert(after);
    assert.deepEqual(after.flat(), files);
    batches++;
  }
  console.log(batches + ' changed-command argument batches match at UTF-8 byte boundaries.');
}
