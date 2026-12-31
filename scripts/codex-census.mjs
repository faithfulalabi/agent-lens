// A Codex rollout corpus's shape as names and counts, never a path or a value. Runs under bare node
// with no install. The only strings it prints are line types, key names, CLI versions and tag names.
//
// Usage: node scripts/codex-census.mjs [codexDir] [paseoDir]

import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const codexDir =
  process.argv[2] ??
  process.env.AGENT_LENS_CODEX_DIR ??
  (process.env.CODEX_HOME || join(homedir(), '.codex'));
const paseoDir = process.argv[3] ?? process.env.AGENT_LENS_PASEO_DIR ?? join(homedir(), '.paseo');

const ROLLOUT =
  /^rollout-.+-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TOKEN_KEYS = ['input_tokens', 'cached_input_tokens', 'output_tokens'];

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const bump = (counts, key, n = 1) => (counts[key] = (counts[key] ?? 0) + n);
const sorted = (value) =>
  isObject(value)
    ? Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((key) => [key, sorted(value[key])]),
      )
    : value;

const files = { sessions: 0, archived_sessions: 0 };
let lines = 0;
let unparseable = 0;
let unreadable = 0;
const types = {};
const byVersion = {};
const threadIds = new Set();

function blankTally() {
  return {
    files: 0,
    token_parity: { equal: 0, unequal: 0 },
    token_count_null_info: 0,
    token_count_back_to_back: 0,
    user_injected_tags: {},
    content_item_types: {},
    tool_output_shape: { function_call_output: {}, custom_tool_call_output: {} },
    line_types: { reasoning: 0, function_call: 0, function_call_output: 0 },
  };
}

function censusFile(text) {
  const tally = blankTally();
  let version = '(none)';
  const sums = [0, 0, 0];
  let total;
  let tokenCounts = 0;
  let outputSince = false;

  for (const raw of text.split('\n')) {
    if (raw === '') continue;
    let line;
    try {
      line = JSON.parse(raw);
    } catch {
      unparseable += 1;
      continue;
    }
    lines += 1;
    const payload = isObject(line?.payload) ? line.payload : {};
    const inner = typeof payload.type === 'string' ? payload.type : undefined;
    const label = `${line?.type ?? '<none>'}${inner === undefined ? '' : `:${inner}`}`;
    const entry = (types[label] ??= { lines: 0, keys: {} });
    entry.lines += 1;
    for (const key of Object.keys(payload)) bump(entry.keys, key);

    if (label === 'session_meta' && typeof payload.cli_version === 'string') {
      version = payload.cli_version;
    }
    if (line?.type === 'response_item') {
      if (inner in tally.line_types) tally.line_types[inner] += 1;
      if (inner in tally.tool_output_shape) {
        const shape =
          typeof payload.output === 'string'
            ? 'string'
            : Array.isArray(payload.output)
              ? 'array'
              : 'other';
        bump(tally.tool_output_shape[inner], shape);
      }
      const content = Array.isArray(payload.content) ? payload.content : [];
      if (inner === 'message') {
        const role = typeof payload.role === 'string' ? payload.role : '<none>';
        for (const item of content)
          bump((tally.content_item_types[role] ??= {}), String(item?.type));
        const tag = /^<([A-Za-z_][\w-]*)/.exec(content[0]?.text ?? '')?.[1];
        if (role === 'user' && tag !== undefined) bump(tally.user_injected_tags, tag);
      }
      const userMessage = inner === 'message' && payload.role === 'user';
      if (!userMessage && !inner?.endsWith('_output')) outputSince = true;
    }
    if (label === 'event_msg:token_count') {
      if (tokenCounts > 0 && !outputSince) tally.token_count_back_to_back += 1;
      tokenCounts += 1;
      outputSince = false;
      if (!isObject(payload.info)) {
        tally.token_count_null_info += 1;
        continue;
      }
      TOKEN_KEYS.forEach((key, i) => (sums[i] += payload.info.last_token_usage?.[key] ?? 0));
      total = payload.info.total_token_usage;
    }
  }

  if (total !== undefined) {
    const equal = TOKEN_KEYS.every((key, i) => (total?.[key] ?? 0) === sums[i]);
    tally.token_parity[equal ? 'equal' : 'unequal'] += 1;
  }
  tally.files += 1;
  merge((byVersion[version] ??= blankTally()), tally);
}

function merge(into, from) {
  for (const [key, value] of Object.entries(from)) {
    if (typeof value === 'number') bump(into, key, value);
    else merge((into[key] ??= {}), value);
  }
}

function walk(dir, top) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    if (dir !== join(codexDir, top)) unreadable += 1;
    return;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(path, top);
      continue;
    }
    const id = ROLLOUT.exec(entry.name)?.[1];
    if (!entry.isFile() || id === undefined) continue;
    try {
      censusFile(readFileSync(path, 'utf8'));
    } catch {
      unreadable += 1;
      continue;
    }
    files[top] += 1;
    threadIds.add(id);
  }
}

for (const top of Object.keys(files)) walk(join(codexDir, top), top);

// `persistence.sessionId ?? runtimeInfo.sessionId`, the same fields `src/paseo/agents.ts` reads.
const paseoIds = { plain_uuid: 0, wrapped: 0, missing: 0, matches_rollout: 0 };
const listOrEmpty = (dir) => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};
const agentsDir = join(paseoDir, 'agents');
for (const project of listOrEmpty(agentsDir)) {
  const dir = join(agentsDir, project);
  for (const name of listOrEmpty(dir)) {
    if (!name.endsWith('.json')) continue;
    let record;
    try {
      record = JSON.parse(readFileSync(join(dir, name), 'utf8'));
    } catch {
      continue;
    }
    if (record?.provider !== 'codex') continue;
    const id = record.persistence?.sessionId ?? record.runtimeInfo?.sessionId;
    if (typeof id !== 'string') bump(paseoIds, 'missing');
    else bump(paseoIds, UUID.test(id) ? 'plain_uuid' : 'wrapped');
    if (threadIds.has(id)) bump(paseoIds, 'matches_rollout');
  }
}

const census = {
  census: 1,
  files,
  lines,
  unparseable,
  unreadable,
  types: sorted(types),
  by_cli_version: sorted(byVersion),
  paseo_codex_session_ids: paseoIds,
};

process.stdout.write(`${JSON.stringify(census, null, 2)}\n`);
