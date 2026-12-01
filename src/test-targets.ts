import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { classification } from './classification.ts';
import { readConfig } from './config.ts';
import type { FeedbackConfig } from './config.ts';
import type { Run } from './command.ts';
import { gitRoot } from './inspect.ts';
import { errorMessage, isRecord } from './values.ts';

type Unchecked = { unchecked: string };
type Executed = { status: number | null; stdout: string; stderr: string };

export type TestTargetOptions = {
  tsconfigs: string[];
  linter: string | undefined;
  lintPaths: string[];
};

const outputLimit = 1 << 30;

function execute(command: string, args: string[], cwd: string): Executed {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', maxBuffer: outputLimit });
  assert(!result.error, `${command}を起動できません: ${errorMessage(result.error)}`);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function finishedMessage(command: string, args: string[], result: Executed) {
  return `${[command, ...args].join(' ')}が終了${result.status ?? 'シグナル'}で終わりました\n${result.stdout}${result.stderr}`;
}

function succeeded(command: string, args: string[], cwd: string) {
  const result = execute(command, args, cwd);
  assert(result.status === 0, finishedMessage(command, args, result));
  return result.stdout;
}

function parseJson(text: string, source: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${source}の出力をJSONとして読めません: ${errorMessage(error)}\n${text}`, {
      cause: error,
    });
  }
}

function nearestBin(repo: string, top: string, name: string) {
  for (let directory = repo; ; directory = dirname(directory)) {
    const candidate = join(directory, 'node_modules/.bin', name);
    if (existsSync(candidate)) {
      return candidate;
    }
    if (directory === top || dirname(directory) === directory) {
      return undefined;
    }
  }
}

const canonical = (path: string) => (existsSync(path) ? realpathSync(path) : path);

function listedFiles(stdout: string) {
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => isAbsolute(line))
    .map(canonical);
}

function projectFile(base: string, path: string) {
  const target = resolve(base, path);
  return statSync(target, { throwIfNoEntry: false })?.isDirectory()
    ? join(target, 'tsconfig.json')
    : target;
}

function referencedProjects(tsc: string, project: string, repo: string) {
  const shown = parseJson(
    succeeded(tsc, ['--showConfig', '-p', project], repo),
    `tsc --showConfig -p ${project}`,
  );
  const references = isRecord(shown) && Array.isArray(shown.references) ? shown.references : [];
  return references.flatMap((reference: unknown) => {
    if (!isRecord(reference) || typeof reference.path !== 'string') {
      return [];
    }
    return [projectFile(dirname(project), reference.path)];
  });
}

function tscProjects(tsc: string, repo: string, tsconfigs: string[]) {
  const visited: string[] = [];
  const pending = tsconfigs.map((path) => projectFile(repo, path));
  for (let project = pending.shift(); project !== undefined; project = pending.shift()) {
    if (!visited.includes(project)) {
      visited.push(project);
      pending.push(...referencedProjects(tsc, project, repo));
    }
  }
  return visited;
}

function outsideOf(repo: string, tests: string[], listed: string[]) {
  const included = new Set(listed);
  return tests.filter((path) => !included.has(canonical(join(repo, path))));
}

function typecheck(
  repo: string,
  top: string,
  config: FeedbackConfig,
  tsconfigs: string[],
  tests: string[],
) {
  if (tsconfigs.length === 0) {
    return { unchecked: '型検査のtsconfigが指定されていません' } satisfies Unchecked;
  }
  const tsc = nearestBin(repo, top, 'tsc');
  if (tsc !== undefined) {
    const projects = tscProjects(tsc, repo, tsconfigs);
    const listed = projects.flatMap((project) =>
      listedFiles(succeeded(tsc, ['--listFilesOnly', '-p', project], repo)),
    );
    return {
      checker: 'tsc',
      tsconfigs: projects.map((project) => relative(repo, project)),
      outside: outsideOf(repo, tests, listed),
    };
  }
  if (config.runner !== 'bun') {
    return {
      unchecked:
        'node_modules/.bin/tscがなく、runnerがbunでないため、型検査の対象は確かめられません',
    } satisfies Unchecked;
  }
  const projects = [...new Set(tsconfigs.map((path) => projectFile(repo, path)))];
  const listed = projects.flatMap((project) =>
    listedFiles(
      succeeded('bun', ['check', '--no-script', '-b', '--listFilesOnly', '-p', project], repo),
    ),
  );
  return {
    checker: 'bun check',
    tsconfigs: projects.map((project) => relative(repo, project)),
    outside: outsideOf(repo, tests, listed),
  };
}

const linters: Record<
  string,
  { args: (path: string) => string[]; ignored: (result: Executed) => boolean }
> = {
  oxlint: {
    args: (path) => [path],
    ignored: (result) => result.stdout.includes('No files found to lint'),
  },
  biome: {
    args: (path) => ['lint', path],
    ignored: (result) => result.stderr.includes('These paths were provided but ignored'),
  },
  eslint: {
    args: (path) => [path],
    ignored: (result) => result.stdout.includes('File ignored because'),
  },
};

function enabledSeverity(value: unknown) {
  const severity: unknown = Array.isArray(value) ? value[0] : value;
  return severity !== 'off' && severity !== 0;
}

function eslintHasEnabledRule(bin: string, path: string, repo: string) {
  const printed = parseJson(
    succeeded(bin, ['--print-config', path], repo),
    `eslint --print-config ${path}`,
  );
  const rules = isRecord(printed) && isRecord(printed.rules) ? printed.rules : {};
  return Object.values(rules).some(enabledSeverity);
}

function linted(linter: string, bin: string, path: string, repo: string) {
  const definition = linters[linter];
  assert(definition);
  const args = definition.args(path);
  const result = execute(bin, args, repo);
  if (definition.ignored(result)) {
    return false;
  }
  assert(result.status === 0 || result.status === 1, finishedMessage(bin, args, result));
  return linter !== 'eslint' || eslintHasEnabledRule(bin, path, repo);
}

function lint(repo: string, top: string, options: TestTargetOptions, tests: string[]) {
  const { linter, lintPaths } = options;
  if (linter === undefined) {
    return { unchecked: 'lintのコマンドが指定されていません' } satisfies Unchecked;
  }
  if (!Object.hasOwn(linters, linter)) {
    return {
      unchecked: `${linter}の対象は確かめられません。確かめられるのはoxlint・ESLint・Biomeです`,
    } satisfies Unchecked;
  }
  const bin = nearestBin(repo, top, linter);
  if (bin === undefined) {
    return {
      unchecked: `node_modules/.bin/${linter}が見つからないため、lintの対象は確かめられません`,
    } satisfies Unchecked;
  }
  const roots = lintPaths.map((path) => resolve(repo, path));
  const covered = (path: string) => {
    const absolute = join(repo, path);
    return roots.some((root) => absolute === root || absolute.startsWith(root + sep));
  };
  return {
    linter,
    outside: tests.filter((path) => !covered(path) || !linted(linter, bin, path, repo)),
  };
}

export async function testTargets(repo: string, options: TestTargetOptions, run: Run) {
  assert(
    options.linter === undefined || options.lintPaths.length > 0,
    '--linterを指定するときは、lintのコマンドが検査するパスを--lint-pathで1つ以上指定してください',
  );
  assert(
    options.linter !== undefined || options.lintPaths.length === 0,
    '--lint-pathは--linterと一緒に指定してください',
  );
  for (const path of [...options.tsconfigs, ...options.lintPaths]) {
    assert(!isAbsolute(path), `--repoからの相対パスで指定してください: ${path}`);
  }
  const config = readConfig(repo);
  const { all } = await classification(repo, config, run);
  const top = gitRoot(repo);
  console.log(
    JSON.stringify({
      typecheck: typecheck(repo, top, config, options.tsconfigs, all),
      lint: lint(repo, top, options, all),
    }),
  );
}
