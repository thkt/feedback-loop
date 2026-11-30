import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AffectedChanges } from './changes.ts';
import { recordsDirectory, treeState, writeAtomically } from './records.ts';
import { isRecord, stringRecord } from './values.ts';

const verifiedVersion = 1;
const verifiedFileName = 'verified.json';

type VerifiedRecord = { comparison: string; basis: string; files: Record<string, string> };

function readVerified(root: string): VerifiedRecord | undefined {
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(join(root, '.feedback-loop-records', verifiedFileName), 'utf8'),
    );
    if (
      !isRecord(parsed) ||
      parsed.version !== verifiedVersion ||
      typeof parsed.comparison !== 'string' ||
      typeof parsed.basis !== 'string'
    ) {
      return undefined;
    }
    return {
      comparison: parsed.comparison,
      basis: parsed.basis,
      files: stringRecord(parsed.files),
    };
  } catch {
    return undefined;
  }
}

function currentState(root: string, changes: AffectedChanges) {
  try {
    return treeState(root, changes.changed, changes.ancestorLockfiles);
  } catch {
    return undefined;
  }
}

export type VerifiedChanges = {
  unchanged: Set<string>;
  save: (paths: string[]) => void;
};

export function openVerified(root: string, changes: AffectedChanges): VerifiedChanges {
  const state = currentState(root, changes);
  if (state === undefined) {
    return { unchanged: new Set(), save: () => {} };
  }
  const recorded = readVerified(root);
  const recordedHashes =
    recorded?.comparison === changes.comparison && recorded.basis === state.basis
      ? recorded.files
      : {};
  const unchanged = new Set(
    changes.changed.filter((path) => {
      const hash = state.hashes.get(path);
      return hash !== 'unreadable' && hash === recordedHashes[path];
    }),
  );
  return {
    unchanged,
    save: (paths) => {
      const files = Object.fromEntries(
        paths.flatMap((path) => {
          const hash = state.hashes.get(path);
          return hash === undefined || hash === 'unreadable' ? [] : [[path, hash]];
        }),
      );
      const content = {
        version: verifiedVersion,
        comparison: changes.comparison,
        basis: state.basis,
        files,
      };
      writeAtomically(
        join(recordsDirectory(root), verifiedFileName),
        `${JSON.stringify(content, null, 2)}\n`,
      );
    },
  };
}
