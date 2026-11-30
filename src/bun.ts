import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { repoPath } from './config.ts';
import { recorderPath } from './installed.ts';
import {
  fullRunReport,
  ignoredButUsedReport,
  selectQuality,
  verifiedReport,
  type TestContext,
  type TestOutcome,
} from './selection.ts';
import { changesSince, untrackedOutsideRoot } from './git.ts';
import { openRecords } from './records.ts';
import { readBunFileResults, readBunReport, type BunFileResult } from './bun-report.ts';
import { assertObject } from './values.ts';
import type * as Recorder from './record-modules.ts';

type BunTestState =
  | { status: 'running' | 'skipped' | 'excluded' }
  | { status: 'passed'; modules: Set<string> }
  | { status: 'failed'; modules: Set<string> | undefined };

function recordUpdates(states: Map<string, BunTestState>, settled: boolean) {
  const ran = new Map<string, Set<string>>();
  const failed: string[] = [];
  for (const [file, state] of states) {
    if (settled && 'modules' in state && state.modules !== undefined) {
      ran.set(file, state.modules);
    } else if (state.status !== 'excluded') {
      // 結果を照合できないときは、対象外と確定済みのファイルだけ既存の記録を残す。
      failed.push(file);
    }
  }
  return { ran, failed };
}

function recorderModule(value: unknown): asserts value is typeof Recorder {
  assertObject(value);
  assert(
    typeof value.recorderEnv === 'function' && typeof value.readRecords === 'function',
    '記録器を読み込めません',
  );
}

type BatchReport = {
  root: string;
  path: string;
  candidates: Set<string>;
  partial: boolean;
  allowSkipped: boolean;
  recorded: Map<string, Set<string>>;
};

async function statesAfterSuccess(batch: BatchReport, stderr: string) {
  const { root, path, candidates, partial, allowSkipped, recorded } = batch;
  // 関連0件の終了0と、選択されたファイルの結果欠落を区別します。
  const noChangedTests =
    partial &&
    !existsSync(path) &&
    recorded.size === 0 &&
    /^--changed: (?:\d+ changed files?, but no test files are affected|no changed files, nothing to run)\r?$/m.test(
      stripVTControlCharacters(stderr),
    );
  const results = noChangedTests
    ? new Map<string, BunFileResult>()
    : readBunReport(await readFile(path, 'utf8'), root, candidates, allowSkipped);
  assert(
    recorded.size === results.size && [...recorded.keys()].every((file) => results.has(file)),
    '読み込んだテストとJUnitのファイル集合が一致しません',
  );
  assert(partial || results.size === candidates.size, '指定したテストの結果が欠落しています');
  const states = new Map<string, BunTestState>();
  for (const file of candidates) {
    const result = results.get(file);
    if (result === undefined) {
      states.set(file, { status: 'excluded' });
    } else {
      const modules = recorded.get(file);
      assert(modules, `完了したテストの依存記録がありません: ${file}`);
      states.set(file, result.passed > 0 ? { status: 'passed', modules } : { status: 'skipped' });
    }
  }
  return states;
}

async function statesAfterFailure(batch: BatchReport, previous: Map<string, Set<string>>) {
  const { root, path, candidates, partial, allowSkipped, recorded } = batch;
  let results: Map<string, BunFileResult>;
  try {
    results = readBunFileResults(await readFile(path, 'utf8'), root, candidates);
  } catch {
    return undefined;
  }
  // 失敗を報告したバッチだけ採用する。直接実行なら全候補の結果も必要。
  const failedAny = [...results.values()].some((result) => result.failed);
  const allRecorded = [...results.keys()].every((file) => recorded.has(file));
  const complete = partial || results.size === candidates.size;
  if (!failedAny || !allRecorded || !complete) {
    return undefined;
  }
  const stateOf = (file: string): BunTestState => {
    const modules = recorded.get(file);
    if (modules === undefined) {
      return { status: 'excluded' };
    }
    const result = results.get(file);
    if (result === undefined || result.failed) {
      const prior = previous.get(file);
      return {
        status: 'failed',
        modules: prior === undefined ? undefined : new Set([...prior, ...modules]),
      };
    }
    return result.passed > 0 && (allowSkipped || result.skipped === 0)
      ? { status: 'passed', modules }
      : { status: 'skipped' };
  };
  return new Map([...candidates].map((file) => [file, stateOf(file)]));
}

async function changedAfterRun(root: string, comparison: string) {
  try {
    const [{ changed, outside }, untracked] = await Promise.all([
      changesSince(root, comparison),
      untrackedOutsideRoot(root),
    ]);
    return [...changed, ...outside, ...untracked];
  } catch {
    return undefined;
  }
}

export async function runBunTests(ctx: TestContext): Promise<TestOutcome> {
  const { root, quality, config, run } = ctx;
  const { comparison, changed } = ctx.changes;
  const {
    records,
    top,
    inputsOf,
    save: saveRecords,
  } = openRecords(
    root,
    {
      changed,
      outside: [...ctx.changes.outside, ...(await untrackedOutsideRoot(root))],
      ancestorLockfiles: ctx.changes.ancestorLockfiles,
    },
    quality,
  );
  const previous = records.kind === 'usable' ? records.records : new Map<string, Set<string>>();
  const selected = await selectQuality(ctx, {
    fullRunReason: records.kind === 'unusable' ? records.reason : undefined,
    async reach(changes) {
      const inputsByTest = new Map(previous);
      for (const { path, targets } of changes) {
        for (const test of targets) {
          // 明示対応を補い、同じ入力へ到達する実行記録も選択に残します。
          inputsByTest.set(test, new Set([...(inputsByTest.get(test) ?? []), path]));
        }
      }
      const unrecorded = quality.filter((file) => !inputsByTest.has(file));
      return {
        reached: new Map(
          changed.map((path) => [
            path,
            quality.filter((file) => inputsByTest.get(file)?.has(path)),
          ]),
        ),
        // 記録がないqualityは、変更入力を読むか分からないため常に選びます。
        always: unrecorded,
        unrecorded,
      };
    },
  });
  if (selected.kind !== 'none' && selected.verified.length > 0) {
    console.log(verifiedReport(selected.verified));
  }
  // 選ぶ先がなければ、Bunの--changedへ渡さずに終えます。
  if (selected.kind === 'exempt' || selected.kind === 'none') {
    return selected;
  }
  if (selected.ignoredButUsed.length > 0) {
    console.log(ignoredButUsedReport(selected.ignoredButUsed));
  }
  if (selected.kind === 'all') {
    fullRunReport(selected.reasons).forEach((line) => console.log(line));
  }
  if (selected.kind === 'some' && records.kind === 'usable' && records.stale > 0) {
    console.log(`依存記録が古いため、${records.stale}件のqualityを記録なしとして選びます`);
  }
  // npm/Vitestの実行にはBunを要求しません。記録器はBunの分岐でだけ読み込みます。
  const recorderFile = join(root, recorderPath);
  const recorder: unknown = await import(pathToFileURL(recorderFile).href);
  recorderModule(recorder);
  // 記録器を読めなければ止まるため、一時ディレクトリは読込みの後に作る。
  const dir = await mkdtemp(join(tmpdir(), 'feedback-loop-'));
  const states = new Map<string, BunTestState>();
  let settled = false;
  const runBatch = async (files: string[], batchComparison: string | undefined, index: number) => {
    for (const file of files) {
      states.set(file, { status: 'running' });
    }
    const batchDir = join(dir, String(index));
    const report = join(batchDir, 'results.xml');
    const recordDir = join(batchDir, 'records');
    await mkdir(recordDir, { recursive: true });
    const argv = [
      process.versions.bun ? process.execPath : 'bun',
      ...config.bunArgs,
      'test',
      ...files.map((file) => `./${file}`),
      ...config.testArgs,
      // --parallelはテストファイルごとの分離を含むため、--isolateは渡しません。
      `--parallel=${config.bunWorkers}`,
      '--reporter=junit',
      '--reporter-outfile',
      report,
      ...(batchComparison === undefined ? [] : [`--changed=${batchComparison}`]),
    ];
    const { stderr, code, signal } = await run(argv, {
      env: recorder.recorderEnv(process.env, recordDir, recorderFile, top),
      allowFailure: true,
    });
    if (signal !== null) {
      assert.fail(`検査失敗または取消: ${signal}`);
    }
    const recorded = new Map(
      [...(await recorder.readRecords(recordDir))].map(([owner, inputs]) => [
        repoPath(root, owner),
        inputsOf(inputs),
      ]),
    );
    const batch = {
      root,
      path: report,
      candidates: new Set(files),
      partial: batchComparison !== undefined,
      allowSkipped: config.allowSkipped,
      recorded,
    };
    const batchStates =
      code === 0
        ? await statesAfterSuccess(batch, stderr)
        : await statesAfterFailure(batch, previous);
    if (batchStates !== undefined) {
      for (const [file, state] of batchStates) {
        states.set(file, state);
      }
    }
    if (code !== 0) {
      settled = batchStates !== undefined;
      assert.fail(`検査失敗または取消: ${code}`);
    }
  };
  try {
    await runBatch(quality, selected.kind === 'some' ? comparison : undefined, 0);
    if (selected.kind === 'some') {
      const remaining = selected.files.filter((file) => states.get(file)?.status === 'excluded');
      if (remaining.length > 0) {
        await runBatch(remaining, undefined, 1);
      }
    }
    const results = [...states.values()].filter(
      (state) => state.status === 'passed' || state.status === 'skipped',
    );
    console.log(`quality選択: ${results.length}件（Bunの実行結果と補完依存の和集合）`);
    assert(results.length > 0, '候補0件: 関連テストがありません');
    assert(
      results.some((state) => state.status === 'passed'),
      '未実行: 選択したテストがすべてskipされています',
    );
    settled = true;
  } finally {
    try {
      saveRecords({
        ...recordUpdates(states, settled),
        changedAfterRun: await changedAfterRun(root, comparison),
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  return { kind: 'ran', full: selected.kind === 'all' };
}
