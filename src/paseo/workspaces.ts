// The one door to Paseo's `projects/workspaces.json`. Read-only and never throws:
// a missing or malformed file yields no workspaces, so the sweep never fails on it.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { statSafeBig } from '../archive/paths.js';

/** A worktree cwd and the main repo it belongs to. */
export interface PaseoWorkspace {
  cwd: string;
  project_root: string;
}

function workspacesPath(paseoDir: string): string {
  return join(paseoDir, 'projects', 'workspaces.json');
}

/** The file's `mtimeNs:size`, or `'absent'`. Equal stamps mean an unchanged file. */
export function workspacesStamp(paseoDir: string): string {
  const stat = statSafeBig(workspacesPath(paseoDir));
  return stat === undefined ? 'absent' : `${stat.mtimeNs}:${stat.size}`;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

/**
 * Every entry with a non-empty `cwd` and `mainRepoRoot`. Archived entries stay.
 * A main checkout has `mainRepoRoot: null` and maps to itself, so it is skipped.
 */
export function readWorkspaces(paseoDir: string): PaseoWorkspace[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(workspacesPath(paseoDir), 'utf8'));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const rows: PaseoWorkspace[] = [];
  for (const entry of parsed as unknown[]) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { cwd, mainRepoRoot } = entry as Record<string, unknown>;
    if (nonEmptyString(cwd) && nonEmptyString(mainRepoRoot)) {
      rows.push({ cwd, project_root: mainRepoRoot });
    }
  }
  return rows;
}
