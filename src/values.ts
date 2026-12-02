import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function assertObject(value: unknown): asserts value is Record<string, unknown> {
  assert(isRecord(value), 'オブジェクトが必要です');
}

export function nonblank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(nonblank);
}

/** nameは診断に書く、値の出どころである。設定のキーなどを渡す。 */
export function assertStringArray(value: unknown, name: string): asserts value is string[] {
  assert(isStringArray(value), `${name}は空でない文字列の配列で指定してください`);
}

export function assertRepoRelativePath(path: string) {
  assert(
    !isAbsolute(path) &&
      !path.split('/').includes('..') &&
      !path.startsWith('./') &&
      !path.includes('\\'),
    `repo相対パスが必要です: ${path}`,
  );
}

export function nearestFile(root: string, name: string, top?: string) {
  for (let directory = root; ; directory = dirname(directory)) {
    const path = join(directory, name);
    if (existsSync(path)) {
      return path;
    }
    if (directory === top || directory === dirname(directory)) {
      return undefined;
    }
  }
}

export function existingText(path: string) {
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
}

export function readJson(path: string | number): unknown {
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function tryRead<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

export function readObject(path: string | number) {
  const value = readJson(path);
  assertObject(value);
  return value;
}

export function optionalObject(path: string | number) {
  return tryRead(() => readObject(path));
}

/** 値がすべて文字列のオブジェクトであることを確かめ、その写しを返す。 */
export function stringRecord(value: unknown): Record<string, string> {
  assertObject(value);
  const result: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    assert(typeof item === 'string', `${key}は文字列で指定してください`);
    result[key] = item;
  }
  return result;
}

/** name=value と name value の両方を、指定順に読む。欠けた値の扱いは各操作が決める。 */
export function* optionValues(args: string[], ...names: string[]) {
  for (const [index, arg] of args.entries()) {
    const equals = arg.indexOf('=');
    const name = equals < 0 ? arg : arg.slice(0, equals);
    if (names.includes(name)) {
      yield { name, value: equals < 0 ? args[index + 1] : arg.slice(equals + 1) };
    }
  }
}

/** シェルへ貼っても1つの引数として読まれる形にする。記号を含まない引数はそのまま返す。 */
export function shellQuote(argument: string) {
  return /^[\w./-]+$/.test(argument) ? argument : `'${argument.replaceAll("'", "'\\''")}'`;
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function hasErrorCode(error: unknown, code: string) {
  return error instanceof Error && 'code' in error && error.code === code;
}

export function sha256(body: string | Uint8Array) {
  return createHash('sha256').update(body).digest('hex');
}

function parseVersion(text: string | undefined) {
  return /^(\d+)\.(\d+)\.(\d+)/
    .exec(text ?? '')
    ?.slice(1)
    .map(Number);
}

/** 先頭のmajor.minor.patchを数値で比べる。読めないバージョンは満たさないと扱う。 */
export function versionAtLeast(version: string | undefined, minimum: string) {
  const [actual, required] = [parseVersion(version), parseVersion(minimum)];
  if (!actual || !required) {
    return false;
  }
  for (const [index, part] of required.entries()) {
    const found = actual[index] ?? 0;
    if (found !== part) {
      return found > part;
    }
  }
  return true;
}
