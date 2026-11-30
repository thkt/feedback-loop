import { expect } from 'bun:test';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { run, type Fixture } from './feedback-loop-batch.ts';
import { expectSuccess } from './command-exit.ts';
import { expectOutputToContain, expectOutputNotToContain } from './command-output.ts';

/** 影響先のない一時ファイルで全qualityを実行して依存記録を作り、変更のない状態へ戻す。 */
export async function recordEveryQuality(
  f: Fixture,
  expectedOutput?: string,
  env?: NodeJS.ProcessEnv,
) {
  await writeFile(join(f.repo, 'seed.txt'), 'seed\n');
  const result = expectSuccess(run(f, ['run', 'check:affected'], env));
  if (expectedOutput !== undefined) {
    expect(result.output).toContain(expectedOutput);
  }
  await rm(join(f.repo, 'seed.txt'));
}

export function expectPartialQuality(
  result: { output: string },
  count: number,
  passed: string[],
  absent: string[],
) {
  expectOutputToContain(result, ...passed);
  expectOutputNotToContain(result, ...absent);
  expect(result.output).toContain(`quality選択: ${count}`);
  expect(result.output).not.toContain('quality全件の理由:');
}
