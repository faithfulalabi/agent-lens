import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readWorkspaces } from '../workspaces.js';

const GOOD = { cwd: '/w/wt', kind: 'worktree', mainRepoRoot: '/w/main' };
const GOOD_ROW = { cwd: '/w/wt', project_root: '/w/main' };

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-lens-paseo-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeFile(body: string): string {
  mkdirSync(join(root, 'projects'), { recursive: true });
  writeFileSync(join(root, 'projects', 'workspaces.json'), body);
  return root;
}

describe('readWorkspaces never throws and drops only the bad entry', () => {
  it.each([
    ['a missing directory', undefined, []],
    ['non-JSON text', '{not json', []],
    ['an object instead of an array', JSON.stringify(GOOD), []],
    ['an entry with no cwd', JSON.stringify([GOOD, { mainRepoRoot: '/w/main' }]), [GOOD_ROW]],
    [
      'a numeric mainRepoRoot',
      JSON.stringify([GOOD, { cwd: '/w/x', mainRepoRoot: 7 }]),
      [GOOD_ROW],
    ],
    [
      'an empty mainRepoRoot',
      JSON.stringify([GOOD, { cwd: '/w/x', mainRepoRoot: '' }]),
      [GOOD_ROW],
    ],
    [
      'a local_checkout with a null mainRepoRoot',
      JSON.stringify([{ cwd: '/w/main', kind: 'local_checkout', mainRepoRoot: null }, GOOD]),
      [GOOD_ROW],
    ],
    ['a non-object entry', JSON.stringify([null, 'x', GOOD]), [GOOD_ROW]],
  ])('%s', (_name, body, expected) => {
    const dir = body === undefined ? join(root, 'absent') : writeFile(body);
    expect(readWorkspaces(dir)).toEqual(expected);
  });
});
