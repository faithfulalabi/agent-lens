// The one door to Paseo's `agents/<cwd-slug>/<id>.json` records. Read-only and
// never throws: a malformed record is skipped and counted, so the sweep goes on.

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { statSafeBig } from '../archive/paths.js';

/** One Paseo agent, in cache column names. */
export interface PaseoAgent {
  agent_id: string;
  session_id: string | null;
  provider: string;
  model: string | null;
  role: string | null;
  status: string | null;
  archived_at: string | null;
  parent_agent_id: string | null;
  created_at: string;
}

function agentsDir(paseoDir: string): string {
  return join(paseoDir, 'agents');
}

function agentFiles(paseoDir: string): string[] {
  try {
    return readdirSync(agentsDir(paseoDir), { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.json'))
      .sort();
  } catch {
    return [];
  }
}

/**
 * A hash of every record's `name:mtimeNs:size`. Per file, because Paseo replaces
 * a file atomically and the directory mtime alone can miss a rewrite.
 */
export function agentsStamp(paseoDir: string): string {
  const hash = createHash('sha256');
  for (const name of agentFiles(paseoDir)) {
    const stat = statSafeBig(join(agentsDir(paseoDir), name));
    hash.update(`${name}:${stat?.mtimeNs ?? 'absent'}:${stat?.size ?? 0}\n`);
  }
  return hash.digest('hex');
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

function toAgent(record: unknown): PaseoAgent | undefined {
  if (typeof record !== 'object' || record === null) return undefined;
  const {
    id,
    provider,
    createdAt,
    lastStatus,
    archivedAt,
    labels,
    config,
    persistence,
    runtimeInfo,
  } = record as Record<string, unknown>;
  if (!nonEmptyString(id) || !nonEmptyString(provider) || !nonEmptyString(createdAt)) {
    return undefined;
  }
  return {
    agent_id: id,
    session_id:
      stringOrNull(field(persistence, 'sessionId')) ??
      stringOrNull(field(runtimeInfo, 'sessionId')),
    provider,
    model: stringOrNull(field(config, 'model')),
    role: stringOrNull(field(labels, 'role')),
    status: stringOrNull(lastStatus),
    archived_at: stringOrNull(archivedAt),
    parent_agent_id: stringOrNull(field(labels, 'paseo.parent-agent-id')),
    created_at: createdAt,
  };
}

/** Every well-formed agent record, and how many `.json` files were not one. */
export function readAgents(paseoDir: string): { agents: PaseoAgent[]; skipped: number } {
  const agents: PaseoAgent[] = [];
  let skipped = 0;
  for (const name of agentFiles(paseoDir)) {
    let agent: PaseoAgent | undefined;
    try {
      agent = toAgent(JSON.parse(readFileSync(join(agentsDir(paseoDir), name), 'utf8')));
    } catch {
      agent = undefined;
    }
    if (agent === undefined) skipped += 1;
    else agents.push(agent);
  }
  return { agents, skipped };
}
