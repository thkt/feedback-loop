// These functions belong to modules imported from disposable, historical checkouts.
type ProbeFunction = (...args: any[]) => any;
export type HistoricalModule<K extends string> = Record<K, ProbeFunction>;
type CurrentRecords = typeof import('../src/records.ts');
type CurrentSession = ReturnType<CurrentRecords['openRecords']>;
type SavedInputs = Map<string, Set<string>>;
type LegacySession = {
  records:
    | { kind: 'usable'; records: SavedInputs; stale: number; reason?: never }
    | { kind: 'unusable'; reason: string; records?: never; stale?: never };
  inputsOf: CurrentSession['inputsOf'];
  save: (updates: {
    ran: SavedInputs;
    failed: string[];
    changedAfterRun: string[] | undefined;
  }) => void;
};
export type HistoricalSession = CurrentSession | LegacySession;
export type RecordsApi = {
  treeState: CurrentRecords['treeState'];
  openRecords: (...args: Parameters<CurrentRecords['openRecords']>) => HistoricalSession;
};
type ListingWorkspace = { root: string; top: string; ignored: (path: string) => boolean };
type InputKind = 'module' | 'read' | 'list' | 'tree';
type ProbeExports = {
  operations: Record<'affected' | 'changed', (root: string, args: string[]) => Promise<unknown>>;
  fileReaders: string[];
  readKind: (name: string, options: unknown) => InputKind;
  recordLine: (line: string, file: string) => [string, string, InputKind];
  recordedPattern: RegExp;
  loaders: Map<string, Bun.Loader>;
  moduleLoader: (path: string) => Bun.Loader;
  specialTypes: Map<number, string>;
  listedNames: (workspace: ListingWorkspace, absolute: string) => { name: string }[];
  treePaths: (workspace: ListingWorkspace, absolute: string) => string[];
  listedPaths: (workspace: ListingWorkspace, absolute: string, kind: 'list' | 'tree') => string[];
  batches: (files: string[]) => Iterable<string[]>;
  invokesGitCommit: (command: string) => boolean;
  callsOperation: (script: unknown, operation: string) => boolean;
  retryCommand: (root: string, operation: string, options: string[]) => string;
  changedRequest: (args: string[]) => unknown;
  mutationRequest: (args: string[]) => unknown;
  jsonRequested: (args: string[]) => boolean;
  testTimeoutMs: (args: string[]) => number;
  bunTestFiles: (root: string) => string[];
  exitStatus: (value: unknown) => { code: number | null; signal: NodeJS.Signals | null };
};
type Probe<K extends string> = {
  [Name in K]: Name extends keyof ProbeExports ? ProbeExports[Name] : ProbeFunction;
};
export type ProofContext = {
  temp: string;
  baseline: string;
  sources: [string, string];
  expose: <K extends string>(
    directory: string,
    file: string,
    symbols: K[],
    stopBefore?: string,
  ) => Promise<Probe<K>>;
  original: RecordsApi;
  current: typeof import('../src/records.ts');
};
export type OldState = { status: string; modules?: Set<string> };
export type Change = { path: string; targets: string[] };
