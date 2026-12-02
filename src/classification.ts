import assert from 'node:assert/strict';
import { type Dirent, lstatSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { matchesAny } from './config.ts';
import type { FeedbackConfig } from './config.ts';
import type { Run } from './command.ts';
import { assertRepoRelativePath, isStringArray, errorMessage, tryRead } from './values.ts';

function excluded(name: string, hiddenDirectory: boolean) {
  return name === '.git' || name === 'node_modules' || (hiddenDirectory && name.startsWith('.'));
}

const bunTestPattern = /(?:\.test|_test|\.spec|_spec)\.(?:js|jsx|ts|tsx|mjs|cjs|mts|cts)$/;
type ScanMode = 'builtin' | 'collect' | 'mutation';
export function scanPaths(
  prefix: string,
  read: (prefix: string) => Dirent[],
  accept: (entry: Dirent, path: string) => boolean,
  mode: 'leaves' | 'list' | 'tree' = 'leaves',
): string[] {
  const paths: string[] = [];
  function visit(directory: string) {
    for (const entry of read(directory)) {
      const path = directory + entry.name;
      if (!accept(entry, path)) {
        continue;
      }
      if (mode !== 'leaves' || !entry.isDirectory()) {
        paths.push(path);
      }
      if (mode !== 'list' && entry.isDirectory()) {
        visit(path + '/');
      }
    }
  }
  visit(prefix);
  return paths;
}

function filesUnder(root: string, prefix: string, mode: ScanMode) {
  return scanPaths(
    prefix,
    (dir) => {
      // Bun includes the supplied path in scandir errors. Mutation used paths without a trailing slash.
      const directory = mode === 'mutation' ? dir.slice(0, -1) : dir;
      return readdirSync(join(root, directory), { withFileTypes: true });
    },
    (entry) =>
      !excluded(entry.name, mode !== 'collect' && entry.isDirectory()) &&
      (entry.isDirectory() ||
        (mode === 'mutation' ? bunTestPattern.test(entry.name) : entry.isFile())),
  );
}

// テストが数百件あるrepoでも食い違ったパスと向きを診断だけで読めるよう、両方にあるパスは出さない。
function mismatchDiagnostic(
  root: string,
  config: FeedbackConfig,
  collected: string[],
  globbed: string[],
) {
  const inCollected = new Set(collected);
  const inGlobbed = new Set(globbed);
  // testGlobsの側の集合は、探索で見つかる通常ファイルから作る。testGlobsに当たるパスでも、この集合に入らないものがある。
  const missing: string[] = [];
  const unmatched: string[] = [];
  const unlisted: string[] = [];
  for (const path of collected.filter((candidate) => !inGlobbed.has(candidate))) {
    // リンク先のないシンボリックリンクも、エントリがあるので実在として扱う。
    if (!tryRead(() => lstatSync(join(root, path), { throwIfNoEntry: false }))) {
      missing.push(path);
    } else if (matchesAny(path, config.testGlobs)) {
      unlisted.push(path);
    } else {
      unmatched.push(path);
    }
  }
  const lines = ['通常収集とtestGlobsの集合が一致しません'];
  function describe(label: string, paths: string[]) {
    if (paths.length > 0) {
      lines.push(`${label}: ${JSON.stringify(paths.sort())}`);
    }
  }
  describe('収集にあって実在しない', missing);
  describe('収集にあってtestGlobsに当たらない', unmatched);
  if (unmatched.length > 0) {
    lines.push(
      '直し方: 上のパスがテストなら、.feedback-loop.jsonのtestGlobsへ、そのパスに当たるglobを足してください。globに当たるテストは、同じファイルのassuranceへ登録しなければqualityになります。' +
        (config.collect === undefined
          ? 'テストでなければ、拡張子の前が.test・_test・.spec・_specにならない名前へ変えてください'
          : 'テストでなければ、収集用コマンドの出力から外してください'),
    );
  }
  describe(
    '収集にあってtestGlobsに当たるが、探索で見つからない（シンボリックリンク、ディレクトリ、node_modules・.gitの下、表記の違いなど）',
    unlisted,
  );
  describe(
    'testGlobsに当たって収集にない',
    globbed.filter((path) => !inCollected.has(path)),
  );
  return lines.join('\n');
}

// 診断に載せる標準出力の長さ。全体を載せると、診断を読むエージェントの文脈を埋める。
const shownOutput = 200;

// 標準出力の先頭を示す。長ければ末尾も示す。JSONの後ろに混ざった出力は、先頭だけでは見えないためである。
function outputEnds(stdout: string) {
  const head = `標準出力の先頭: ${JSON.stringify(stdout.slice(0, shownOutput))}`;
  return stdout.length > shownOutput
    ? `${head}。標準出力の末尾: ${JSON.stringify(stdout.slice(-shownOutput))}`
    : head;
}

// package manager経由で呼んだ収集用コマンドは、警告を標準出力へ出すことがある。
async function collectedTests(root: string, command: string[], run: Run) {
  const { stdout } = await run(command, { cwd: root, stdout: 'capture' });
  let collected: unknown;
  try {
    collected = JSON.parse(stdout);
  } catch (error) {
    // 実行系の文は、標準出力の一部や制御文字を含むことがある。1行に収め、長さを抑える。
    const reason = errorMessage(error)
      .replaceAll(/\p{Cc}+/gu, ' ')
      .slice(0, shownOutput);
    assert.fail(
      `収集用コマンドの標準出力をJSONとして読めません。標準出力にはJSONの文字列配列だけを出し、診断は標準エラーへ出してください。理由: ${reason}。${outputEnds(stdout)}`,
    );
  }
  if (!isStringArray(collected)) {
    assert.fail(
      `収集用コマンドの標準出力はJSONですが、空でない文字列だけの配列ではありません。${outputEnds(stdout)}`,
    );
  }
  collected.forEach(assertRepoRelativePath);
  assert(new Set(collected).size === collected.length, '収集結果が重複しています');
  return collected;
}

// 分類の対象は通常ファイルだが、mutationではテスト名のリンクもBunの除外候補になる。
export function mutationTestFiles(root: string) {
  return filesUnder(root, '', 'mutation').sort();
}

export async function classification(root: string, config: FeedbackConfig, run: Run) {
  const { collect } = config;
  const builtin = collect === undefined;
  const prefixes = config.testGlobs.map((glob) => {
    const fixed = glob.split(/[*?]/, 1)[0] ?? '';
    return fixed.slice(0, fixed.lastIndexOf('/') + 1);
  });
  const roots = [...new Set(prefixes)].filter(
    (prefix, _, all) => !all.some((parent) => parent !== prefix && prefix.startsWith(parent)),
  );
  const files = roots
    .filter((prefix) => !prefix.split('/').some((part) => excluded(part, builtin)))
    .filter((prefix) => {
      const found = statSync(join(root, prefix), { throwIfNoEntry: false })?.isDirectory() ?? false;
      // 内蔵の一覧は探索場所だけが根拠なので、欠けた場所を0件として通さない。collect指定では収集結果との差で検出する。
      assert(found || !builtin, `testGlobsの探索場所がありません: ${prefix}`);
      return found;
    })
    .flatMap((prefix) => filesUnder(root, prefix, builtin ? 'builtin' : 'collect'));
  const expected = files.filter((path) => matchesAny(path, config.testGlobs)).sort();
  const inExpected = new Set(expected);
  const actual = builtin
    ? files.filter((file) => bunTestPattern.test(file))
    : await collectedTests(root, collect, run);
  // 外部収集は重複を拒否済み。内蔵収集は同じfilesをパスの条件だけで絞るため、共通のパスの個数も一致する。
  if (actual.length !== expected.length || !actual.every((path) => inExpected.has(path))) {
    assert.fail(mismatchDiagnostic(root, config, actual, expected));
  }
  const assurance = new Set(config.assurance.map((item) => item.path));
  assert(assurance.size === config.assurance.length, 'assurance指定が重複しています');
  assert(
    [...assurance].every((path) => inExpected.has(path)),
    'assuranceに存在しないテストか集合外の指定があります',
  );
  assert(
    config.dependencies.every((item) => item.tests.every((path) => inExpected.has(path))),
    '依存対応に集合外のテストがあります',
  );
  return {
    all: expected,
    quality: expected.filter((path) => !assurance.has(path)),
    assurance: [...assurance],
  };
}
