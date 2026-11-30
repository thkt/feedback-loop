import { expect } from 'bun:test';

type CommandResult = { code: number | null; output: string };

export function expectSuccess<T extends CommandResult>(result: T): T {
  expect(result.code, result.output).toBe(0);
  return result;
}

export function expectFailure<T extends CommandResult>(result: T): T {
  expect(result.code, result.output).not.toBe(0);
  return result;
}
