import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
const repo = resolve(import.meta.dir, '..');
const root = mkdtempSync(join(tmpdir(), 'grouped-build-'));
const path = (...parts: string[]) => join(root, ...parts);
const base = '854785f1096de501e58a28faf1420dd173e89570';
const skill = 'plugins/setup-feedback-loop/skills/setup-feedback-loop';
const input = 'references/improve-tests.md';
const mark = Buffer.from('\nSecond read.\n');
const script = path('scripts/build.ts');
function execute(args: string[], expected = 0) {
  const result = spawnSync(process.execPath, args, {
    cwd: root,
    timeout: 20000,
    maxBuffer: 32 * 1024 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.status, expected, result.stderr.toString());
  return { stdout: result.stdout, stderr: result.stderr };
}
async function update(setup: string, label: string, reuse = false) {
  const fixture = path('update-' + label);
  mkdirSync(fixture);
  execFileSync('git', ['init', '-q', fixture]);
  writeFileSync(join(fixture, 'package.json'), '{"packageManager":"bun@1.4.5"}');
  writeFileSync(
    join(fixture, '.feedback-loop.json'),
    '{"runner":"bun","testGlobs":["**/*.test.ts"],"mutation":false}',
  );
  const args = [setup, 'apply', '--update', '--repo', fixture];
  execute(args);
  const runtime = join(fixture, 'scripts/feedback-loop/runtime.mjs');
  const bytes = readFileSync(runtime);
  const replacement = join(fixture, 'scripts/feedback-loop/runtime.next');
  renameSync(runtime, replacement);
  execFileSync('mkfifo', [runtime]);
  // The FIFO reader sees the old bytes while a second open sees the newly installed file.
  const writer = Bun.spawn(
    [
      process.execPath,
      '-e',
      `const fs = require('node:fs');
const [fifo, replacement] = process.argv.slice(1);
const fd = fs.openSync(fifo, 'w');
fs.renameSync(replacement, fifo);
fs.writeFileSync(fd, 'old version without a header');
fs.closeSync(fd);`,
      runtime,
      replacement,
    ],
    { timeout: 25000 },
  );
  try {
    const result = execute(args, Number(reuse));
    assert.equal(await writer.exited, 0);
    assert.deepEqual(readFileSync(runtime), bytes);
    if (reuse) assert.match(result.stderr.toString(), /未コミットの変更または未追跡/);
    else {
      assert.match(result.stdout.toString(), /生成物は最新です/);
      assert.equal(result.stderr.length, 0);
    }
    console.log(label, 'update exit', Number(reuse));
  } finally {
    writer.kill();
    await writer.exited;
  }
}
try {
  const archive = execFileSync('git', ['archive', base], {
    cwd: repo,
    maxBuffer: 32 * 1024 * 1024,
  });
  execFileSync('tar', ['-xf', '-'], { cwd: root, input: archive });
  symlinkSync(join(repo, 'node_modules'), path('node_modules'), 'dir');
  const baseline = readFileSync(script, 'utf8'),
    current = readFileSync(join(repo, 'scripts/build.ts'), 'utf8');
  const call = 'check, await generate()';
  assert.equal(current.split(call).length, 3);
  const single = current
    .replace(
      '  const { stale, extra } =',
      '  const snapshot = await generate();\n  const { stale, extra } =',
    )
    .replaceAll(call, 'check, snapshot');
  const preload = path('edit-at-report.cjs'),
    caller = path('caller'),
    probe = path('diagnostics.ts'),
    locations = path('locations.ts');
  mkdirSync(caller);
  writeFileSync(
    preload,
    String.raw`
const fs = require('node:fs');
const log = console.error;
console.error = (...args) => {
  log(...args);
  if (args[0] === '生成: references/improve-tests.md') {
    fs.appendFileSync('references/improve-tests.md', '\nSecond read.\n');
  }
};
`,
  );
  writeFileSync(
    probe,
    String.raw`
import { generate, generateCommitHook } from './scripts/build.ts';
import assert from 'node:assert/strict';
process.chdir(process.argv[2]);
const cwd = process.cwd();
try { await (process.argv[3] === 'commit-hook' ? generateCommitHook() : generate()); }
catch (error) {
  assert(error instanceof AggregateError);
  assert(error.errors.length > 0);

  assert.equal(process.cwd(), cwd);
  console.log(JSON.stringify([error.name, error.message, error.errors.map(e => [e.constructor.name, e.message, e.position, e.code, e.specifier, e.level, e.notes])]));
  process.exit(0);
}
process.exit(2);
`,
  );
  writeFileSync(
    locations,
    String.raw`
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {generateCommitHook} from './scripts/build.ts';
const root = import.meta.dir;
const outputs = [];
for (const cwd of [root, join(root, 'caller')]) {
  process.chdir(cwd);
  const {outputs: [raw]} = await Bun.build({entrypoints: [join(root, 'src/commit-hook.ts')],
    target: 'node', root, tsconfig: join(root, 'tsconfig.json')});
  const bundle = await generateCommitHook();
  const module = await import('data:text/javascript;base64,' + Buffer.from(bundle).toString('base64'));
  assert.equal(module.text, ['first', '// src/commit-hook.ts', 'end'].join(String.fromCharCode(10)));
  outputs.push([await raw.text(), bundle]);
}
assert.notEqual(outputs[0][0], outputs[1][0]);
assert.equal(outputs[0][1], outputs[1][1]);
`,
  );
  const text = readFileSync(path(input)),
    expected = readFileSync(path(skill, input));
  const diagnostics: Buffer[][] = [],
    walks: { stdout: Buffer; stderr: Buffer }[][] = [],
    observations = [];
  for (const [name, code] of [
    ['baseline', baseline],
    ['grouped', current],
    ['single snapshot', single],
  ] as const) {
    if (name === 'grouped') {
      for (const dir of ['src', 'references'])
        cpSync(join(repo, dir), path(dir), { recursive: true });
      const manifest = 'plugins/setup-feedback-loop/.claude-plugin/plugin.json';
      copyFileSync(join(repo, manifest), path(manifest));
    }
    writeFileSync(script, code);
    if (name === 'grouped') {
      const entry = path('src/commit-hook.ts'),
        saved = readFileSync(entry);
      try {
        writeFileSync(entry, 'export const text = `first\n// src/commit-hook.ts\nend`;');
        execute([locations]);
      } finally {
        writeFileSync(entry, saved);
      }
    }
    if (name !== 'single snapshot') {
      const observed = [];
      for (const entry of ['commit-hook', 'setup', 'runtime']) {
        const target = path('src', entry + '.ts'),
          source = readFileSync(target);
        try {
          for (const broken of ['const = ;', "import './does-not-exist.ts'"]) {
            writeFileSync(target, broken);
            observed.push(execute([probe, caller, entry]).stdout);
          }
        } finally {
          writeFileSync(target, source);
        }
      }
      diagnostics.push(observed);
    }
    execute([script]);
    const installed = path('scripts/feedback-loop/improve-tests.md'),
      bundled = path(skill, input);
    if (name !== 'single snapshot') {
      const original = readFileSync(path(input)),
        marker = Buffer.from('�');
      try {
        writeFileSync(path(input), Buffer.concat([original, marker]));
        execute([script]);
        const bytes = readFileSync(bundled);
        assert.deepEqual(readFileSync(installed), bytes);
        assert.deepEqual(bytes.subarray(-marker.length), marker);
        writeFileSync(
          installed,
          Buffer.concat([bytes.subarray(0, -marker.length), Buffer.from([255])]),
        );
        assert.notDeepEqual(readFileSync(installed), bytes);
        execute([script, '--check']);
      } finally {
        writeFileSync(path(input), original);
        execute([script]);
      }
      console.log(name, 'accepts unequal installed bytes that decode to the same text');
      const setup = path(skill, 'scripts/setup.mjs');
      await update(setup, name);
      if (name === 'grouped') {
        const target = path('src/setup.ts'),
          source = readFileSync(target, 'utf8'),
          needle = 'changedPlacements(root, generated)';
        assert.equal(source.split(needle).length, 3);
        const snapshot = source
          .replaceAll(needle, 'placed')
          .replace(
            '  const newer = Array.from(',
            '  const placed = [...' + needle + '];\n  const newer = Array.from(',
          );
        try {
          writeFileSync(target, snapshot);
          execute([script]);
          await update(setup, 'one-read', true);
        } finally {
          writeFileSync(target, source);
          execute([script]);
        }
      }
      const orphan = path(skill, 'references/walk-probe'),
        extra = path(skill, 'scripts/walk-probe'),
        target = join(caller, 'keep'),
        link = join(orphan, 'dir-link');
      mkdirSync(orphan);
      writeFileSync(extra, 'keep');
      writeFileSync(target, 'untouched');
      symlinkSync(caller, link, 'dir');
      const outputs = [];
      for (const args of [['--check'], []]) {
        const output = execute([script, ...args], 1);
        assert.equal(readFileSync(extra, 'utf8'), 'keep');
        assert.equal(readFileSync(target, 'utf8'), 'untouched');
        assert.equal(existsSync(link) && lstatSync(link).isSymbolicLink(), Boolean(args.length));
        assert(output.stderr.includes('scripts/walk-probe'));
        assert.equal(
          output.stderr.includes('references/walk-probe/dir-link'),
          Boolean(args.length),
        );
        outputs.push(output);
      }
      walks.push(outputs);
      rmSync(orphan, { recursive: true });
      rmSync(extra);
      rmSync(target);
    }
    writeFileSync(path(input), text);
    rmSync(bundled);
    rmSync(installed);
    const output = execute(['--preload', preload, script]);
    assert.deepEqual(readFileSync(path(input)), Buffer.concat([text, mark]));
    assert.deepEqual(readFileSync(bundled), expected);
    const observed = readFileSync(installed);
    assert.deepEqual(
      observed,
      name === 'single snapshot' ? expected : Buffer.concat([expected, mark]),
    );
    observations.push({ ...output, observed });
    console.log(name, 'installed', observed.equals(expected) ? 'first read' : 'second read');
  }
  assert.deepEqual(observations[0], observations[1]);
  assert.deepEqual(walks[0], walks[1]);
  console.log('Extra scripts, symlinks and orphan references match in check and repair modes.');
  assert.deepEqual(diagnostics[0], diagnostics[1]);
  console.log('Syntax and resolution failures have identical native diagnostics.');
} finally {
  rmSync(root, { recursive: true, force: true });
}
