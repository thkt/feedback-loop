import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { gitOutput } from './git.ts';
import { detectPackageManager, packageScripts } from './inspect.ts';
import { optionalObject, errorMessage, isRecord } from './values.ts';

const configName = '.rein.json';
const outputLimit = 64 * 1024 * 1024;
const keptHeadLength = 2000;
const keptTailLength = 8000;
const reasonOutputLimit = keptHeadLength + keptTailLength;

const shellWord = String.raw`(?:'[^']*'|"[^"]*"|[^\s'"]+)`;
const gitCommitPattern = new RegExp(
  String.raw`^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*git((?:\s+-[Cc]\s+${shellWord})*)\s+commit(?:\s|$)`,
);
const gitOptionPattern = new RegExp(String.raw`\s+-([Cc])\s+(${shellWord})`, 'g');

type GitCommit = { segment: string; paths: string[] };

function unquoted(word: string) {
  return /^['"]/.test(word) ? word.slice(1, -1) : word;
}

function gitCommitIn(segment: string): GitCommit | undefined {
  const match = gitCommitPattern.exec(segment);
  if (!match) {
    return undefined;
  }
  const paths = [...String(match[1]).matchAll(gitOptionPattern)]
    .filter((option) => option[1] === 'C')
    .map((option) => String(option[2]));
  return { segment, paths };
}

function findGitCommit(command: string) {
  const pending: string[] = [];
  for (const line of command.split('\n')) {
    if (pending.length > 0) {
      if (line.replace(/^\t+/, '') === pending[0]) {
        pending.shift();
      }
      continue;
    }
    for (const segment of line.split(/&&|\|\||[;|]/)) {
      const commit = gitCommitIn(segment.trim());
      if (commit) {
        return commit;
      }
    }
    for (const match of line.matchAll(/(?<!<)<<-?\s*(['"]?)([^\s'"<>;&|()]+)\1/g)) {
      pending.push(String(match[2]));
    }
  }
  return undefined;
}

function targetDirectories(top: string) {
  const listed = gitOutput(top, [
    'ls-files',
    '--cached',
    '--others',
    '--exclude-standard',
    '-z',
    '--',
    configName,
    `*/${configName}`,
  ]);
  const configs = [...new Set((listed ?? '').split('\0'))].filter(
    (path) => path.endsWith(configName) && existsSync(join(top, path)),
  );
  return configs
    .map((path) => dirname(path))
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

function writeOutput(output: Record<string, unknown>) {
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

function denyUndecidedTarget(segment: string) {
  writeOutput({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `rein commit hook: -Cのパスに変数かコマンド置換があるため、commitの対象を決められません。パスを直接書いてください: ${segment}`,
    },
  });
}

function main() {
  const input = optionalObject(0);
  if (!isRecord(input?.tool_input)) {
    return;
  }
  const command = input.tool_input.command;
  const commit = typeof command === 'string' ? findGitCommit(command) : undefined;
  if (!commit) {
    return;
  }
  if (commit.paths.some((path) => /[$`]/.test(path))) {
    return denyUndecidedTarget(commit.segment);
  }
  const cwd = typeof input.cwd === 'string' ? input.cwd : process.cwd();
  const found = gitOutput(resolve(cwd, ...commit.paths.map(unquoted)), [
    'rev-parse',
    '--show-toplevel',
  ]);
  if (!found) {
    return;
  }
  const top = realpathSync(found);
  const directories = targetDirectories(top).filter((directory) => shouldCheck(top, directory));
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
  const hookSpecificOutput = { hookEventName: 'PreToolUse', ...decision };
  writeOutput({ ...messages, hookSpecificOutput });
}

main();
