import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { FeedbackConfig } from './config.ts';
import { excludePattern } from './vitest.ts';

import { optionValues } from './values.ts';

const projectsMessage = 'test.projects を持つ Vitest の設定では、mutation を使えません';
const includeSourceMessage = 'test.includeSource を持つ Vitest の設定では、mutation を使えません';

const configNames = ['vitest.config', 'vite.config'];
const configExtensions = ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'];

function generatedConfig(repoConfig: string | undefined, include: string[]) {
  const load =
    repoConfig === undefined
      ? 'const loaded = {};\n'
      : `import loaded from ${JSON.stringify(repoConfig)};\n`;
  return `${load}export default async (env) => {
  const resolved = (await (typeof loaded === 'function' ? loaded(env) : loaded)) ?? {};
  if (resolved.test?.projects !== undefined) {
    throw new Error(${JSON.stringify(projectsMessage)});
  }
  if ((resolved.test?.includeSource ?? []).length > 0) {
    throw new Error(${JSON.stringify(includeSourceMessage)});
  }
  return { ...resolved, test: { ...resolved.test, include: ${JSON.stringify(include)} } };
};
`;
}

export function vitestRunnerArgs(root: string, config: FeedbackConfig) {
  let given: string | undefined;
  for (const { name, value } of optionValues(config.testArgs, '--config', '-c')) {
    assert(
      value && !value.startsWith('-'),
      `testArgs の ${name} に、Vitest の設定ファイルのパスがありません`,
    );
    given = value;
  }
  return (tests: string[], directory: string) => {
    const repoConfig =
      given === undefined
        ? configNames
            .flatMap((name) => configExtensions.map((ext) => join(root, name + '.' + ext)))
            .find((path) => existsSync(path))
        : resolve(root, given);
    const file = join(directory, 'vitest.config.mjs');
    writeFileSync(
      file,
      generatedConfig(
        repoConfig,
        tests.map((path) => excludePattern(root, path)),
      ),
    );
    return ['--runner', 'vitest', '--config', file];
  };
}
