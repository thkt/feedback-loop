import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { AffectedChanges } from './changes.ts';
import type { Run } from './command.ts';
import {
  ignoresChange,
  isAssurance,
  mappedTests,
  mutantsRecordFile,
  requiresFullRun,
} from './config.ts';
import type { FeedbackConfig } from './config.ts';

/** runnerがqualityを選んで実行するための入力。 */
export type TestContext = {
  root: string;
  config: FeedbackConfig;
  quality: string[];
  changes: AffectedChanges;
  run: Run;
  verified: Set<string>;
};

type Change = { path: string; targets: string[] };
// alwaysは、変更との対応によらず選ぶqualityです。
// reachesAssuranceは、qualityに届かず、読み込めるassuranceのテストに届く変更です。届く先を調べられるrunnerだけが返します。
type Reachability = {
  reached: Map<string, string[]>;
  always: string[];
  unrecorded: string[];
  reachesAssurance?: Set<string>;
};
type Source = {
  // 変更によらず全qualityを実行する理由。依存記録を使えない場合などに渡す。
  fullRunReason?: string;
  // 照会を省いたときはundefinedを返し、到達先なしの判定もしません。
  reach: (changes: Change[], fullRunKnown: boolean) => Promise<Reachability | undefined>;
};

export type FullRunReasons = {
  inputs: string[];
  deleted: string[];
  unreached: string[];
  untracked: string[];
  record?: string;
  reachConfirmed: boolean;
};

export type Selection =
  // 全qualityを実行する。reasonsはその理由。assuranceReachは、assuranceにしか届かない変更のパス。
  | {
      kind: 'all';
      reasons: FullRunReasons;
      files: string[];
      assuranceReach: string[];
      verified: string[];
      ignoredButUsed: string[];
    }
  | {
      kind: 'some';
      files: string[];
      assuranceReach: string[];
      verified: string[];
      ignoredButUsed: string[];
    }
  // qualityに届かない変更が、すべてignoredChangesの宣言か、壊し方の記録ファイルか、assuranceのテストファイルか、assuranceにしか届かない変更である。
  | ({ kind: 'exempt' } & Exempt)
  // 実行するテストがなく、宣言された変更もassuranceの変更もない。
  | { kind: 'none' };

// ranはテストを実行して成功した。exemptとnoneは、選択の結果として実行するテストがなかった。
export type TestOutcome =
  | { kind: 'ran'; full: boolean }
  | Extract<Selection, { kind: 'exempt' | 'none' }>;

// 届く先のない変更を、集計して表示する理由へ振り分けます。
function unreachedReason(
  path: string,
  config: FeedbackConfig,
  declared: Set<string>,
  reachesAssurance: Set<string>,
) {
  // assuranceは全体checkとCIが実行するため、qualityに届かなくても全件へ広げません。
  // 明示依存の入力は、対応先がassuranceだけでも、ほかの入力と同じく全件へ広げます。
  const mapped = mappedTests(path, config).length > 0;
  if (!mapped && isAssurance(path, config)) {
    return 'assurance';
  }
  // ignoredChangesの宣言は、assuranceにしか届かない変更より先に当てます。宣言した変更の表示を変えないためです。
  if (declared.has(path)) {
    return path === mutantsRecordFile ? 'mutantsRecord' : 'ignored';
  }
  return !mapped && reachesAssurance.has(path) ? 'assuranceReach' : 'unreached';
}

function ignoredButUsedPaths(
  changes: Change[],
  config: FeedbackConfig,
  declared: Set<string>,
  reachability: Reachability | undefined,
) {
  const reachesTests = (path: string) => (reachability?.reached.get(path)?.length ?? 0) > 0;
  return changes
    .filter(
      ({ path }) => ignoresChange(path, config) && (!declared.has(path) || reachesTests(path)),
    )
    .map(({ path }) => path);
}

function onlyMutantsRecord(
  { changed, outside }: AffectedChanges,
  declared: Set<string>,
  runner: FeedbackConfig['runner'],
) {
  const outsideMayReachTests = runner === 'vitest' && outside.length > 0;
  return changed.length === 1 && declared.has(mutantsRecordFile) && !outsideMayReachTests;
}

// qualityに届かない変更を、全件へ広げない理由ごとに持ちます。
type Exempt = Record<
  'ignored' | 'mutantsRecord' | 'assurance' | 'assuranceReach' | 'verified',
  string[]
>;

export async function selectQuality(
  { root, config, quality, changes: affected, verified }: TestContext,
  source: Source,
): Promise<Selection> {
  const { changed } = affected;
  const forcesFullRun = (path: string) => isFullRunInput(path, affected, config);
  // 宣言が効くのは、テスト自身でも、全qualityを実行する入力にも明示依存にも当たらない変更だけです。
  // 壊し方の記録ファイルはmutationだけが読むため、ignoredChangesに書かなくても宣言と同じく扱います。
  const declared = new Set<string>();
  const changes = changed.map((path) => {
    const targets = [...(quality.includes(path) ? [path] : []), ...mappedTests(path, config)];
    if (
      targets.length === 0 &&
      !forcesFullRun(path) &&
      (ignoresChange(path, config) || path === mutantsRecordFile)
    ) {
      declared.add(path);
    }
    // 明示依存の先がassuranceだけの変更は、届くqualityがない変更として全件へ広げます。
    return { path, targets: targets.filter((test) => quality.includes(test)) };
  });
  // qualityに届かなかった変更に、宣言された変更、assuranceのテストファイル、assuranceにしか届かない変更があったか。
  // qualityに届いた変更は、宣言やassuranceであっても選択に使います。
  const exempt: Exempt = {
    ignored: [],
    mutantsRecord: [],
    assurance: [],
    assuranceReach: [],
    verified: [],
  };
  if (onlyMutantsRecord(affected, declared, config.runner)) {
    exempt.mutantsRecord.push(mutantsRecordFile);
    return { kind: 'exempt', ...exempt };
  }
  const inputs = changed.filter(forcesFullRun);
  const removed =
    config.runner === 'vitest'
      ? changed.filter(
          (path) => !forcesFullRun(path) && !declared.has(path) && !existsSync(join(root, path)),
        )
      : [];
  const deleted = removed.filter((path) => !verified.has(path));
  const fullRun = [...inputs, ...deleted];
  const reachability = await source.reach(
    changes.filter(({ path }) => !removed.includes(path) || !verified.has(path)),
    fullRun.length > 0,
  );
  const selected = new Set(reachability?.always);
  // 全件実行の理由になった変更は、選ぶ先が空でも理由に重ねません。
  const unreached: string[] = [];
  const byReason = { ...exempt, unreached };
  const reachesAssurance = reachability?.reachesAssurance ?? new Set<string>();
  const reasonOf = (path: string) => {
    const reason = unreachedReason(path, config, declared, reachesAssurance);
    return reason === 'unreached' && verified.has(path) ? 'verified' : reason;
  };
  for (const { path, targets } of changes) {
    const reached = [...targets, ...(reachability?.reached.get(path) ?? [])];
    if (reached.length === 0 && reachability !== undefined && !fullRun.includes(path)) {
      byReason[reasonOf(path)].push(path);
    }
    reached.forEach((file) => selected.add(file));
  }
  const ignoredButUsed = ignoredButUsedPaths(changes, config, declared, reachability);
  const record = source.fullRunReason;
  if (fullRun.length + unreached.length > 0 || record !== undefined) {
    const untracked = new Set(affected.untracked);
    const reasons: FullRunReasons = {
      inputs,
      deleted,
      unreached: unreached.filter((path) => !untracked.has(path)),
      untracked: unreached.filter((path) => untracked.has(path)),
      ...(record === undefined ? {} : { record }),
      reachConfirmed: record === undefined && reachability?.unrecorded.length === 0,
    };
    return {
      kind: 'all',
      reasons,
      files: quality,
      assuranceReach: exempt.assuranceReach,
      verified: exempt.verified,
      ignoredButUsed,
    };
  }
  const files = quality.filter((file) => selected.has(file));
  if (files.length > 0) {
    return {
      kind: 'some',
      files,
      assuranceReach: exempt.assuranceReach,
      verified: exempt.verified,
      ignoredButUsed,
    };
  }
  return Object.values(exempt).some((paths) => paths.length > 0)
    ? { kind: 'exempt', ...exempt }
    : { kind: 'none' };
}

export function isFullRunInput(
  path: string,
  { lockfileChanges }: AffectedChanges,
  config: FeedbackConfig,
) {
  return lockfileChanges.includes(path) || requiresFullRun(path, config);
}

export function ignoredButUsedReport(paths: string[]) {
  return `ignoredChangesに当たりますが、テストに届くため選択に使いました。ignoredChangesの指定を見直してください: ${paths.map(shownPath).join(', ')}`;
}

export function verifiedReport(paths: string[]) {
  return `全件で確かめた中身のままのため、全件の理由にしません。テストが子プロセスやファイル読込みで使うファイルなら、dependenciesで対応を指定してください: ${paths.map(shownPath).join(', ')}`;
}

function shownPath(path: string) {
  return /[,;"\p{Cc}]|^\s|\s$/u.test(path) ? JSON.stringify(path) : path;
}

export function fullRunReport({
  inputs,
  deleted,
  unreached,
  untracked,
  record,
  reachConfirmed,
}: FullRunReasons) {
  const kinds: [string, string[]][] = [
    ['全件の入力', inputs],
    ['削除', deleted],
    ['依存先不明', unreached],
    ['未追跡', untracked],
  ];
  const parts = [
    ...kinds
      .filter(([, paths]) => paths.length > 0)
      .map(([kind, paths]) => `${kind}: ${paths.map(shownPath).join(', ')}`),
    ...(record === undefined ? [] : [record]),
  ];
  const lines = [`quality全件の理由: ${parts.join('; ')}`];
  if (untracked.length > 0 && reachConfirmed) {
    lines.push(
      '未追跡のファイルがどのテストにも届きません。テストが読まないファイルなら.gitignoreかignoredChangesに、テストが読むファイルならdependenciesに足してください',
    );
  }
  return lines;
}
