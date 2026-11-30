import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mutatorVersion } from './support/feedback-loop-skill.ts';
import { baseEnv, commitFixture, git } from './support/runner-affected.ts';
import {
  applyFeedback,
  config,
  files,
  fixture,
  header,
  installed,
  observations,
  recordFile,
  run,
  seed,
  traceFile,
  type Fixture,
} from './support/feedback-loop-batch.ts';

const names = ['a', 'b', 'c', 'd', 'e'];

// 各テストは、前のファイルの状態が残っていないことを確かめ、実行されたことを名前の1行で記録します。
function importingInput(name: string) {
  return `${header}import { appendFileSync } from 'node:fs';
import { state } from './state.ts';
import { value } from '../src/input.ts';
test('${name}', () => {
  expect(state.used).toBe(false);
  state.used = true;
  expect(Reflect.has(globalThis, 'feedbackBatchOwner')).toBe(false);
  Reflect.set(globalThis, 'feedbackBatchOwner', '${name}');
  expect(value).toBeGreaterThan(0);
  appendFileSync(process.env.FEEDBACK_TRACE, '${name}\\n');
});\n`;
}

function importingNothing(name: string) {
  return `${header}import { appendFileSync } from 'node:fs';
import { state } from './state.ts';
test('${name}', () => {
  expect(state.used).toBe(false);
  state.used = true;
  expect(Reflect.has(globalThis, 'feedbackBatchOwner')).toBe(false);
  Reflect.set(globalThis, 'feedbackBatchOwner', '${name}');
  appendFileSync(process.env.FEEDBACK_TRACE, '${name}\\n');
});\n`;
}

const tests = {
  'test/a.test.ts': importingInput('a'),
  'test/b.test.ts': importingInput('b'),
  'test/c.test.ts': importingNothing('c'),
  'test/d.test.ts': importingNothing('d'),
  'test/e.test.ts': importingNothing('e'),
};

/** 実行されたテストの名前を返し、記録を空にする。 */
async function executed(f: Fixture) {
  const ran = (await observations(f)).toSorted();
  await writeFile(traceFile(f), '');
  return ran;
}

for (const { workers, limit } of [
  { workers: undefined, limit: 4 },
  { workers: 1, limit: 1 },
  { workers: 2, limit: 2 },
]) {
  test(`bunWorkers=${String(workers)}で、ファイル間の状態を引き継がず、設定した並列数で、関連するqualityと明示依存のqualityを実行する`, async () => {
    await fixture(
      {
        ...files,
        ...tests,
        'test/state.ts': 'export const state = { used: false };\n',
        'data/input.json': '{"value":1}\n',
        '.feedback-loop.json': JSON.stringify({
          ...config,
          bunWorkers: workers,
          dependencies: [
            { inputs: ['data/input.json'], tests: ['test/c.test.ts', 'test/d.test.ts'] },
          ],
        }),
      },
      async (f) => {
        installed(f);
        const affected = () => run(f, ['run', 'check:affected'], { FEEDBACK_TRACE: traceFile(f) });
        await writeFile(traceFile(f), '');
        await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
        const initial = affected();
        expect(initial.code, initial.output).toBe(0);
        // 並列数の上限は、Bunへ渡すコマンドで確かめます。その数で動かすのはBunの責任です。
        expect(initial.output).toContain(` --parallel=${limit} `);
        expect(await executed(f), initial.output).toEqual(names);

        await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 3;\n');
        await writeFile(join(f.repo, 'data/input.json'), '{"value":2}\n');
        const selected = affected();
        expect(selected.code, selected.output).toBe(0);
        expect(selected.output).toContain(` --parallel=${limit} `);
        expect(await executed(f), selected.output).toEqual(['a', 'b', 'c', 'd']);
        expect(selected.output).toContain('quality候補: 5');
        expect(selected.output).toContain('quality選択: 4');
        expect(selected.output).not.toContain('quality全件の理由:');
      },
    );
  });
}

test('bunArgsのnullは配置前に拒否する', async () => {
  await fixture(files, async (f) => {
    const originalPackage = await readFile(join(f.repo, 'package.json'), 'utf8');
    await writeFile(
      join(f.repo, '.feedback-loop.json'),
      JSON.stringify({ ...config, bunArgs: null }),
    );
    const rejected = applyFeedback(f, 'bun run check:affected', run);
    expect(rejected.code, rejected.output).not.toBe(0);
    expect(rejected.output).toContain('bunArgsは空でない文字列の配列で指定してください');
    expect(existsSync(join(f.repo, 'scripts/feedback-loop'))).toBe(false);
    expect(await readFile(join(f.repo, 'package.json'), 'utf8')).toBe(originalPackage);
  });
});

const notPositiveInteger = 'bunWorkersは正の安全な整数で指定してください';
const fixedIsolation = 'テストファイルごとの分離は固定です。並列数はbunWorkersで指定してください';

// nullは既定値の4へ置き換わらない。分離と並列の引数は、bunArgsとtestArgsの両方で拒否する。
for (const { name, value, diagnostic } of [
  { name: 'bunWorkersが0', value: { ...config, bunWorkers: 0 }, diagnostic: notPositiveInteger },
  {
    name: 'bunWorkersが小数',
    value: { ...config, bunWorkers: 1.5 },
    diagnostic: notPositiveInteger,
  },
  {
    name: 'bunWorkersが文字列',
    value: { ...config, bunWorkers: '2' },
    diagnostic: notPositiveInteger,
  },
  {
    name: 'bunWorkersがnull',
    value: { ...config, bunWorkers: null },
    diagnostic: notPositiveInteger,
  },
  {
    name: 'bunWorkersが安全な整数を超える',
    value: { ...config, bunWorkers: 9007199254740992 },
    diagnostic: notPositiveInteger,
  },
  {
    name: 'VitestにbunWorkersがある',
    value: { ...config, runner: 'vitest', bunArgs: [], bunWorkers: 2 },
    diagnostic: 'VitestにはbunWorkersを指定できません',
  },
  {
    name: 'bunArgsに--isolateがある',
    value: { ...config, bunArgs: ['--isolate'] },
    diagnostic: fixedIsolation,
  },
  {
    name: 'bunArgsに--no-isolateがある',
    value: { ...config, bunArgs: ['--no-isolate'] },
    diagnostic: fixedIsolation,
  },
  {
    name: 'bunArgsに--parallelがある',
    value: { ...config, bunArgs: ['--parallel'] },
    diagnostic: fixedIsolation,
  },
  {
    name: 'bunArgsに--parallel=2がある',
    value: { ...config, bunArgs: ['--parallel=2'] },
    diagnostic: fixedIsolation,
  },
  {
    name: 'testArgsに--no-parallelがある',
    value: { ...config, testArgs: ['--no-parallel'] },
    diagnostic: fixedIsolation,
  },
]) {
  test(`${name}設定は配置前に拒否する`, async () => {
    await fixture(files, async (f) => {
      const originalPackage = await readFile(join(f.repo, 'package.json'), 'utf8');
      await writeFile(join(f.repo, '.feedback-loop.json'), JSON.stringify(value));
      const rejected = applyFeedback(f, 'bun run check:affected', run);
      expect(rejected.code, rejected.output).not.toBe(0);
      expect(rejected.output).toContain(`setup-feedback-loop未完了: ${diagnostic}`);
      expect(existsSync(join(f.repo, 'scripts/feedback-loop'))).toBe(false);
      expect(await readFile(join(f.repo, 'package.json'), 'utf8')).toBe(originalPackage);
    });
  });
}

for (const { input, packageJson, initialInput, testSource } of [
  {
    input: 'package.json',
    packageJson: files['package.json'],
    initialInput: files['package.json'],
    testSource: `${header}import '../package.json'; test('a', () => expect(1).toBe(1));\n`,
  },
  {
    input: 'tsconfig.json',
    packageJson: files['package.json'],
    initialInput: '{}\n',
    testSource: `${header}import '../tsconfig.json'; test('a', () => expect(1).toBe(1));\n`,
  },
  {
    input: 'bun.lock',
    packageJson: files['package.json'],
    initialInput: '{}\n',
    testSource: `${header}test('a', () => expect(1).toBe(1));\n`,
  },
  {
    input: 'package-lock.json',
    packageJson: JSON.stringify({
      private: true,
      type: 'module',
      packageManager: 'npm@11.0.0',
      scripts: { check: 'bun test ./test' },
      devDependencies: { '@mizchi/mutator': mutatorVersion },
    }),
    initialInput: '{}\n',
    testSource: `${header}import '../package-lock.json'; test('a', () => expect(1).toBe(1));\n`,
  },
  {
    input: 'pnpm-lock.yaml',
    packageJson: JSON.stringify({
      private: true,
      type: 'module',
      packageManager: 'pnpm@10.0.0',
      scripts: { check: 'bun test ./test' },
      devDependencies: { '@mizchi/mutator': mutatorVersion },
    }),
    initialInput: "lockfileVersion: '9.0'\n",
    testSource: `${header}test('a', () => expect(1).toBe(1));\n`,
  },
  {
    input: '.feedback-loop.json',
    packageJson: files['package.json'],
    initialInput: '{}\n',
    testSource: `${header}import '../.feedback-loop.json'; test('a', () => expect(1).toBe(1));\n`,
  },
  {
    input: 'scripts/feedback-loop/input.ts',
    packageJson: files['package.json'],
    initialInput: "export default 'input';\n",
    testSource: `${header}import '../scripts/feedback-loop/input.ts'; test('a', () => expect(1).toBe(1));\n`,
  },
]) {
  test(`1件へ対応する${input}の変更でも全qualityを実行する`, async () => {
    await fixture(
      {
        ...files,
        'tsconfig.json': '{}\n',
        'package.json': packageJson,
        [input]: initialInput,
        '.feedback-loop.json': JSON.stringify({
          ...config,
          globalChanges: [],
          dependencies: [{ inputs: [input], tests: ['test/a.test.ts'] }],
        }),
        'test/a.test.ts': testSource,
      },
      async (f) => {
        installed(f);
        await seed(f);
        await writeFile(join(f.repo, 'src/input.ts'), files['src/input.ts']);
        const target = join(f.repo, input);
        await writeFile(target, `${await readFile(target, 'utf8')}\n`);
        const affected = run(f, ['run', 'check:affected']);
        expect(affected.code, affected.output).toBe(0);
        expect(affected.output).toContain(`quality全件の理由: 全件の入力: ${input}`);
        expect(affected.output).toContain('quality選択: 2');
      },
    );
  });
}

const untrackedGuidance =
  '未追跡のファイルがどのテストにも届きません。テストが読まないファイルなら.gitignoreかignoredChangesに、テストが読むファイルならdependenciesに足してください';

test('全件実行の理由は変更ファイルをrepo相対パスで1回ずつ、全件の入力、依存先不明、依存記録の理由の順に示す', async () => {
  await fixture({ ...files, 'src/other.ts': 'export const other = 0;\n' }, async (f) => {
    installed(f);
    const pkg = join(f.repo, 'package.json');
    await writeFile(pkg, `${await readFile(pkg, 'utf8')}\n`);
    await writeFile(join(f.repo, 'src/other.ts'), 'export const other = 1;\n');
    const affected = run(f, ['run', 'check:affected']);
    expect(affected.code, affected.output).toBe(0);
    expect(affected.stdout.split('\n'), affected.output).toContain(
      'quality全件の理由: 全件の入力: package.json; 依存先不明: src/other.ts; 依存記録がありません',
    );
    expect(affected.output).not.toContain(untrackedGuidance);
  });
});

test('Bunはどのテストにも届かない未追跡のファイルを未追跡の理由として表示し、扱い方を案内する', async () => {
  await fixture(files, async (f) => {
    installed(f);
    await seed(f);
    await writeFile(join(f.repo, 'debug.har'), '{}\n');
    const affected = run(f, ['run', 'check:affected']);
    expect(affected.code, affected.output).toBe(0);
    const lines = affected.stdout.split('\n');
    const reason = 'quality全件の理由: 未追跡: debug.har';
    expect(lines, affected.output).toContain(reason);
    expect(lines[lines.indexOf(reason) + 1]).toBe(untrackedGuidance);
    expect(affected.output).not.toContain('依存先不明: ');
  });
});

test('Bunは未追跡のファイルのパスをgitの引数に渡さずに、未追跡の理由を求める', async () => {
  await fixture(files, async (f) => {
    installed(f);
    await seed(f);
    const bin = join(f.signals, 'bin');
    await mkdir(bin);
    const shim = join(bin, 'git');
    await writeFile(
      shim,
      `#!/bin/sh\nprintf '%s\\n' "$*" >> "$GIT_ARGS_LOG"\nexec ${JSON.stringify(Bun.which('git'))} "$@"\n`,
    );
    await chmod(shim, 0o755);
    const log = join(f.signals, 'git-args.log');
    const untracked = ['note-1.har', 'note-2.har', 'note-3.har'];
    await Promise.all(untracked.map((name) => writeFile(join(f.repo, name), '{}\n')));
    const affected = run(f, ['run', 'check:affected'], {
      PATH: `${bin}:${baseEnv(f).PATH}`,
      GIT_ARGS_LOG: log,
    });
    expect(affected.code, affected.output).toBe(0);
    expect(affected.stdout.split('\n')).toContain(
      `quality全件の理由: 未追跡: ${untracked.join(', ')}`,
    );
    const calls = (await readFile(log, 'utf8')).trim().split('\n');
    expect(
      calls.some((call) => call.startsWith('ls-files --others')),
      calls.join('\n'),
    ).toBe(true);
    expect(calls.filter((call) => untracked.some((name) => call.includes(name)))).toEqual([]);
  });
});

test('Bunは依存記録が無いとき、テストが読む未追跡のファイルを未追跡の理由に示し、扱い方を案内しない', async () => {
  await fixture(
    {
      ...files,
      'test/b.test.ts': `${header}import { existsSync, readFileSync } from 'node:fs';
test('b', () => expect(existsSync('data/fresh.txt') ? readFileSync('data/fresh.txt', 'utf8') : 'none').toBeTruthy());\n`,
    },
    async (f) => {
      installed(f);
      await mkdir(join(f.repo, 'data'));
      await writeFile(join(f.repo, 'data/fresh.txt'), 'fresh\n');
      const affected = run(f, ['run', 'check:affected']);
      expect(affected.code, affected.output).toBe(0);
      expect(affected.stdout.split('\n')).toContain(
        'quality全件の理由: 未追跡: data/fresh.txt; 依存記録がありません',
      );
      expect(affected.output).not.toContain(untrackedGuidance);
    },
  );
});

test('Bunは一部のqualityの依存記録だけが古いとき、どのテストにも届かない未追跡のファイルがあっても扱い方を案内しない', async () => {
  await fixture(
    {
      ...files,
      'test/b.test.ts': `${header}import { value } from '../../external.ts';
test('b', () => expect(value).toBeGreaterThan(0));\n`,
    },
    async (f) => {
      const external = join(f.repo, '..', 'external.ts');
      await writeFile(external, 'export const value = 1;\n');
      installed(f);
      await seed(f);
      await writeFile(external, 'export const value = 2;\n');
      await writeFile(join(f.repo, 'debug.har'), '{}\n');
      const affected = run(f, ['run', 'check:affected']);
      expect(affected.code, affected.output).toBe(0);
      expect(affected.stdout.split('\n')).toContain('quality全件の理由: 未追跡: debug.har');
      expect(affected.output).not.toContain(untrackedGuidance);
    },
  );
});

test('Bunは区切りの記号を含むパスだけを引用符で囲んで、全件の理由に示す', async () => {
  await fixture(files, async (f) => {
    installed(f);
    await seed(f);
    await writeFile(join(f.repo, 'a, b.txt'), 'a\n');
    await writeFile(join(f.repo, 'plain.txt'), 'plain\n');
    const affected = run(f, ['run', 'check:affected']);
    expect(affected.code, affected.output).toBe(0);
    expect(affected.stdout.split('\n')).toContain(
      'quality全件の理由: 未追跡: "a, b.txt", plain.txt',
    );
  });
});

const onlyAssurance = {
  ...files,
  '.feedback-loop.json': JSON.stringify({
    ...config,
    assurance: ['a', 'b'].map((name) => ({
      path: `test/${name}.test.ts`,
      reason: '全候補をassuranceへ分類する対照',
    })),
  }),
};

test('quality候補が0件なら成功とせず非ゼロ終了する', async () => {
  await fixture(onlyAssurance, async (f) => {
    installed(f);
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 2;\n');
    const result = run(f, ['run', 'check:affected']);
    expect(result.code, result.output).not.toBe(0);
    expect(result.output).toContain('候補0件');
    expect(result.output).not.toContain('選択したqualityが成功しました');
  });
});

// 読めない比較元は収集の前に止まる（changed.test.ts）。分岐点のない比較元は、収集と並行して失敗する。
test('収集と分岐点の取得の両方が失敗したら、完了の順によらず収集の診断を返す', async () => {
  await fixture(files, async (f) => {
    installed(f);
    // 履歴を共有しないbranchは、commitとして読めてもHEADとの分岐点がない。
    git(f.repo, 'checkout', '-q', '--orphan', 'unrelated');
    commitFixture(f.repo, 'unrelated');
    git(f.repo, 'checkout', '-q', 'main');
    await writeFile(
      join(f.repo, '.feedback-loop.json'),
      JSON.stringify({ ...config, base: 'unrelated' }),
    );
    await writeFile(join(f.repo, 'scripts/collect.ts'), 'console.log("[]");\n');
    const result = run(f, ['run', 'check:affected']);
    expect(result.code, result.output).not.toBe(0);
    expect(result.output).toContain('feedback-loop未完了: 通常収集とtestGlobsの集合が一致しません');
    expect(result.output).not.toContain('分岐点を求められません');
    expect(result.output).not.toMatch(/^実行:/m);
  });
});

// data/input.jsonは、明示依存でqualityの全件（aとb）へ対応する。
const mappedToEveryQuality = {
  ...files,
  'data/input.json': '{}\n',
  '.feedback-loop.json': JSON.stringify({
    ...config,
    dependencies: [{ inputs: ['data/input.json'], tests: ['test/a.test.ts', 'test/b.test.ts'] }],
  }),
};

test('依存記録がなければ、明示依存が全qualityへ届いても全件の理由に示し、次回は部分選択へ戻る', async () => {
  await fixture(mappedToEveryQuality, async (f) => {
    installed(f);
    await writeFile(join(f.repo, 'data/input.json'), '{"changed":true}\n');
    const result = run(f, ['run', 'check:affected']);
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain('quality全件の理由: 依存記録がありません');

    await writeFile(join(f.repo, 'data/input.json'), '{}\n');
    await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 3;\n');
    const partial = run(f, ['run', 'check:affected']);
    expect(partial.code, partial.output).toBe(0);
    expect(partial.output).toContain('quality選択: 1');
    expect(partial.output).not.toContain('quality全件の理由:');
  });
});

for (const { label, body } of [
  { label: '壊れたJSON', body: '{invalid' },
  { label: 'オブジェクトでないJSON', body: 'null' },
  { label: '旧形式', body: '{"version":1,"tests":{}}' },
  { label: '不正な基点', body: '{"version":4,"tests":{"a":{"basis":null,"inputs":{}}}}' },
  {
    label: '不正なハッシュ',
    body: '{"version":4,"tests":{"a":{"basis":"x","inputs":{"b":null}}}}',
  },
]) {
  test(`依存記録が${label}なら、明示依存が全qualityへ届いても全件の理由に示し、次回は部分選択へ戻る`, async () => {
    await fixture(mappedToEveryQuality, async (f) => {
      installed(f);
      await seed(f);
      await writeFile(join(f.repo, 'src/input.ts'), files['src/input.ts']);
      await writeFile(recordFile(f.repo), body);
      await writeFile(join(f.repo, 'data/input.json'), '{"changed":true}\n');
      const result = run(f, ['run', 'check:affected']);
      expect(result.code, result.output).toBe(0);
      // 記録についての理由は、原因ごとに1つだけ示す。
      expect(result.stdout.split('\n'), result.output).toContain(
        `quality全件の理由: ${recordFile(f.repo)} の形が不正なため、記録なしとして扱います`,
      );

      await writeFile(join(f.repo, 'data/input.json'), '{}\n');
      await writeFile(join(f.repo, 'src/input.ts'), 'export const value = 3;\n');
      const partial = run(f, ['run', 'check:affected']);
      expect(partial.code, partial.output).toBe(0);
      expect(partial.output).toContain('quality選択: 1');
      expect(partial.output).not.toContain('quality全件の理由:');
    });
  });
}

test('変更されたquality自身と、そのファイルを入力とする明示依存の先を両方選ぶ', async () => {
  await fixture(
    {
      ...files,
      '.feedback-loop.json': JSON.stringify({
        ...config,
        dependencies: [{ inputs: ['test/a.test.ts'], tests: ['test/b.test.ts'] }],
      }),
    },
    async (f) => {
      installed(f);
      await seed(f);
      await writeFile(join(f.repo, 'test/a.test.ts'), `${files['test/a.test.ts']}\n`);
      const result = run(f, ['run', 'check:affected']);
      expect(result.code, result.output).toBe(0);
      expect(result.output).toContain('quality選択: 2');
      expect(result.output).not.toContain('quality全件の理由:');
    },
  );
});

for (const { condition, kind, extra } of [
  {
    condition: 'globalChangesに当たる',
    kind: '全件の入力',
    extra: { globalChanges: ['test/assurance.test.ts'] },
  },
  {
    condition: '明示依存の先がassuranceだけの入力である',
    kind: '依存先不明',
    extra: {
      dependencies: [{ inputs: ['test/assurance.test.ts'], tests: ['test/guard.test.ts'] }],
    },
  },
]) {
  test(`${condition}assuranceのテストファイルの変更は、全qualityを実行する`, async () => {
    const assuranceFile = `${header}test('cleanup', () => { console.log('ASSURANCE_RAN'); expect(1).toBe(1); });\n`;
    await fixture(
      {
        ...files,
        'test/assurance.test.ts': assuranceFile,
        'test/guard.test.ts': `${header}test('guard', () => expect(1).toBe(1));\n`,
        '.feedback-loop.json': JSON.stringify({
          ...config,
          assurance: [
            { path: 'test/assurance.test.ts', reason: '資源解放の確認' },
            { path: 'test/guard.test.ts', reason: 'repo全体の整合の確認' },
          ],
          ...extra,
        }),
      },
      async (f) => {
        installed(f);
        await seed(f);
        await writeFile(join(f.repo, 'test/assurance.test.ts'), `${assuranceFile}\n`);
        const result = run(f, ['run', 'check:affected']);
        expect(result.code, result.output).toBe(0);
        expect(result.stdout.split('\n')).toContain(
          `quality全件の理由: ${kind}: test/assurance.test.ts`,
        );
        expect(result.output).toContain('quality選択: 2');
        expect(result.output).not.toContain('ASSURANCE_RAN');
      },
    );
  });
}
