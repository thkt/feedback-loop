import { plugin } from 'bun';
import { afterAll } from 'bun:test';
import { parse } from 'es-module-lexer/js';
import fs, { appendFileSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import * as fsNamespace from 'node:fs';
import fsPromises from 'node:fs/promises';
import * as fsPromisesNamespace from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Bun 1.4.5のplugin()で読み込むモジュールをテストごとに記録します。
// onLoadはundefined返却を拒否するため、コードをUTF-8文字列とloaderで返します。

const recordDirVariable = 'FEEDBACK_LOOP_RECORD_DIR';
// テストファイルを起動した側が決めた持ち主です。子のbunは環境変数で引き継ぎます。
const recordOwnerVariable = 'FEEDBACK_LOOP_RECORD_TEST';

const recordedPattern = /^(?!.*[\\/]node_modules[\\/]).*\.(?:[cm]?[jt]sx?)$/;
const loaders = new Map<string, Bun.JavaScriptLoader>([
  ['ts', 'ts'],
  ['mts', 'ts'],
  ['cts', 'ts'],
  ['tsx', 'tsx'],
  ['js', 'js'],
  ['mjs', 'js'],
  ['cjs', 'js'],
  ['jsx', 'jsx'],
]);

const recordingModules = new Map([
  ['node:fs', 'feedback-loop-record:fs'],
  ['node:fs/promises', 'feedback-loop-record:fs/promises'],
]);
const readHook = Symbol.for('feedback-loop-record.read');

function recordingModule(specifier: string): string | undefined {
  return recordingModules.get(specifier.startsWith('node:') ? specifier : `node:${specifier}`);
}

function recordingModuleSource(specifier: string, names: string[]): string {
  const quoted = JSON.stringify(specifier);
  return [
    `import * as live from ${quoted};`,
    `const read = globalThis[Symbol.for(${JSON.stringify(readHook.description)})];`,
    `export * from ${quoted};`,
    `export { default } from ${quoted};`,
    ...names.map(
      (name) =>
        `export function ${name}(...args) { return read(${quoted}, live, ${JSON.stringify(name)}, this, args); }`,
    ),
  ].join('\n');
}
const readFunctions = [
  'readFile',
  'readFileSync',
  'createReadStream',
  'open',
  'openSync',
  'readdir',
  'readdirSync',
  'stat',
  'statSync',
  'lstat',
  'lstatSync',
  'exists',
  'existsSync',
  'access',
  'accessSync',
];

type RecordKind = 'module' | 'read' | 'incomplete';

export type RecordedInputs = {
  modules: Set<string>;
  reads: Set<string>;
  incomplete: boolean;
};

export function recorderEnv(
  env: NodeJS.ProcessEnv,
  recordDir: string,
  preloadPath: string,
): NodeJS.ProcessEnv {
  if (/\s/.test(preloadPath)) {
    throw new Error(
      `BUN_OPTIONS cannot carry a recorder path with whitespace / 空白を含む記録器のパスは渡せません: ${preloadPath}`,
    );
  }
  const preload = `--preload=${preloadPath}`;
  const options = (env.BUN_OPTIONS ?? '').split(/\s+/).filter(Boolean);
  const next: NodeJS.ProcessEnv = {
    ...env,
    BUN_OPTIONS: [...options.filter((o) => o !== preload), preload].join(' '),
    [recordDirVariable]: recordDir,
  };
  delete next[recordOwnerVariable];
  return next;
}

function recordLine(value: unknown): [string, string, RecordKind] | undefined {
  const items: unknown[] = Array.isArray(value) && value.length === 3 ? value : [];
  const [owner, path, kind] = items;
  return typeof owner === 'string' &&
    typeof path === 'string' &&
    (kind === 'module' || kind === 'read' || kind === 'incomplete')
    ? [owner, path, kind]
    : undefined;
}

export async function readRecords(recordDir: string): Promise<Map<string, RecordedInputs>> {
  const records = new Map<string, RecordedInputs>();
  for (const name of readdirSync(recordDir)) {
    if (!name.endsWith('.jsonl')) {
      continue;
    }
    const lines = readFileSync(join(recordDir, name), 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      const entry = recordLine(JSON.parse(line));
      if (entry === undefined) {
        throw new Error(`Invalid record line in ${join(recordDir, name)}: ${line}`);
      }
      const [owner, path, kind] = entry;
      const inputs = records.get(owner) ?? {
        modules: new Set<string>(),
        reads: new Set<string>(),
        incomplete: false,
      };
      if (kind === 'module') {
        inputs.modules.add(path);
      } else if (kind === 'read') {
        inputs.reads.add(path);
      } else {
        inputs.incomplete = true;
      }
      records.set(owner, inputs);
    }
  }
  return records;
}

function inputPath(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return resolve(process.cwd(), value);
  }
  if (value instanceof URL) {
    return value.protocol === 'file:' ? fileURLToPath(value) : undefined;
  }
  if (Buffer.isBuffer(value)) {
    return resolve(process.cwd(), value.toString());
  }
  return undefined;
}

type Callable = (this: unknown, ...args: unknown[]) => unknown;

function isCallable(value: unknown): value is Callable {
  return typeof value === 'function';
}

function recordingCall(original: Callable, onRead: (path: unknown) => void): Callable {
  return new Proxy(original, {
    apply(fn, thisArg: unknown, args: unknown[]) {
      onRead(args[0]);
      return fn.apply(thisArg, args);
    },
  });
}

function recordCalls(target: Record<string, unknown>, onRead: (path: unknown) => void) {
  for (const name of readFunctions) {
    const original = target[name];
    if (isCallable(original)) {
      target[name] = recordingCall(original, onRead);
    }
  }
}

function importsFs(source: string, loader: Bun.JavaScriptLoader): boolean | undefined {
  try {
    return new Bun.Transpiler({ loader })
      .scanImports(source)
      .some(
        (entry) =>
          (entry.kind === 'import-statement' || entry.kind === 'dynamic-import') &&
          recordingModule(entry.path) !== undefined,
      );
  } catch {
    return undefined;
  }
}

function rewriteFsImports(source: string): string | undefined {
  let imports;
  try {
    [imports] = parse(source);
  } catch {
    return undefined;
  }
  let rewritten = source;
  let replaced = 0;
  const targets = imports
    .filter(
      (entry) => typeof entry.specifier === 'string' && !('typeOnly' in entry && entry.typeOnly),
    )
    .toSorted((a, b) => b.start - a.start);
  for (const entry of targets) {
    const replacement = recordingModule(entry.specifier ?? '');
    if (replacement !== undefined) {
      const quoted = /^['"`]/.test(source.slice(entry.start, entry.start + 1));
      const start = quoted ? entry.start + 1 : entry.start;
      const end = quoted ? entry.end - 1 : entry.end;
      rewritten = rewritten.slice(0, start) + replacement + rewritten.slice(end);
      replaced += 1;
    }
  }
  return replaced > 0 ? rewritten : undefined;
}

function register(recordDir: string) {
  mkdirSync(recordDir, { recursive: true });
  // 後からテストがnode:fsをmockしても、記録器の読み書きを製品のI/O観測へ混ぜません。
  const readModule = readFileSync;
  const appendRecord = appendFileSync;
  // 起動したテストファイルが決めた持ち主を子のbunが受け取った場合は、子が読むテストファイルで持ち主を変えません。
  const inherited = process.env[recordOwnerVariable];
  const recordFile = join(recordDir, `${process.pid}.jsonl`);
  const written = new Set<string>();
  let owner = inherited;

  const record = (path: string, kind: RecordKind) => {
    if (owner !== undefined && isAbsolute(path) && !path.split(/[\\/]/).includes('node_modules')) {
      const line = JSON.stringify([owner, path, kind]);
      if (!written.has(line)) {
        written.add(line);
        appendRecord(recordFile, `${line}\n`);
      }
    }
  };
  const recordRead = (value: unknown) => {
    const path = inputPath(value);
    if (path !== undefined) {
      record(path, 'read');
    }
  };

  const originals = new Map<string, Record<string, unknown>>([
    ['node:fs', { ...fsNamespace }],
    ['node:fs/promises', { ...fsPromisesNamespace }],
  ]);
  let depth = 0;
  const callRecorded = (
    specifier: string,
    live: Record<string, unknown>,
    name: string,
    thisArg: unknown,
    args: unknown[],
  ): unknown => {
    const target = depth > 0 ? originals.get(specifier)?.[name] : live[name];
    if (!isCallable(target)) {
      throw new TypeError(`${specifier} has no function ${name}`);
    }
    if (depth === 0) {
      recordRead(args[0]);
    }
    depth += 1;
    try {
      return target.apply(thisArg, args);
    } finally {
      depth -= 1;
    }
  };
  Object.defineProperty(globalThis, readHook, { value: callRecorded });

  const fsObject: Record<string, unknown> = fs;
  const promisesObject: Record<string, unknown> = fsPromises;
  recordCalls(fsObject, recordRead);
  recordCalls(promisesObject, recordRead);
  const bunObject: Record<string, unknown> = Bun;
  const bunFile = bunObject.file;
  if (isCallable(bunFile)) {
    bunObject.file = recordingCall(bunFile, recordRead);
  }

  // JSONとTOMLはBun既定のloaderが読み、onLoadを通りません。テストの終わりに、読み込み済みのパスを記録します。
  const recordCachedData = () => {
    for (const path of Object.keys(createRequire(import.meta.url).cache)) {
      if (/\.(?:json|toml)$/.test(path)) {
        record(path, 'module');
      }
    }
  };
  // bun testの中で読み込まれたかを表します。持ち主にするのは、bun testが実行するテストファイルだけです。
  let inTestRunner = false;
  try {
    afterAll(() => {
      // 持ち主がないと記録が残らず、実行後の照合が原因を示さない診断で止まります。
      if (owner === undefined) {
        throw new Error(
          `No record owner for the running test file / 依存記録の持ち主を決められません: Bun.main=${Bun.main}, Bun ${Bun.version}`,
        );
      }
      recordCachedData();
    });
    inTestRunner = true;
  } catch (error) {
    // 同じpreloadを使う通常の子Bunにはテストのライフサイクルがありません。
    if (
      !(error instanceof Error) ||
      !error.message.startsWith('Cannot use afterAll() outside of the test runner.')
    ) {
      throw error;
    }
    process.on('exit', recordCachedData);
  }

  plugin({
    name: 'record-modules',
    setup(build) {
      for (const [specifier, original] of originals) {
        const names = readFunctions.filter((name) => isCallable(original[name]));
        build.module(recordingModules.get(specifier) ?? specifier, () => ({
          contents: recordingModuleSource(specifier, names),
          loader: 'js',
        }));
      }
      build.onLoad({ filter: recordedPattern }, (args) => {
        const path = args.path;
        // Bun 1.4.5のbun testでは、Bun.mainが実行中のテストファイルを指します。文書にない挙動で、記録のテストが確かめます。
        // テストがimportする別のテストファイルは、持ち主にしません。
        if (inherited === undefined && inTestRunner && path === Bun.main) {
          owner = path;
          process.env[recordOwnerVariable] = path;
        }
        record(path, 'module');
        const loader = loaders.get(path.slice(path.lastIndexOf('.') + 1));
        if (loader === undefined) {
          throw new Error(`No loader for recorded module: ${path}`);
        }
        const source = readModule(path, 'utf8');
        const scanned = importsFs(source, loader);
        if (scanned === undefined) {
          record(path, 'incomplete');
        }
        if (scanned !== true) {
          return { contents: source, loader };
        }
        const rewritten = rewriteFsImports(source);
        if (rewritten === undefined) {
          record(path, 'incomplete');
          return { contents: source, loader };
        }
        return { contents: rewritten, loader };
      });
    },
  });
}

const activeRecordDir = process.env[recordDirVariable];
if (activeRecordDir !== undefined && activeRecordDir !== '') {
  register(activeRecordDir);
}
