import { expect } from 'bun:test';

export function expectOutputToContain(result: { output: string }, ...fragments: string[]) {
  for (const fragment of fragments) {
    expect(result.output).toContain(fragment);
  }
}

export function expectOutputNotToContain(result: { output: string }, ...fragments: string[]) {
  for (const fragment of fragments) {
    expect(result.output).not.toContain(fragment);
  }
}
