import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { repoPath } from './config.ts';
import type { FeedbackConfig } from './config.ts';
import { recorderPath } from './installed.ts';
import { selectQuality, type TestContext, type TestOutcome } from './selection.ts';
import { changesSince, changesWithStatus } from './git.ts';
import { openRecords, parentKey } from './records.ts';
import { readBunFileResults, readBunReport, type BunFileResult } from './bun-report.ts';
import { assertObject } from './values.ts';
import type * as Recorder from './record-modules.ts';

type BunTestState =
  | { status: 'running' | 'skipped' | 'excluded' }
  | { status: 'passed'; modules: Set<string> }
  | { status: 'failed'; modules: Set<string> | undefined };

type BatchResult =
  | { kind: 'completed'; results: Map<string, { count: number; modules: Set<string> }> }
  | { kind: 'failed'; exit: string; states: Map<string, BunTestState> | undefined };

/** 各テストの結果が分かった場合。成功したテストと前の記録を足した失敗のテストの依存を記録し、それ以外の記録を外す。 */
function recordsFromStates(states: Map<string, BunTestState>) {
  const ran = new Map<string, Set<string>>();
  const failed: string[] = [];
  for (const [file, state] of states) {
    if ((state.status === 'passed' || state.status === 'failed') && state.modules !== undefined) {
      ran.set(file, state.modules);
    } else if (state.status !== 'excluded') {
      failed.push(file);
    }
  }
  return { ran, failed };
}

/** 実行が途中で失敗した場合。先に成功したテストも含めて、実行に含めたテストの記録をすべて外す。 */
function recordsAfterFailure(states: Map<string, BunTestState>) {
  const failed = [...states]
    .filter(([, state]) => state.status !== 'excluded')
    .map(([file]) => file);
  return { ran: new Map<string, Set<string>>(), failed };
}

function recorderModule(value: unknown): asserts value is typeof Recorder {
  assertObject(value);
  assert(
    typeof value.recorderEnv === 'function' && typeof value.readRecords === 'function',
    '記録器を読み込めません',
  );
}

function hasNoChangedTests(
  comparison: string | undefined,
  report: string,
  recorded: Map<string, Set<string>>,
  stderr: string,
) {
  // 関連0件の終了0と、選択されたファイルの結果欠落を区別します。
  return (
    comparison !== undefined &&
    !existsSync(report) &&
    recorded.size === 0 &&
    /^--changed: (?:\d+ changed files?, but no test files are affected|no changed files, nothing to run)\r?$/m.test(
      stripVTControlCharacters(stderr),
    )
  );
}

/** filesのテストを実行し、JUnitの報告をreportへ書くBunのコマンド。 */
function bunTestArgv(config: FeedbackConfig, files: string[], report: string) {
  return [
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
  ];
}

async function runBunBatch(
  { root, config, run }: TestContext,
  batch: {
    files: string[];
    comparison: string | undefined;
    dir: string;
    recorderFile: string;
    recorder: typeof Recorder;
    previous: Map<string, Set<string>>;
    top: string;
    inputsOf: (modules: Iterable<string>, reads: Iterable<string>) => Set<string>;
  },
): Promise<BatchResult> {
  const candidates = new Set(batch.files);
  const report = join(batch.dir, 'results.xml');
  const recordDir = join(batch.dir, 'records');
  await mkdir(recordDir, { recursive: true });
  const argv = [
    ...bunTestArgv(config, batch.files, report),
    ...(batch.comparison === undefined ? [] : [`--changed=${batch.comparison}`]),
  ];
  const { stderr, code, signal } = await run(argv, {
    env: batch.recorder.recorderEnv(process.env, recordDir, batch.recorderFile, batch.top),
    allowFailure: true,
  });
  if (signal !== null) {
    return { kind: 'failed', exit: signal, states: undefined };
  }
  const recorded = new Map(
    [...(await batch.recorder.readRecords(recordDir))].map(([owner, { modules, reads }]) => [
      repoPath(root, owner),
      batch.inputsOf(modules, reads),
    ]),
  );
  if (code !== 0) {
    return {
      kind: 'failed',
      exit: String(code),
      states: await statesAfterFailure(
        root,
        { ...batch, allowSkipped: config.allowSkipped },
        report,
        recorded,
      ),
    };
  }
  const results = hasNoChangedTests(batch.comparison, report, recorded, stderr)
    ? new Map<string, number>()
    : readBunReport(await readFile(report, 'utf8'), root, candidates, config.allowSkipped);
  assert(
    recorded.size === results.size && [...recorded.keys()].every((file) => results.has(file)),
    '読み込んだテストとJUnitのファイル集合が一致しません',
  );
  assert(
    batch.comparison !== undefined || results.size === candidates.size,
    '指定したテストの結果が欠落しています',
  );
  return {
    kind: 'completed',
    results: new Map(
      [...results].map(([owner, count]) => {
        const modules = recorded.get(owner);
        assert(modules, `完了したテストの依存記録がありません: ${owner}`);
        return [owner, { count, modules }];
      }),
    ),
  };
}

type FailedBatch = {
  files: string[];
  comparison: string | undefined;
  allowSkipped: boolean;
  previous: Map<string, Set<string>>;
};

function failedState(
  modules: Set<string> | undefined,
  previous: Set<string> | undefined,
): BunTestState {
  return {
    status: 'failed',
    modules: previous === undefined ? undefined : new Set([...previous, ...(modules ?? [])]),
  };
}

async function trustedResults(
  root: string,
  batch: FailedBatch,
  report: string,
  recorded: Map<string, Set<string>>,
) {
  let results;
  try {
    results = readBunFileResults(await readFile(report, 'utf8'), root, new Set(batch.files));
  } catch {
    return undefined;
  }
  const failedAny = [...results.values()].some((result) => result.failed);
  const allRecorded = [...results.keys()].every((file) => recorded.has(file));
  return failedAny && allRecorded ? results : undefined;
}

function stateAfterFailure(
  result: BunFileResult | undefined,
  modules: Set<string> | undefined,
  previous: Set<string> | undefined,
  batch: FailedBatch,
): BunTestState | undefined {
  if (result === undefined) {
    if (batch.comparison === undefined) {
      return undefined;
    }
    return modules === undefined ? { status: 'excluded' } : failedState(modules, previous);
  }
  if (result.failed) {
    return failedState(modules, previous);
  }
  return result.passed > 0 && modules !== undefined && (batch.allowSkipped || result.skipped === 0)
    ? { status: 'passed', modules }
    : { status: 'skipped' };
}

async function statesAfterFailure(
  root: string,
  batch: FailedBatch,
  report: string,
  recorded: Map<string, Set<string>>,
): Promise<Map<string, BunTestState> | undefined> {
  const results = await trustedResults(root, batch, report, recorded);
  if (results === undefined) {
    return undefined;
  }
  const states = new Map<string, BunTestState>();
  for (const file of batch.files) {
    const state = stateAfterFailure(
      results.get(file),
      recorded.get(file),
      batch.previous.get(file),
      batch,
    );
    if (state === undefined) {
      return undefined;
    }
    states.set(file, state);
  }
  return states;
}

async function addedOrRemovedPaths(root: string, comparison: string, changed: string[]) {
  const inside = new Set(changed);
  return (await changesWithStatus(root, comparison))
    .filter(({ status, path }) => (status === 'A' || status === 'D') && inside.has(path))
    .map(({ path }) => path);
}

async function changedAfterRun(root: string, comparison: string, lockfileChanges: string[]) {
  try {
    return [...(await changesSince(root, comparison)).changed, ...lockfileChanges];
  } catch {
    return undefined;
  }
}

function reachesInput(
  inputs: Set<string> | undefined,
  path: string,
  parents: Map<string, string>,
): boolean {
  const parent = parents.get(path);
  return inputs !== undefined && (inputs.has(path) || (parent !== undefined && inputs.has(parent)));
}

export async function runBunTests(ctx: TestContext): Promise<TestOutcome> {
  const { root, quality } = ctx;
  const { comparison, changed } = ctx.changes;
  const addedOrRemoved = await addedOrRemovedPaths(root, comparison, changed);
  const {
    records,
    top,
    inputsOf,
    save: saveRecords,
  } = openRecords(
    root,
    { changed, addedOrRemoved, ancestorLockfiles: ctx.changes.ancestorLockfiles },
    quality,
  );
  const parents = new Map(addedOrRemoved.map((path) => [path, parentKey(path)]));
  const selected = await selectQuality(ctx, {
    fullRunReason: records.kind === 'unusable' ? records.reason : undefined,
    async reach(changes) {
      const inputsByTest = new Map(records.kind === 'usable' ? records.records : []);
      for (const { path, targets } of changes) {
        for (const test of targets) {
          // 明示対応を補い、同じ入力へ到達する実行記録も選択に残します。
          inputsByTest.set(test, new Set([...(inputsByTest.get(test) ?? []), path]));
        }
      }
      return {
        reached: new Map(
          changed.map((path) => [
            path,
            quality.filter((file) => reachesInput(inputsByTest.get(file), path, parents)),
          ]),
        ),
        // 記録がないqualityは、変更入力を読むか分からないため常に選びます。
        always: quality.filter((file) => !inputsByTest.has(file)),
      };
    },
  });
  // 選ぶ先がなければ、Bunの--changedへ渡さずに終えます。
  if (selected.kind === 'exempt' || selected.kind === 'none') {
    return selected;
  }
  if (selected.kind === 'all') {
    console.log(`quality全件の理由: ${selected.reasons.join(', ')}`);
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
  let outcome: 'failed' | 'settled' = 'failed';
  try {
    const runBatch = async (files: string[], compared: boolean, index: number) => {
      for (const file of files) {
        states.set(file, { status: 'running' });
      }
      const batch = await runBunBatch(ctx, {
        files: files,
        comparison: compared ? comparison : undefined,
        dir: join(dir, String(index)),
        recorderFile,
        recorder,
        previous: records.kind === 'usable' ? records.records : new Map<string, Set<string>>(),
        top,
        inputsOf,
      });
      if (batch.kind === 'failed') {
        if (batch.states !== undefined) {
          for (const [file, state] of batch.states) {
            states.set(file, state);
          }
          outcome = 'settled';
        }
        assert.fail(`検査失敗または取消: ${batch.exit}`);
      }
      for (const file of files) {
        const result = batch.results.get(file);
        states.set(
          file,
          result === undefined
            ? { status: 'excluded' }
            : result.count > 0
              ? { status: 'passed', modules: result.modules }
              : { status: 'skipped' },
        );
      }
    };
    await runBatch(quality, selected.kind === 'some', 0);
    if (selected.kind === 'some') {
      const remaining = selected.files.filter((file) => states.get(file)?.status === 'excluded');
      if (remaining.length > 0) {
        await runBatch(remaining, false, 1);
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
    outcome = 'settled';
  } finally {
    try {
      saveRecords({
        ...(outcome === 'settled' ? recordsFromStates(states) : recordsAfterFailure(states)),
        changedAfterRun: await changedAfterRun(root, comparison, ctx.changes.lockfileChanges),
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  return { kind: 'ran' };
}
