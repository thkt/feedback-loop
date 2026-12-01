import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const root = resolve(import.meta.dir, '..');
const base = '854785f1096de501e58a28faf1420dd173e89570';
const entry = 'scripts/feedback-loop/runtime.mjs';
const scripts = ['scripts/build.ts', 'scripts/lint/fallow.ts'];
const git = (args: string[], cwd = root) =>
  execFileSync('git', args, { cwd, maxBuffer: 32 * 1024 * 1024 });
function rows(bytes: Buffer) {
  const lines = bytes.toString().split(/\r\n|\r|\n/);
  if (lines.at(-1) === '') lines.pop();
  return lines;
}
const files = [
  ...readdirSync(join(root, 'src'))
    .filter((p) => p.endsWith('.ts'))
    .map((p) => 'src/' + p),
  ...scripts,
];
const minima = new Map(files.map((path) => [path, rows(readFileSync(join(root, path))).length]));
const sum = (values: Iterable<number>) => Array.from(values).reduce((a, b) => a + b, 0);
const lengths = new Map<string, number>();
function inspect(revision: string, update = false) {
  let size = 0;
  let runtime: string | undefined;
  for (const row of rows(git(['ls-tree', '-r', revision, '--', 'src', ...scripts, entry]))) {
    const [meta, path] = row.split('\t');
    assert(meta && path);
    const blob = meta.split(' ').at(-1);
    assert(blob);
    if (path === entry) runtime = blob;
    else if (/^src\/[^/]+\.ts$/.test(path) || scripts.includes(path)) {
      const length = lengths.get(blob) ?? rows(git(['cat-file', 'blob', blob])).length;
      lengths.set(blob, length);
      size += length;
      const minimum = minima.get(path);
      if (update && minimum !== undefined) minima.set(path, Math.min(minimum, length));
    }
  }
  return { size, runtime };
}
const { size: baseline, runtime: reference } = inspect(base);
assert(baseline === 5702 && reference);
console.log(
  `Baseline ${baseline}, candidate ${sum(minima.values())}, half-size target ${baseline / 2}`,
);
const candidates = new Map<string, { revision: string; size: number }[]>();
for (const revision of rows(git(['rev-list', base]))) {
  const { size, runtime } = inspect(revision, true);
  if (runtime && size > 0 && size <= baseline / 2) {
    const versions = candidates.get(runtime) ?? [];
    versions.push({ revision, size });
    candidates.set(runtime, versions);
  }
}
console.log(
  `Keeping all ${minima.size} current paths and picking the smallest existing blob at each path from any baseline ancestor or the candidate takes ${sum(minima.values())} lines even without compatibility constraints.`,
);
const temp = mkdtempSync(join(tmpdir(), 'half-size-'));
try {
  const repo = join(temp, 'fixture');
  mkdirSync(repo);
  git(['init', '-q'], repo);
  writeFileSync(join(repo, 'package.json'), '{}');
  writeFileSync(
    join(repo, '.feedback-loop.json'),
    JSON.stringify({ runner: 'bun', base: 'HEAD', testGlobs: ['**/*.test.ts'] }),
  );
  git(['add', '.'], repo);
  git(
    ['-c', 'user.name=Proof', '-c', 'user.email=proof@localhost', 'commit', '-qm', 'fixture'],
    repo,
  );
  const target = join(repo, entry);
  mkdirSync(dirname(target), { recursive: true });
  git(['config', 'core.excludesFile', join(temp, 'excludes')], repo);
  writeFileSync(join(temp, 'excludes'), '/scripts/feedback-loop/\n');
  function observe(blob: string) {
    writeFileSync(target, git(['cat-file', 'blob', blob]));
    const result = spawnSync(process.execPath, [target, 'mutation', '--check-changes'], {
      cwd: repo,
      timeout: 30000,
    });
    assert.ifError(result.error);
    assert(result.status !== null);
    return { code: result.status, stdout: result.stdout, stderr: result.stderr };
  }
  const expected = observe(reference);
  assert.equal(expected.code, 0);
  const failures = new Map<number, number>();
  const diagnostics = new Set<string>();
  const matches = [];
  for (const [blob, versions] of candidates) {
    const actual = observe(blob);
    if (
      actual.code === expected.code &&
      actual.stdout.equals(expected.stdout) &&
      actual.stderr.equals(expected.stderr)
    )
      matches.push(...versions);
    else {
      failures.set(actual.code, (failures.get(actual.code) ?? 0) + versions.length);
      diagnostics.add(actual.stderr.toString().trim());
    }
  }
  console.log(
    `${sum([...candidates.values()].map((v) => v.length))} half-size revisions, ${candidates.size} distinct installed runtimes; reference exit ${expected.code}`,
  );
  console.log(
    'Distinguished by this command, by exit code: {' +
      [...failures].map(([k, v]) => k + ': ' + v).join(', ') +
      '}',
  );
  for (const message of [...diagnostics].sort()) console.log(message);
  for (const { revision, size } of matches)
    console.log(`Needs additional comparison: ${revision} (${size} lines)`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
