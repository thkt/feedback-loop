import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gitOutput } from './git.ts';
import { detectPackageManager, packageScripts } from './inspect.ts';
import { configName, legacyNames } from './installed.ts';
import { optionalObject, errorMessage, isRecord } from './values.ts';
const outputLimit = 64 * 1024 * 1024;
const keptHeadLength = 2000;
const keptTailLength = 8000;
const reasonOutputLimit = keptHeadLength + keptTailLength;

function invokesGitCommit(command: string) {
  const pending: string[] = [];
  for (const line of command.split('\n')) {
    if (pending.length > 0) {
      if (line.replace(/^\t+/, '') === pending[0]) {
        pending.shift();
      }
      continue;
    }
    const commits = line
      .split(/&&|\|\||[;|]/)
      .some((segment) =>
        /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*git\s+commit(?:\s|$)/.test(segment.trim()),
      );
    if (commits) {
      return true;
    }
    for (const match of line.matchAll(/(?<!<)<<-?\s*(['"]?)([^\s'"<>;&|()]+)\1/g)) {
      pending.push(String(match[2]));
    }
  }
  return false;
}

function configDirectories(top: string) {
  const names = [configName, legacyNames.config];
  const listed = gitOutput(top, [
    'ls-files',
    '--cached',
    '--others',
    '--exclude-standard',
    '-z',
    '--',
    ...names.flatMap((name) => [name, `*/${name}`]),
  ]);
  const paths = [...new Set((listed ?? '').split('\0'))].filter((path) =>
    existsSync(join(top, path)),
  );
  const directories = (name: string) =>
    new Set(
      paths
        .filter((path) => path === name || path.endsWith(`/${name}`))
        .map((path) => dirname(path)),
    );
  return { current: directories(configName), legacy: directories(legacyNames.config) };
}

function legacyDirectories(top: string, { current, legacy }: ReturnType<typeof configDirectories>) {
  return [...legacy]
    .filter(
      (directory) =>
        !current.has(directory) &&
        optionalObject(join(top, directory, legacyNames.config))?.commitHook !== false,
    )
    .toSorted();
}

function targetDirectories(top: string, { current }: ReturnType<typeof configDirectories>) {
  return [...current]
    .filter(
      (directory) => typeof packageScripts(join(top, directory))['check:feedback'] === 'string',
    )
    .toSorted();
}

function shouldCheck(top: string, directory: string) {
  const status = gitOutput(top, ['status', '--porcelain', '--', directory], {
    ...process.env,
    GIT_LITERAL_PATHSPECS: '1',
  });
  if (status === '') {
    return false;
  }
  const config = optionalObject(join(top, directory, configName));
  return config?.commitHook !== false;
}

function shortenedOutput(output: string, root: string, manager: string) {
  if (output.length <= reasonOutputLimit) {
    return output;
  }
  const omitted = output.length - reasonOutputLimit;
  const omission = `[check:feedbackの出力のうち、途中の${omitted}文字を省きました。全体は${root}で${manager} run check:feedbackを実行すると見られます]`;
  return [output.slice(0, keptHeadLength), omission, output.slice(-keptTailLength)].join('\n');
}

function checkDirectory(top: string, directory: string, failures: string[], notices: string[]) {
  const skip = (reason: string) => {
    notices.push(`rein commit hook: ${directory}のcheck:feedbackを実行しません: ${reason}`);
  };
  const root = join(top, directory);
  const pkg = optionalObject(join(root, 'package.json'));
  let detected;
  try {
    detected = detectPackageManager(root, top, pkg?.packageManager);
  } catch (error) {
    return skip(errorMessage(error));
  }
  if (detected.packageManager === null) {
    return skip(detected.reason);
  }
  const manager = detected.packageManager;
  const result = spawnSync(manager, ['run', 'check:feedback'], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: outputLimit,
  });
  if (result.error !== undefined && 'code' in result.error && result.error.code === 'ENOENT') {
    return skip(`${manager}を起動できません: ${result.error.message}`);
  }
  if (result.status === 0) {
    return undefined;
  }
  const output = [result.stdout, result.stderr, result.error?.message]
    .filter((part) => typeof part === 'string' && part.length > 0)
    .join('\n');
  failures.push(
    `${directory}: check:feedbackが失敗しました\n${shortenedOutput(output, root, manager)}`,
  );
}

function writeOutput(
  messages: { systemMessage?: string },
  decision: Record<string, string | undefined>,
) {
  const hookSpecificOutput = { hookEventName: 'PreToolUse', ...decision };
  process.stdout.write(`${JSON.stringify({ ...messages, hookSpecificOutput })}\n`);
}

function main() {
  const input = optionalObject(0);
  if (!isRecord(input?.tool_input)) {
    return;
  }
  const command = input.tool_input.command;
  if (typeof command !== 'string' || !invokesGitCommit(command)) {
    return;
  }
  const cwd = typeof input.cwd === 'string' ? input.cwd : process.cwd();
  const found = gitOutput(cwd, ['rev-parse', '--show-toplevel']);
  if (!found) {
    return;
  }
  const top = realpathSync(found);
  const configs = configDirectories(top);
  const legacy = legacyDirectories(top, configs);
  if (legacy.length > 0) {
    const reasons = legacy.map(
      (directory) =>
        `${directory}: 旧名の${legacyNames.config}だけがあるため、check:feedbackを実行せずにcommitを止めました。setup-reinスキルでapply --updateを実行し、${configName}へ移してください`,
    );
    writeOutput({}, { permissionDecision: 'deny', permissionDecisionReason: reasons.join('\n\n') });
    return;
  }
  const directories = targetDirectories(top, configs).filter((directory) =>
    shouldCheck(top, directory),
  );
  const failures: string[] = [];
  const notices: string[] = [];
  for (const directory of directories) {
    checkDirectory(top, directory, failures, notices);
  }
  if (failures.length === 0 && notices.length === 0) {
    return;
  }
  const notice = notices.join('\n');
  const messages = notices.length ? { systemMessage: notice } : {};
  const decision = failures.length
    ? {
        permissionDecision: 'deny',
        permissionDecisionReason: [...failures, ...(notices.length ? [notice] : [])].join('\n\n'),
      }
    : { additionalContext: notice };
  writeOutput(messages, decision);
}

main();
