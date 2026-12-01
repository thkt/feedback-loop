// Run with bun proofs/collection-timeout.ts. Only the temporary baseline is edited.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const base = '854785f1096de501e58a28faf1420dd173e89570';
const repo = resolve(import.meta.dir, '..');
const scratch = mkdtempSync(join(tmpdir(), 'collection-timeout-'));
try {
  const tree = join(scratch, 'baseline');
  mkdirSync(tree);
  const archive = execFileSync('git', ['archive', base], {
    cwd: repo,
    maxBuffer: 32 * 1024 * 1024,
  });
  execFileSync('tar', ['-xf', '-', '-C', tree], { input: archive });
  symlinkSync(join(repo, 'node_modules'), join(tree, 'node_modules'));
  const file = './tests/collection-interruption.test.ts';
  const source = readFileSync(join(tree, file), 'utf8');
  const delayed = source.replace(
    "console.error('COLLECT_DIAGNOSTIC');",
    "await new Promise(resolve => setTimeout(resolve, 5200));\n  console.error('COLLECT_DIAGNOSTIC');",
  );
  assert.notEqual(delayed, source);
  const label = 'Nodeの実行部が収集中';
  const end = delayed.indexOf('}, 20000);', delayed.indexOf("test('" + label));
  assert(end >= 0);
  const configuredBudget = delayed.slice(0, end) + delayed.slice(end).replace('}, 20000);', '});');
  for (const [name, body] of [
    ['20 s', delayed],
    ['configured', configuredBudget],
  ] as const) {
    writeFileSync(join(tree, file), body);
    const run = spawnSync(process.execPath, ['run', 'test:file', '-t', label, file], {
      cwd: tree,
      env: { ...process.env, TMPDIR: scratch },
      encoding: 'utf8',
      timeout: 90_000,
    });
    if (run.error) throw run.error;
    const output = run.stdout + run.stderr;
    console.log(name, output);
    if (name === '20 s') {
      assert.notEqual(run.status, 0);
      assert.match(output, /timed out after 20000ms/);
    } else {
      assert.equal(run.status, 0);
      assert.match(output, /1 pass/);
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
