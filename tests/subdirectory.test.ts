import { expectPartialQuality } from './support/quality-records.ts';
import { expectOutputToContain, expectOutputNotToContain } from './support/command-output.ts';
import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mutatorVersion } from './support/rein-skill.ts';
import { isRecord } from './support/json.ts';
import {
  cliClassification,
  cliConfig,
  cliFiles,
  fixture,
  runSetup as run,
  setup,
  snapshot,
} from './support/rein-batch.ts';
import type { Fixture } from './support/rein-batch.ts';
import { baseEnv, commitFixture, git } from './support/runner-affected.ts';
import { vitestConfig, vitestHeader, vitestModules } from './support/vitest.ts';
import { expectFailure, expectSuccess } from './support/command-exit.ts';

// Gitのルートにはscriptsのないpackage.jsonだけがあり、導入先のpackageはworkspace/にある。
function nested(files: Record<string, string>, directory = 'workspace') {
  return {
    'package.json': '{"private":true}\n',
    'CLAUDE.md': '# Claude\n',
    'eslint.config.js': 'export default [];\n',
    '.github/workflows/ci.yml': 'name: CI\n',
    'other/file.txt': 'outside\n',
    ...Object.fromEntries(
      Object.entries(files).map(([path, body]) => [`${directory}/${path}`, body]),
    ),
  };
}

function inWorkspace(f: Fixture, directory = 'workspace'): Fixture {
  return { ...f, repo: join(f.repo, directory) };
}

function apply(f: Fixture, manager: string, directory = 'workspace') {
  const result = run(f, [
    setup,
    'apply',
    '--repo',
    join(f.repo, directory),
    '--feedback-command',
    `${manager} run check:affected`,
  ]);
  expect(result.code, result.output).toBe(0);
}

function configuredWorkspace(f: Fixture, manager: string, directory = 'workspace') {
  apply(f, manager, directory);
  commitFixture(f.repo, 'configured');
  return inWorkspace(f, directory);
}

test('inspectはGitのルートより下のpackageを調べ、設定ファイルとCI定義をGitのルートからも返す', async () => {
  await fixture(nested(cliFiles), async (f) => {
    const before = await snapshot(f.repo);
    const result = expectSuccess(run(f, [setup, 'inspect', '--repo', join(f.repo, 'workspace')]));
    const report: unknown = JSON.parse(result.stdout);
    assert(isRecord(report) && Array.isArray(report.configFiles));
    expect(report).toMatchObject({
      packageManager: 'bun',
      scripts: { check: 'bun test test' },
    });
    expect(report.configFiles).toContain('../.github/workflows/ci.yml');
    expect(report.configFiles).toContain('../eslint.config.js');
    expect(report.configFiles).toContain('.rein.json');
    expect(await snapshot(f.repo)).toEqual(before);
  });
});

test('applyは補助ファイルをpackageのディレクトリへ、エージェントの指示をGitのルートへ置く', async () => {
  await fixture(nested(cliFiles), async (f) => {
    const rootPackage = await readFile(join(f.repo, 'package.json'), 'utf8');
    apply(f, 'bun');
    expect(existsSync(join(f.repo, 'workspace/scripts/rein/runtime.mjs'))).toBe(true);
    expect(existsSync(join(f.repo, 'scripts'))).toBe(false);
    expect(await readFile(join(f.repo, 'package.json'), 'utf8')).toBe(rootPackage);
    expect(
      JSON.parse(await readFile(join(f.repo, 'workspace/package.json'), 'utf8')),
    ).toMatchObject({
      scripts: { 'check:feedback': 'bun run check:affected' },
    });
    expect(await readFile(join(f.repo, 'AGENTS.md'), 'utf8')).toBe(
      '## 変更後の確認\n\n`workspace/`のコードやテストを変更したら、commitする前と、作業を終える前に`cd workspace && bun run check:feedback`を実行する。失敗したら診断を読んで直し、成功するまで再実行する。assuranceのテストや、影響を判断できない変更では`cd workspace && bun run check`も実行する。`check:feedback`の成功を全体checkの成功として報告しない。\n',
    );
    expect(await readFile(join(f.repo, 'CLAUDE.md'), 'utf8')).toBe('@AGENTS.md\n# Claude\n');
    expect(existsSync(join(f.repo, 'workspace/AGENTS.md'))).toBe(false);
    const installed = await snapshot(f.repo);
    apply(f, 'bun');
    expect(await snapshot(f.repo)).toEqual(installed);
  });
});

test('空白と引用符を含むディレクトリは、節のcdで引用する', async () => {
  const directory = "web app's";
  await fixture(nested(cliFiles, directory), async (f) => {
    apply(f, 'bun', directory);
    const agents = await readFile(join(f.repo, 'AGENTS.md'), 'utf8');
    expect(agents).toContain("`web app's/`のコードやテストを変更したら");
    expect(agents).toContain("`cd 'web app'\\''s' && bun run check:feedback`");
  });
});

test('packageのディレクトリの中の変更で関連qualityを選び、外だけの変更は変更なしと扱う', async () => {
  await fixture(nested(cliFiles), async (f) => {
    const workspace = configuredWorkspace(f, 'bun');
    const classified = expectSuccess(run(workspace, ['run', 'check:classification', '--json']));
    expect(JSON.parse(classified.stdout)).toEqual(cliClassification);
    await writeFile(join(f.repo, 'other/file.txt'), 'changed outside\n');
    const outside = expectFailure(run(workspace, ['run', 'check:affected']));
    expect(outside.output).toContain('変更なし: テストを実行しません');
    await writeFile(join(f.repo, 'workspace/src/input.ts'), 'export const value = 2;\n');
    const first = expectSuccess(run(workspace, ['run', 'check:affected']));
    expect(first.output).toContain('quality選択: 2');
    expect(first.output).not.toContain('ASSURANCE_RAN');
    await writeFile(join(f.repo, 'workspace/src/input.ts'), 'export const value = 1.5;\n');
    const related = expectSuccess(run(workspace, ['run', 'check:affected']));
    expectPartialQuality(related, 1, ['QUALITY_A'], ['QUALITY_B']);
    expect(existsSync(join(f.repo, 'workspace/.rein-records/records.json'))).toBe(true);
    expect(existsSync(join(f.repo, '.rein-records'))).toBe(false);
  });
});

test('Bunは、packageの外の変更が同じブランチにあっても、中の変更が壊し方の記録ファイルだけなら、依存記録がなくてもテストを実行しない', async () => {
  await fixture(nested(cliFiles), async (f) => {
    const workspace = configuredWorkspace(f, 'bun');
    await writeFile(join(f.repo, 'other/file.txt'), 'changed outside\n');
    await writeFile(
      join(f.repo, 'workspace/mutator.accepted.json'),
      JSON.stringify({ k1x2y3: { reason: '理由' } }),
    );
    const result = expectSuccess(run(workspace, ['run', 'check:affected']));
    expect(result.output).toContain(
      '変更なし: 壊し方の記録ファイルの変更だけのため、テストを実行していません',
    );
    expectOutputNotToContain(result, 'quality全件の理由:', 'QUALITY_A', 'QUALITY_B');
  });
});

test('gitのdiff.relativeが有効でも、packageのディレクトリの中の変更を数える', async () => {
  await fixture(nested(cliFiles), async (f) => {
    configuredWorkspace(f, 'bun');
    git(f.repo, 'config', 'diff.relative', 'true');
    await writeFile(join(f.repo, 'workspace/src/input.ts'), 'export const value = 2;\n');
    const result = expectSuccess(run(inWorkspace(f), ['run', 'check:affected']));
    expectOutputToContain(result, 'QUALITY_A', 'quality選択: 2');
  });
});

test('apply --updateはpackageのディレクトリの生成物をgitの状態で判定して置き換える', async () => {
  await fixture(nested(cliFiles), async (f) => {
    apply(f, 'bun');
    const runtime = join(f.repo, 'workspace/scripts/rein/runtime.mjs');
    const current = await readFile(runtime, 'utf8');
    await appendFile(runtime, '// older version\n');
    const update = [setup, 'apply', '--update', '--repo', join(f.repo, 'workspace')];
    const uncommitted = expectFailure(run(f, update));
    expect(uncommitted.output).toContain('scripts/rein/runtime.mjs');
    commitFixture(f.repo, 'installed from an older version');
    expectSuccess(run(f, update));
    expect(await readFile(runtime, 'utf8')).toBe(current);
  });
});

function vitestFiles(packageManager: string | undefined, testB: string) {
  return {
    ...cliFiles,
    'package.json': JSON.stringify({
      private: true,
      type: 'module',
      packageManager,
      scripts: { check: 'vitest run' },
      devDependencies: { '@mizchi/mutator': mutatorVersion },
    }),
    '.rein.json': JSON.stringify(vitestConfig(cliConfig)),
    '.gitignore': 'node_modules\n',
    'test/a.test.ts': `${vitestHeader}import { value } from '../src/input.ts';\ntest('a', () => { console.log('QUALITY_A'); expect(value).toBeLessThan(3); });\n`,
    'test/b.test.ts': testB,
    'test/assurance.test.ts': `${vitestHeader}test('cleanup', () => { console.log('ASSURANCE_RAN'); expect(1).toBe(1); });\n`,
  };
}

function npmAffected(f: Fixture) {
  const result = spawnSync('npm', ['run', 'check:affected'], {
    cwd: join(f.repo, 'workspace'),
    encoding: 'utf8',
    timeout: 60000,
    env: baseEnv(f),
  });
  return { code: result.status, output: result.stdout + result.stderr };
}

test('Vitestはpackageの外の変更を、importでつながるテストにだけ反映する', async () => {
  const files = vitestFiles(
    'npm@11.0.0',
    `${vitestHeader}import { shared } from '../../shared/util.ts';\ntest('b', () => { console.log('QUALITY_B'); expect(shared).toBeLessThan(3); });\n`,
  );
  await fixture({ ...nested(files), 'shared/util.ts': 'export const shared = 1;\n' }, async (f) => {
    await symlink(vitestModules, join(f.repo, 'workspace/node_modules'));
    configuredWorkspace(f, 'npm');
    expect(await readFile(join(f.repo, 'AGENTS.md'), 'utf8')).toContain(
      '`cd workspace && npm run check:feedback`',
    );

    await writeFile(join(f.repo, 'other/file.txt'), 'changed outside\n');
    const unrelated = expectFailure(npmAffected(f));
    expect(unrelated.output).toContain('変更なし: テストを実行しません');

    await writeFile(join(f.repo, 'shared/util.ts'), 'export const shared = 2;\n');
    const outsideOnly = expectSuccess(npmAffected(f));
    expectPartialQuality(outsideOnly, 1, ['QUALITY_B'], ['QUALITY_A']);

    await writeFile(join(f.repo, 'workspace/src/input.ts'), 'export const value = 2;\n');
    const both = expectSuccess(npmAffected(f));
    expectOutputToContain(both, 'QUALITY_A', 'QUALITY_B');
    expectOutputNotToContain(both, 'ASSURANCE_RAN', 'quality全件の理由:');

    // 外の共有コードが壊れたら、中の変更と同時でも失敗として返す。
    await writeFile(join(f.repo, 'shared/util.ts'), 'export const shared = 3;\n');
    const broken = expectFailure(npmAffected(f));
    expect(broken.output).toContain('QUALITY_B');

    await writeFile(join(f.repo, 'shared/util.ts'), 'export const shared = 1;\n');
    const insideOnly = expectSuccess(npmAffected(f));
    expectPartialQuality(insideOnly, 1, ['QUALITY_A'], ['QUALITY_B']);

    // 外の共有コードを削除しても、importしているテストを選んで失敗として返す。
    await rm(join(f.repo, 'shared/util.ts'));
    const deleted = expectFailure(npmAffected(f));
    expect(deleted.output).toContain('test/b.test.ts');
    expect(deleted.output).not.toContain('quality全件の理由:');
  });
}, 180000);

test('Vitestはpackageの外の変更がqualityに届いても、記録の無いqualityが無ければ、どのテストにも届かない未追跡のファイルの扱い方を案内する', async () => {
  const files = vitestFiles(
    'npm@11.0.0',
    `${vitestHeader}import { shared } from '../../shared/util.ts';\ntest('b', () => { console.log('QUALITY_B'); expect(shared).toBeLessThan(3); });\n`,
  );
  await fixture({ ...nested(files), 'shared/util.ts': 'export const shared = 1;\n' }, async (f) => {
    await symlink(vitestModules, join(f.repo, 'workspace/node_modules'));
    configuredWorkspace(f, 'npm');
    await writeFile(join(f.repo, 'shared/util.ts'), 'export const shared = 2;\n');
    await writeFile(join(f.repo, 'workspace/debug.har'), '{}\n');
    const result = expectSuccess(npmAffected(f));
    const lines = result.output.split('\n');
    const reason = 'quality全件の理由: 未追跡: debug.har';
    expect(lines, result.output).toContain(reason);
    expect(lines[lines.indexOf(reason) + 1]).toBe(
      '未追跡のファイルがどのテストにも届きません。テストが読まないファイルなら.gitignoreかignoredChangesに、テストが読むファイルならdependenciesに足してください',
    );
  });
}, 180000);

// lockfileをGitのルートに置き、packageの側にはpackageManagerもlockfileも置かないworkspace構成。
const unmanagedPackage = JSON.stringify({
  private: true,
  type: 'module',
  scripts: { check: 'bun test test', 'lint:fix': 'echo explicit-fix' },
  devDependencies: { '@mizchi/mutator': mutatorVersion },
});

function inspected(f: Fixture, directory = 'workspace') {
  const result = expectSuccess(run(f, [setup, 'inspect', '--repo', join(f.repo, directory)]));
  const value: unknown = JSON.parse(result.stdout);
  assert(isRecord(value));
  return value;
}

test('packageにlockfileもpackageManagerもなければ、祖先のいちばん近いlockfileからpackage managerを判定する', async () => {
  const files = { ...cliFiles, 'package.json': unmanagedPackage };
  await fixture({ ...nested(files), 'bun.lock': '{}\n' }, async (f) => {
    // 祖先で判定したときは、判定に使ったlockfileを返す。
    expect(inspected(f)).toMatchObject({
      packageManager: 'bun',
      packageManagerFrom: ['../bun.lock'],
      diagnostics: [],
    });
    // packageのpackage.jsonを変えずに導入できる。
    apply(f, 'bun');
    expect(await readFile(join(f.repo, 'workspace/package.json'), 'utf8')).not.toContain(
      'packageManager',
    );
  });
  // Gitのルートより近い祖先にlockfileがあれば、近い方を使う。
  await fixture(
    {
      ...nested(files, 'apps/web'),
      'bun.lock': '{}\n',
      'apps/pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
    },
    async (f) => {
      const result = inspected(f, 'apps/web');
      expect(result).toMatchObject({
        packageManager: 'pnpm',
        packageManagerFrom: ['../pnpm-lock.yaml'],
        diagnostics: [],
      });
      // 判定に使ったlockfileは、Gitのルートより近い祖先にあっても返す。
      expect(result.configFiles).toContain('../pnpm-lock.yaml');
    },
  );
  // packageにruntimeの指定がなければ、判定に使った祖先のpackageManagerを返す。
  await fixture(
    {
      ...nested(files),
      'package.json': '{"private":true,"packageManager":"pnpm@9.12.0"}\n',
      'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
    },
    async (f) => {
      expect(inspected(f)).toMatchObject({ packageManager: 'pnpm', runtime: 'pnpm@9.12.0' });
    },
  );
});

test('祖先のlockfileの指定が競合すれば、競合する指定を診断に表示して判定しない', async () => {
  const files = { ...cliFiles, 'package.json': unmanagedPackage };
  await fixture(
    { ...nested(files), 'pnpm-lock.yaml': "lockfileVersion: '9.0'\n", 'package-lock.json': '{}\n' },
    async (f) => {
      expect(inspected(f)).toMatchObject({
        packageManager: null,
        diagnostics: ['package managerの指定が競合しています: npm, pnpm（..で判定）'],
      });
    },
  );
  // 祖先のpackage.jsonのpackageManagerも、同じディレクトリのlockfileと突き合わせる。
  await fixture(
    {
      ...nested(files),
      'package.json': '{"private":true,"packageManager":"npm@11.0.0"}\n',
      'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
    },
    async (f) => {
      expect(inspected(f)).toMatchObject({
        packageManager: null,
        diagnostics: ['package managerの指定が競合しています: npm, pnpm（..で判定）'],
      });
    },
  );
  // 祖先のpackageManagerから名前を読めなければ、lockfileだけで決めずに診断する。
  await fixture(
    {
      ...nested(files),
      'package.json': '{"private":true,"packageManager":"@9.0.0"}\n',
      'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
    },
    async (f) => {
      expect(inspected(f)).toMatchObject({
        packageManager: null,
        diagnostics: [
          '../package.jsonのpackageManagerの値「@9.0.0」からpackage managerを読み取れません',
        ],
      });
    },
  );
});

test('packageにpackageManagerかlockfileがあれば、祖先のlockfileを判定に使わない', async () => {
  // cliFilesのpackage.jsonはpackageManagerにbunを指定している。
  await fixture(
    { ...nested(cliFiles), 'pnpm-lock.yaml': "lockfileVersion: '9.0'\n" },
    async (f) => {
      expect(inspected(f)).toMatchObject({
        packageManager: 'bun',
        packageManagerFrom: null,
        diagnostics: [],
      });
    },
  );
  await fixture(
    {
      ...nested({ ...cliFiles, 'package.json': unmanagedPackage, 'package-lock.json': '{}\n' }),
      'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
    },
    async (f) => {
      expect(inspected(f)).toMatchObject({ packageManager: 'npm', diagnostics: [] });
    },
  );
});

test('Bunは祖先のlockfileの変更で全qualityを実行し、lockfileの内容が違う時点の依存記録を使わない', async () => {
  await fixture({ ...nested(cliFiles), 'bun.lock': '{}\n' }, async (f) => {
    const workspace = configuredWorkspace(f, 'bun');
    await writeFile(join(f.repo, 'workspace/src/input.ts'), 'export const value = 2;\n');
    expect(run(workspace, ['run', 'check:affected']).code).toBe(0);
    await writeFile(join(f.repo, 'workspace/src/input.ts'), 'export const value = 1;\n');

    // packageのpackage.jsonがpackageManagerを指定していても、使うlockfileは祖先にある。
    await writeFile(join(f.repo, 'bun.lock'), '{"changed":true}\n');
    const changed = expectSuccess(run(workspace, ['run', 'check:affected']));
    expectOutputToContain(changed, 'quality全件の理由: 全件の入力: ../bun.lock', 'quality選択: 2');

    // lockfileを戻すと差分には出ない。記録した時点とlockfileの内容が違うため、記録を使わない。
    await writeFile(join(f.repo, 'bun.lock'), '{}\n');
    await writeFile(join(f.repo, 'workspace/src/input.ts'), 'export const value = 2;\n');
    const restored = expectSuccess(run(workspace, ['run', 'check:affected']));
    expect(restored.output).toContain('依存記録が古いため採用しません');
  });
});

test('Gitのルートより近い祖先のlockfileの変更と削除でも、全qualityを実行する', async () => {
  await fixture({ ...nested(cliFiles, 'apps/web'), 'apps/bun.lock': '{}\n' }, async (f) => {
    const workspace = configuredWorkspace(f, 'bun', 'apps/web');
    await writeFile(join(f.repo, 'apps/bun.lock'), '{"changed":true}\n');
    const changed = expectSuccess(run(workspace, ['run', 'check:affected']));
    expect(changed.output).toContain('quality全件の理由: 全件の入力: ../bun.lock');

    await rm(join(f.repo, 'apps/bun.lock'));
    const deleted = expectSuccess(run(workspace, ['run', 'check:affected']));
    expect(deleted.output).toContain('quality全件の理由: 全件の入力: ../bun.lock');
  });
});

test('未追跡の祖先のlockfileでも全qualityを実行し、いちばん近いlockfileより遠い祖先のlockfileは外の変更として扱う', async () => {
  // cliFilesのpackage.jsonはpackageManagerにbunを指定している。
  await fixture(nested(cliFiles), async (f) => {
    configuredWorkspace(f, 'bun');
    // workspaceのルートに、はじめてlockfileができた。git addする前である。
    await writeFile(join(f.repo, 'bun.lock'), '{}\n');
    const result = expectSuccess(run(inWorkspace(f), ['run', 'check:affected']));
    expect(result.output).toContain('quality全件の理由: 全件の入力: ../bun.lock');
  });
  await fixture(
    { ...nested(cliFiles, 'apps/web'), 'apps/bun.lock': '{}\n', 'bun.lock': '{}\n' },
    async (f) => {
      configuredWorkspace(f, 'bun', 'apps/web');
      // apps/webが使うのはapps/bun.lockである。Gitのルートのlockfileは別のworkspaceのものである。
      await writeFile(join(f.repo, 'bun.lock'), '{"changed":true}\n');
      const result = expectFailure(run(inWorkspace(f, 'apps/web'), ['run', 'check:affected']));
      expect(result.output).toContain('変更なし: テストを実行しません');
    },
  );
});

test('導入時に判定したpackage managerと違うlockfileが祖先にあっても、その変更は外の変更として扱う', async () => {
  // cliFilesのpackage.jsonはpackageManagerにbunを指定している。祖先のpnpm-lock.yamlは、このpackageのlockfileではない。
  await fixture(
    { ...nested(cliFiles), 'pnpm-lock.yaml': "lockfileVersion: '9.0'\n" },
    async (f) => {
      configuredWorkspace(f, 'bun');
      await writeFile(join(f.repo, 'pnpm-lock.yaml'), "lockfileVersion: '9.1'\n");
      const result = expectFailure(run(inWorkspace(f), ['run', 'check:affected']));
      expect(result.output).toContain('変更なし: テストを実行しません');
    },
  );
});

test('worktreeでも、祖先のlockfileから判定し、その変更で全qualityを実行する', async () => {
  const files = { ...cliFiles, 'package.json': unmanagedPackage };
  await fixture({ ...nested(files), 'bun.lock': '{}\n' }, async (f) => {
    configuredWorkspace(f, 'bun');
    // worktreeでは、.gitはディレクトリではなくファイルである。
    const tree = join(f.repo, '..', 'tree');
    git(f.repo, 'worktree', 'add', '-q', '-b', 'tree', tree);
    const linked = { ...f, repo: tree };
    expect(inspected(linked)).toMatchObject({ packageManager: 'bun', diagnostics: [] });
    await writeFile(join(tree, 'bun.lock'), '{"changed":true}\n');
    const result = expectSuccess(run(inWorkspace(linked), ['run', 'check:affected']));
    expect(result.output).toContain('quality全件の理由: 全件の入力: ../bun.lock');
  });
});

test('packageにlockfileがあれば、同じpackage managerの祖先のlockfileの変更も外の変更として扱う', async () => {
  await fixture(
    { ...nested({ ...cliFiles, 'bun.lock': '{}\n' }), 'bun.lock': '{}\n' },
    async (f) => {
      configuredWorkspace(f, 'bun');
      await writeFile(join(f.repo, 'bun.lock'), '{"changed":true}\n');
      const result = expectFailure(run(inWorkspace(f), ['run', 'check:affected']));
      expect(result.output).toContain('変更なし: テストを実行しません');
    },
  );
});

test('Vitestは祖先のlockfileの変更で全qualityを実行する', async () => {
  const files = vitestFiles(
    undefined,
    `${vitestHeader}test('b', () => { console.log('QUALITY_B'); expect(1).toBe(1); });\n`,
  );
  await fixture({ ...nested(files), 'package-lock.json': '{}\n' }, async (f) => {
    await symlink(vitestModules, join(f.repo, 'workspace/node_modules'));
    configuredWorkspace(f, 'npm');
    await writeFile(join(f.repo, 'package-lock.json'), '{"changed":true}\n');
    const { output } = expectSuccess(npmAffected(f));
    expect(output).toContain('quality全件の理由: 全件の入力: ../package-lock.json');
    expect(output).toContain('QUALITY_A');
    expect(output).toContain('QUALITY_B');
    expect(output).not.toContain('ASSURANCE_RAN');
  });
}, 120000);

test('Git checkoutの外と、package.jsonのないディレクトリは変更前に拒否する', async () => {
  await fixture(nested(cliFiles), async (f) => {
    const before = await snapshot(f.repo);
    const missing = expectFailure(run(f, [setup, 'inspect', '--repo', join(f.repo, 'other')]));
    expect(missing.stderr).toContain('--repoはpackage.jsonがあるディレクトリを指定してください');
    const outside = await mkdtemp(join(tmpdir(), 'rein-outside-'));
    try {
      await writeFile(join(outside, 'package.json'), '{}\n');
      const rejected = expectFailure(run(f, [setup, 'inspect', '--repo', outside]));
      expect(rejected.stderr).toContain('--repoはGit checkoutの中のディレクトリを指定してください');
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
    expect(await snapshot(f.repo)).toEqual(before);
  });
});

const argsAndCwdRecorder =
  "console.log('ARGS:' + JSON.stringify(process.argv.slice(2))); console.log('CWD:' + process.cwd()); process.exit(Number(process.env.RECORD_EXIT ?? 0));\n";

const recorderAtGitRootAndPackage = {
  ...nested({
    ...cliFiles,
    'package.json': JSON.stringify({
      private: true,
      type: 'module',
      packageManager: 'bun@1.4.4',
      scripts: {
        check: 'bun test test',
        'lint:root': 'bun scripts/rein/runtime.mjs changed --git-root -- bun tools/record-args.ts',
      },
      devDependencies: { '@mizchi/mutator': mutatorVersion },
    }),
    'tools/record-args.ts': argsAndCwdRecorder,
  }),
  'tools/record-args.ts': argsAndCwdRecorder,
};

function recordedLine(output: string, label: 'ARGS' | 'CWD'): unknown {
  const line = output.split('\n').find((text) => text.startsWith(`${label}:`));
  if (line === undefined) {
    return undefined;
  }
  const value = line.slice(label.length + 1);
  return label === 'ARGS' ? JSON.parse(value) : value;
}

function changedIn(f: Fixture, options: string[], env: NodeJS.ProcessEnv = {}) {
  return run(
    f,
    [
      'scripts/rein/runtime.mjs',
      'changed',
      ...options,
      '--',
      process.execPath,
      'tools/record-args.ts',
    ],
    env,
  );
}

async function changedInAndOut(f: Fixture) {
  await writeFile(join(f.repo, 'other/file.txt'), 'changed outside\n');
  await writeFile(join(f.repo, 'workspace/src/input.ts'), 'export const value = 2;\n');
  await writeFile(join(f.repo, 'workspace/src/added.ts'), 'export const added = 1;\n');
}

test('--git-rootを付けたchangedは、コマンドをGitのルートで実行し、packageの中の変更だけをGitのルートからのパスで渡す', async () => {
  await fixture(recorderAtGitRootAndPackage, async (f) => {
    const workspace = configuredWorkspace(f, 'bun');
    await changedInAndOut(f);
    const result = expectSuccess(changedIn(workspace, ['--git-root']));
    expect(recordedLine(result.output, 'ARGS'), result.output).toEqual([
      'workspace/src/added.ts',
      'workspace/src/input.ts',
    ]);
    expect(recordedLine(result.output, 'CWD'), result.output).toBe(await realpath(f.repo));
  });
}, 60000);

test('--git-rootを付けないchangedは、コマンドをpackageのディレクトリで実行し、packageからのパスを渡す', async () => {
  await fixture(recorderAtGitRootAndPackage, async (f) => {
    const workspace = configuredWorkspace(f, 'bun');
    await changedInAndOut(f);
    const result = expectSuccess(changedIn(workspace, []));
    expect(recordedLine(result.output, 'ARGS'), result.output).toEqual([
      'src/added.ts',
      'src/input.ts',
    ]);
    expect(recordedLine(result.output, 'CWD'), result.output).toBe(
      await realpath(join(f.repo, 'workspace')),
    );
  });
}, 60000);

test('--git-rootを付けたchangedを直接起動してコマンドが失敗したら、再実行の案内に--git-rootを含める', async () => {
  await fixture(recorderAtGitRootAndPackage, async (f) => {
    const workspace = configuredWorkspace(f, 'bun');
    await changedInAndOut(f);
    const result = expectFailure(changedIn(workspace, ['--git-root'], { RECORD_EXIT: '3' }));
    expect(result.output).toMatch(
      /再実行: bun \S+runtime\.mjs changed --git-root -- \S+ tools\/record-args\.ts\n/,
    );
  });
}, 60000);

test('--git-rootを本文に書いたpackageのscriptから起動したら、再実行の案内はそのscriptの名前になる', async () => {
  await fixture(recorderAtGitRootAndPackage, async (f) => {
    const workspace = configuredWorkspace(f, 'bun');
    await changedInAndOut(f);
    const result = expectSuccess(run(workspace, ['run', 'lint:root']));
    expect(recordedLine(result.output, 'ARGS'), result.output).toEqual([
      'workspace/src/added.ts',
      'workspace/src/input.ts',
    ]);
    expect(result.output).toContain('再実行: bun run lint:root');
  });
}, 60000);

test('--git-rootを付けても、packageの中に変更がなければコマンドを実行せずに成功する', async () => {
  await fixture(recorderAtGitRootAndPackage, async (f) => {
    const workspace = configuredWorkspace(f, 'bun');
    await writeFile(join(f.repo, 'other/file.txt'), 'changed outside\n');
    const result = expectSuccess(changedIn(workspace, ['--git-root']));
    expect(result.output).toContain('変更したファイルがありません。コマンドを実行しません: ');
    expect(recordedLine(result.output, 'ARGS'), result.output).toBeUndefined();
  });
}, 60000);
