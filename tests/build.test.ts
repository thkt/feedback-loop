import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import { join } from 'node:path';
import { generate, generateCommitHook } from '../scripts/build.ts';
import { recorderPath } from '../src/installed.ts';

test('bundleする生成物はminifyせず100行以上に保つ。生成物は導入先とこのrepoにcommitされ、minifyするとapply --updateと再生成のたびに差分がほぼ全行の書き換えになるため', async () => {
  const files = await generate();
  const bundled = [
    ['scripts/setup.mjs', files.get('scripts/setup.mjs')],
    ['scripts/runtime.mjs', files.get('scripts/runtime.mjs')],
    ['hooks/commit-hook.mjs', await generateCommitHook()],
  ] as const;
  for (const [path, body] of bundled) {
    expect(body, path).toBeString();
    expect(body?.split('\n').length, path).toBeGreaterThanOrEqual(100);
  }
});

test('導入先へ写した記録器は、Bunとnode:の組み込みのモジュールだけをimportし、npmのパッケージをimportしない', async () => {
  const body = await readFile(join(import.meta.dir, '..', recorderPath), 'utf8');
  const imported = new Bun.Transpiler({ loader: 'ts' })
    .scanImports(body)
    .map((entry) => entry.path);
  expect(imported).toContain('bun:test');
  expect(
    imported.filter(
      (path) => !path.startsWith('bun:') && !builtinModules.includes(path.replace(/^node:/, '')),
    ),
  ).toEqual([]);
});
