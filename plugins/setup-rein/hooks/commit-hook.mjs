// 生成元: thkt/rein scripts/build.ts。直接編集せず、正本を変更して再生成してください
import { spawnSync as spawnSync2 } from "node:child_process";
import { existsSync as existsSync4, realpathSync as realpathSync2 } from "node:fs";
import { dirname as dirname2, join as join3, resolve } from "node:path";
import { execFile, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function assertObject(value) {
  assert(isRecord(value), "オブジェクトが必要です");
}
function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}
function tryRead(read) {
  try {
    return read();
  } catch {
    return;
  }
}
function readObject(path) {
  const value = readJson(path);
  assertObject(value);
  return value;
}
function optionalObject(path) {
  return tryRead(() => readObject(path));
}
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
var bufferLimit = 64 * 1024 * 1024;
function gitSync(cwd, args, options) {
  return spawnSync("git", args, { cwd, encoding: "utf8", ...options });
}
function gitOutput(root, args, env) {
  const result = gitSync(root, args, { env });
  return result.status === 0 ? result.stdout.trim() : undefined;
}
import assert2 from "node:assert/strict";
import { existsSync as existsSync3, readdirSync, realpathSync } from "node:fs";
import { join as join2, relative as relative2, sep as sep2 } from "node:path";
var packageManagers = ["bun", "npm", "pnpm"];
var installedDirectory = "scripts/rein";
var runtimePath = `${installedDirectory}/runtime.mjs`;
var recorderPath = `${installedDirectory}/record-modules.ts`;
var improveTestsPath = `${installedDirectory}/improve-tests.md`;
var mutationPreloadPath = `${installedDirectory}/mutation-preload.ts`;
import { existsSync as existsSync2 } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
var names = {
  bun: "bun.lock",
  npm: "package-lock.json",
  yarn: "yarn.lock",
  pnpm: "pnpm-lock.yaml"
};
var lockfileNames = packageManagers.map((manager) => names[manager]);
function nearestLockfiles(root, top, ancestor) {
  for (let directory = root;; directory = dirname(directory)) {
    const files = Object.entries(names).flatMap(([manager, name]) => {
      const absolute = join(directory, name);
      const path = relative(root, absolute).split(sep).join("/");
      const found = directory !== root && ancestor ? ancestor(manager, path) : existsSync2(absolute);
      return found ? [{ manager, path }] : [];
    });
    if (files.length || directory === top || !directory.startsWith(top + sep)) {
      return { directory, files };
    }
  }
}
var rejectedManager = (reason) => ({ packageManager: null, reason });
function detectPackageManager(root, top, localDeclaration) {
  let declared = localDeclaration;
  const { directory, files } = nearestLockfiles(root, typeof declared === "string" ? root : top);
  let source = "package.json";
  let where = "";
  let inherited;
  if (directory !== root && files.length) {
    const local = relative2(root, directory).split(sep2).join("/");
    source = local + "/package.json";
    const manifest = join2(directory, "package.json");
    declared = undefined;
    if (existsSync3(manifest)) {
      try {
        declared = readObject(manifest).packageManager;
      } catch (error) {
        assert2.fail(`${source}を読めません: ${errorMessage(error)}`);
      }
    }
    where = `（${local}で判定）`;
    inherited = { lockfiles: files.map((file) => file.path), declared };
  }
  const names = files.map((file) => file.manager);
  if (typeof declared === "string") {
    const name = declared.split("@")[0];
    if (!name) {
      return rejectedManager(`${source}のpackageManagerの値「${declared}」からpackage managerを読み取れません`);
    }
    names.unshift(name);
  }
  const [hint, ...others] = new Set(names);
  if (hint === undefined) {
    return rejectedManager("package managerを判定できません。package.jsonのpackageManagerかlockfileが必要です");
  }
  if (others.length > 0) {
    return rejectedManager(`package managerの指定が競合しています: ${[hint, ...others].join(", ")}${where}`);
  }
  const packageManager = packageManagers.find((manager) => manager === hint);
  return packageManager === undefined ? rejectedManager(`${hint}には対応していません。対応するのは${packageManagers.join("・")}です${where}`) : { packageManager, inherited };
}
function packageScripts(root) {
  const pkg = optionalObject(join2(root, "package.json"));
  return isRecord(pkg?.scripts) ? pkg.scripts : {};
}
var configName = ".rein.json";
var outputLimit = 64 * 1024 * 1024;
var keptHeadLength = 2000;
var keptTailLength = 8000;
var reasonOutputLimit = keptHeadLength + keptTailLength;
var shellWord = String.raw`(?:'[^']*'|"[^"]*"|[^\s'"]+)`;
var gitCommitPattern = new RegExp(String.raw`^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*git((?:\s+-[Cc]\s+${shellWord})*)\s+commit(?:\s|$)`);
var gitOptionPattern = new RegExp(String.raw`\s+-([Cc])\s+(${shellWord})`, "g");
function unquoted(word) {
  return /^['"]/.test(word) ? word.slice(1, -1) : word;
}
function gitCommitIn(segment) {
  const match = gitCommitPattern.exec(segment);
  if (!match) {
    return;
  }
  const paths = [...String(match[1]).matchAll(gitOptionPattern)].filter((option) => option[1] === "C").map((option) => String(option[2]));
  return { segment, paths };
}
function findGitCommit(command) {
  const pending = [];
  for (const line of command.split(`
`)) {
    if (pending.length > 0) {
      if (line.replace(/^\t+/, "") === pending[0]) {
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
  return;
}
function targetDirectories(top) {
  const listed = gitOutput(top, [
    "ls-files",
    "--cached",
    "--others",
    "--exclude-standard",
    "-z",
    "--",
    configName,
    `*/${configName}`
  ]);
  const configs = [...new Set((listed ?? "").split("\x00"))].filter((path) => path.endsWith(configName) && existsSync4(join3(top, path)));
  return configs.map((path) => dirname2(path)).filter((directory) => typeof packageScripts(join3(top, directory))["check:feedback"] === "string").toSorted();
}
function shouldCheck(top, directory) {
  const status = gitOutput(top, ["status", "--porcelain", "--", directory], {
    ...process.env,
    GIT_LITERAL_PATHSPECS: "1"
  });
  if (status === "") {
    return false;
  }
  const config = optionalObject(join3(top, directory, configName));
  return config?.commitHook !== false;
}
function shortenedOutput(output, root, manager) {
  if (output.length <= reasonOutputLimit) {
    return output;
  }
  const omitted = output.length - reasonOutputLimit;
  const omission = `[check:feedbackの出力のうち、途中の${omitted}文字を省きました。全体は${root}で${manager} run check:feedbackを実行すると見られます]`;
  return [output.slice(0, keptHeadLength), omission, output.slice(-keptTailLength)].join(`
`);
}
function checkDirectory(top, directory, failures, notices) {
  const skip = (reason) => {
    notices.push(`rein commit hook: ${directory}のcheck:feedbackを実行しません: ${reason}`);
  };
  const root = join3(top, directory);
  const pkg = optionalObject(join3(root, "package.json"));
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
  const result = spawnSync2(manager, ["run", "check:feedback"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: outputLimit
  });
  if (result.error !== undefined && "code" in result.error && result.error.code === "ENOENT") {
    return skip(`${manager}を起動できません: ${result.error.message}`);
  }
  if (result.status === 0) {
    return;
  }
  const output = [result.stdout, result.stderr, result.error?.message].filter((part) => typeof part === "string" && part.length > 0).join(`
`);
  failures.push(`${directory}: check:feedbackが失敗しました
${shortenedOutput(output, root, manager)}`);
}
function writeOutput(output) {
  process.stdout.write(`${JSON.stringify(output)}
`);
}
function denyUndecidedTarget(segment) {
  writeOutput({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: `rein commit hook: -Cのパスに変数かコマンド置換があるため、commitの対象を決められません。パスを直接書いてください: ${segment}`
    }
  });
}
function main() {
  const input = optionalObject(0);
  if (!isRecord(input?.tool_input)) {
    return;
  }
  const command = input.tool_input.command;
  const commit = typeof command === "string" ? findGitCommit(command) : undefined;
  if (!commit) {
    return;
  }
  if (commit.paths.some((path) => /[$`]/.test(path))) {
    return denyUndecidedTarget(commit.segment);
  }
  const cwd = typeof input.cwd === "string" ? input.cwd : process.cwd();
  const found = gitOutput(resolve(cwd, ...commit.paths.map(unquoted)), [
    "rev-parse",
    "--show-toplevel"
  ]);
  if (!found) {
    return;
  }
  const top = realpathSync2(found);
  const directories = targetDirectories(top).filter((directory) => shouldCheck(top, directory));
  const failures = [];
  const notices = [];
  for (const directory of directories) {
    checkDirectory(top, directory, failures, notices);
  }
  if (failures.length === 0 && notices.length === 0) {
    return;
  }
  const notice = notices.join(`
`);
  const messages = notices.length ? { systemMessage: notice } : {};
  const decision = failures.length ? {
    permissionDecision: "deny",
    permissionDecisionReason: [...failures, ...notices.length ? [notice] : []].join(`

`)
  } : { additionalContext: notice };
  const hookSpecificOutput = { hookEventName: "PreToolUse", ...decision };
  writeOutput({ ...messages, hookSpecificOutput });
}
main();
