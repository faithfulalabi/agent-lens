import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readAgents, type PaseoAgent } from '../agents.js';

const PARENT = {
  id: 'agent-parent',
  provider: 'claude',
  createdAt: '2026-08-20T08:00:00.000Z',
  title: 'ignored',
  labels: {},
  lastStatus: 'running',
  archivedAt: null,
  config: { model: 'claude-opus-5' },
  runtimeInfo: { sessionId: 'runtime-session', model: 'claude-opus-5' },
  persistence: { sessionId: 'persisted-session' },
};

const PARENT_ROW: PaseoAgent = {
  agent_id: 'agent-parent',
  session_id: 'persisted-session',
  provider: 'claude',
  model: 'claude-opus-5',
  role: null,
  status: 'running',
  archived_at: null,
  parent_agent_id: null,
  created_at: '2026-08-20T08:00:00.000Z',
};

const CHILD = {
  id: 'agent-child',
  provider: 'antigravity',
  createdAt: '2026-08-20T08:01:00.000Z',
  labels: { role: 'critic', 'paseo.parent-agent-id': 'agent-parent', 'paseo.other': 'x' },
  lastStatus: 'closed',
  config: { model: 'gemini-x' },
  persistence: { sessionId: 'plugin:{"version":1,"data":{"sessionId":"inner"}}' },
};

const CHILD_ROW: PaseoAgent = {
  agent_id: 'agent-child',
  session_id: 'plugin:{"version":1,"data":{"sessionId":"inner"}}',
  provider: 'antigravity',
  model: 'gemini-x',
  role: 'critic',
  status: 'closed',
  archived_at: null,
  parent_agent_id: 'agent-parent',
  created_at: '2026-08-20T08:01:00.000Z',
};

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-lens-paseo-agents-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Paseo's layout: one folder per cwd slug under `agents/`. */
function writeAgents(files: Record<string, string>): string {
  const dir = join(root, 'agents', '-w-proj');
  mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  return root;
}

describe('readAgents maps exact fields and counts every malformed record', () => {
  it.each([
    ['a missing agents directory', undefined, { agents: [], skipped: 0 }],
    [
      'a full record, session id from persistence',
      { 'a.json': JSON.stringify(PARENT) },
      { agents: [PARENT_ROW], skipped: 0 },
    ],
    [
      'a record with only the runtime session id',
      { 'a.json': JSON.stringify({ ...PARENT, persistence: null }) },
      { agents: [{ ...PARENT_ROW, session_id: 'runtime-session' }], skipped: 0 },
    ],
    [
      'a child with a role and a parent label',
      { 'b.json': JSON.stringify(CHILD) },
      { agents: [CHILD_ROW], skipped: 0 },
    ],
    [
      'one good record among five malformed ones',
      {
        'a.json': JSON.stringify(PARENT),
        'b.json': '{not json',
        'c.json': '[]',
        'd.json': JSON.stringify({ ...PARENT, id: undefined }),
        'e.json': JSON.stringify({ ...PARENT, provider: 7 }),
        'f.json': JSON.stringify({ ...PARENT, createdAt: 7 }),
      },
      { agents: [PARENT_ROW], skipped: 5 },
    ],
    [
      'a non-json file, neither parsed nor counted',
      { 'a.json': JSON.stringify(PARENT), 'notes.txt': '{not json' },
      { agents: [PARENT_ROW], skipped: 0 },
    ],
  ])('%s', (_name, files, expected) => {
    const dir = files === undefined ? join(root, 'absent') : writeAgents(files);
    expect(readAgents(dir)).toEqual(expected);
  });
});
