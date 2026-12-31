// Every `SELECT` the product runs. Sibling of `write.ts`, and the second half of
// the invariant `db/index.ts:18` states: no SQL exists outside `src/db/`.
// `__tests__/sql-one-door.test.ts` is what makes that a fact rather than a
// comment.
//
// **This module never projects.** `ensureProjectedFold` (`freshness.ts:163`) does
// `readdirSync` + `statSync` and can trigger a full reprojection; the caller
// must have run it before `readSessionHeader`/`readEventPage`/`readTurns`.
// `spec/data-model-v2.md:295` puts that gate on the route. Nothing here opens a
// file, and `fs-write-sites.test.ts` holds it to that.
//
// **Two rules carried over from `db/reads.ts:1-30`, one deliberately dropped:**
//
// 1. **Conditional predicate assembly, never a null-guard disjunction.** The
//    obvious way to write an optional filter destroys the plan invisibly:
//    measured, the null-guard form yields ONE clean plan row with no temp
//    b-tree, no join and byte-identical rows — so it passes every naive
//    assertion while never once touching `idx_sessions_project`. Terms are
//    pushed into a `where[]`/`params[]` pair instead, and the builders are
//    exported so `__tests__/read-plan.test.ts` can plan their exact text.
//
// 2. DROPPED. That file forbids an `id` tiebreaker because the plan-001 index
//    had no room for one. The v2 DDL puts `, id DESC` INTO both list indexes
//    (`schema.ts:134-137`), and the tiebreaker costs no temp b-tree.
//
// 3. **`null` becomes key-absent only where the wire shape declares the key
//    optional** — `agent_type`, `agent_description`, `spawn_depth`,
//    `parent_session_id` (`data-model-v2.md:302`). `est_cost` and `sub_est_cost`
//    are declared `number|null` and stay explicit `null`: NULL means UNPRICEABLE
//    model, never free (`write.ts:533-538`).
//
// `has_more` is a `LIMIT n+1` probe, never a `COUNT(*)`, and there is
// deliberately no `total`. The `sub_*` columns read back as their DDL defaults
// until task 4.1's second wave sums them; they are selected and returned as-is.

import type { DatabaseSync } from 'node:sqlite';
import type { Page } from '../shared/api.js';
import { PROJECTOR_VERSION } from '../transcript/version.js';

type SqlParam = string | number;

/** A statement and its bound parameters, in order. */
export interface SqlQuery {
  sql: string;
  params: SqlParam[];
}

// --- Wire shapes -----------------------------------------------------------
// `spec/data-model-v2.md:547-549` files these under a `shared/wire.ts` that no
// task creates. They live here until a browser-facing consumer needs them.

/** `GET /api/sessions` row. `live` is stamped by the server, never a column. */
export interface SessionRow {
  id: string;
  title: string | null;
  preview: string | null;
  project_path: string;
  /** The main repo when `project_path` is a known orchestrator workspace, else `project_path`. */
  project_root: string;
  git_branch: string | null;
  model: string | null;
  /** Every model this file used, most API calls first. `<synthetic>` never appears. */
  models: string[];
  harness: 'claude-code' | 'codex';
  harness_version: string | null;
  started_at: string;
  last_activity_at: string;
  turn_count: number;
  tool_call_count: number;
  error_count: number;
  tokens_in: number;
  tokens_out: number;
  tokens_cache_read: number;
  tokens_cache_write: number;
  est_cost: number | null;
  agent_count: number;
  sub_tool_call_count: number;
  sub_error_count: number;
  sub_tokens_in: number;
  sub_tokens_out: number;
  sub_tokens_cache_read: number;
  sub_tokens_cache_write: number;
  sub_est_cost: number | null;
  /** Every model the sidecar tree used, transitive, most calls first. `[]` until wave 2. */
  sub_models: string[];
  rollup_state: 'own' | 'complete';
  has_drift: boolean;
}

export interface ProjectSummary {
  path: string;
  session_count: number;
  last_activity_at: string;
}

/** `drift_json`, parsed. Every key is omitted at zero by the writer. */
export interface DriftCounts {
  unknown_line_types: Record<string, number>;
  unknown_block_types: Record<string, number>;
  unjoined_tool_uses: number;
  unresolved_spills: number;
}

export type ProjectionState = 'none' | 'ready' | 'failed' | 'empty';

export interface SessionProjection {
  state: ProjectionState;
  error?: string;
  projector_version: number | null;
  projected_at: string | null;
  drift: DriftCounts;
}

/** `GET /api/sessions/:id` header. The four sidecar keys are absent on a parent. */
export interface SessionDetailHeader extends SessionRow {
  /** The session's cwd. Same value as `project_path`, under the wire's name. */
  cwd: string;
  agent_type?: string;
  agent_description?: string;
  spawn_depth?: number;
  parent_session_id?: string;
  projection: SessionProjection;
}

export interface TurnRow {
  id: string;
  seq: number;
  kind: string;
  /** The `Agent` call a `task_notification` turn answers, else null. */
  parent_event_id: string | null;
  title: string;
  started_at: string;
  ended_at: string | null;
  duration_ms: number | null;
  duration_source: string | null;
  tokens_in: number;
  tokens_out: number;
  tokens_cache_read: number;
  tokens_cache_write: number;
  est_cost: number | null;
  tool_call_count: number;
  error_count: number;
  first_seq: number;
  last_seq: number;
}

export interface EventRow {
  id: string;
  turn_id: string;
  seq: number;
  kind: string;
  ts: string;
  request_id: string | null;
  block_index: number | null;
  name: string | null;
  status: string | null;
  duration_ms: number | null;
  duration_source: string | null;
  input: string | null;
  input_bytes: number | null;
  input_storage: string | null;
  /** The form the harness SENT. NULL means it agreed with `input`. */
  wire_input: string | null;
  wire_input_bytes: number | null;
  wire_input_storage: string | null;
  text: string | null;
  text_bytes: number | null;
  output_storage: string | null;
  spill_path: string | null;
  spill_bytes: number | null;
  model: string | null;
  tokens_in: number | null;
  tokens_out: number | null;
  tokens_cache_read: number | null;
  tokens_cache_write: number | null;
  est_cost: number | null;
  child_session_id: string | null;
  agent_type: string | null;
  agent_status: string | null;
  raw_type: string;
  raw_subtype: string | null;
  /** Images `GET /api/events/:id/images/:n` can serve, by ordinal. */
  image_count: number;
  /** The role the harness rendered this row's text in, verbatim. */
  rendered_role: string | null;
  /** Who decided a tool call's permission, and why, verbatim off its result line. */
  permission_source: string | null;
  permission_reason_type: string | null;
}

/**
 * The coordinates `GET /api/events/:id/content` dispatches on. No join, so the
 * archive path is a SECOND read — {@link readEventArchivePath}, keyed on
 * `session_id`.
 *
 * CORRECTED 2026-08-25 (task 4.4): this comment previously said the archive path
 * was "derivable from `session_id`". It is not. A top-level archive path is
 * `<root>/<slug>/<id>.jsonl` and the slug is not recoverable from the id;
 * `corpus/paths.ts` has `rowIdOf` and no inverse.
 */
export interface EventContentRow {
  id: string;
  session_id: string;
  block_index: number | null;
  input: string | null;
  input_bytes: number | null;
  input_storage: string | null;
  text: string | null;
  text_bytes: number | null;
  output_storage: string | null;
  spill_path: string | null;
  spill_bytes: number | null;
  src_offset: number;
  src_len: number;
  result_offset: number | null;
  result_len: number | null;
  result_block: number | null;
  image_count: number;
}

export interface SearchHit {
  session_id: string;
  session_title: string | null;
  project_path: string;
  turn_id: string;
  event_id: string;
  seq: number;
  kind: string;
  name: string | null;
  ts: string;
  snippet: string | null;
}

/** One projected session's raw drift text. The report aggregates in the mapper. */
export interface DriftRow {
  id: string;
  title: string | null;
  harness_version: string | null;
  drift_json: string;
}

// --- Pagination ------------------------------------------------------------

interface PageParams {
  limit: number;
  offset: number;
}

/** The tail every offset-paginated statement ends with. */
const PAGE_TAIL = ' LIMIT ? OFFSET ?';

/**
 * Bind {@link PAGE_TAIL}. Call AFTER every filter param — these are the two
 * trailing `?`s. The `+ 1` is the probe row {@link pageOf} slices back off.
 */
function pushPageParams(params: SqlParam[], page: PageParams): void {
  params.push(page.limit + 1, page.offset);
}

/** Run a `LIMIT n+1` query and fold the probe row into `has_more`. */
function pageOf<Row, T>(
  db: DatabaseSync,
  query: SqlQuery,
  map: (row: Row) => T,
  { limit, offset }: PageParams,
): Page<T> {
  const rows = db.prepare(query.sql).all(...query.params) as unknown as Row[];
  return {
    items: rows.slice(0, limit).map(map),
    limit,
    offset,
    has_more: rows.length > limit,
  };
}

// --- Session list ----------------------------------------------------------

export type SessionSort = 'recent' | 'cost' | 'tokens' | 'errors';

export interface SessionListQuery extends PageParams {
  project?: string;
  q?: string;
  sort?: SessionSort;
}

/**
 * Frozen: the ORDER BY expression is chosen by key, never interpolated from the
 * request string. Only `recent` rides an index — the DDL has no index on cost,
 * tokens or errors, so those three sort through a temp b-tree bounded by the
 * route's `MAX_LIMIT`. `tokens` is the non-cache total.
 */
const SORT_EXPRESSIONS: Readonly<Record<SessionSort, string>> = {
  recent: 'last_activity_at',
  cost: 'est_cost',
  tokens: '(tokens_in + tokens_out)',
  errors: 'error_count',
};

/**
 * The list columns, explicit. Never `SELECT *`: `schema.ts:8-10` records that a
 * silently dropped column is the exact failure this schema has already had.
 */
const SESSION_LIST_COLUMNS = `id, title, preview, project_path, project_root, git_branch, model, models, harness, harness_version,
     started_at, last_activity_at, turn_count, tool_call_count, error_count,
     tokens_in, tokens_out, tokens_cache_read, tokens_cache_write, est_cost,
     agent_count, sub_tool_call_count, sub_error_count, sub_tokens_in, sub_tokens_out,
     sub_tokens_cache_read, sub_tokens_cache_write, sub_est_cost, sub_models, rollup_state, drift_json`;

/** Keeps sidecars — 65% of the corpus by bytes — out of every list scan. */
const TOP_LEVEL_ONLY = 'parent_session_id IS NULL';

/** A clean session serializes to exactly this (`DriftCounter.serialize`). */
const NO_DRIFT = '{}';

/**
 * Drift buckets that change no event, turn or rollup, so they never raise the banner. That
 * includes a disagreement between corroborating fields, since only `message.model` is projected.
 */
export const FIELD_TIER_BUCKETS: ReadonlySet<string> = new Set([
  'requested_model_mismatch',
  'unknown_top_level_fields',
]);

/**
 * The banner's predicate, shared with `doctor`'s census. A bucket missing from
 * {@link FIELD_TIER_BUCKETS} counts as structural, so an untiered new one is loud.
 */
export function hasStructuralDrift(counts: object): boolean {
  return Object.keys(counts).some((bucket) => !FIELD_TIER_BUCKETS.has(bucket));
}

const Q_PREDICATE =
  "(COALESCE(title,'') || ' ' || COALESCE(preview,'') || ' ' || project_path) LIKE ? ESCAPE '\\'";

/**
 * Wrap `q` for a contains-match, escaping the two LIKE wildcards and the escape
 * character itself. ASCII-only case folding, which is SQLite's default `LIKE`.
 */
function likeContains(q: string): string {
  return `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

type SessionListDbRow = Omit<SessionRow, 'has_drift' | 'models' | 'sub_models'> & {
  drift_json: string;
  models: string;
  sub_models: string;
};

/** The stored `[[id, calls]]` pairs, ids only: the counts stay in the cache. */
function modelIdsOf(text: string): string[] {
  return (JSON.parse(text) as Array<[string, number]>).map(([id]) => id);
}

function toSessionRow(row: SessionListDbRow): SessionRow {
  const { drift_json, models, sub_models, ...rest } = row;
  return {
    ...rest,
    models: modelIdsOf(models),
    sub_models: modelIdsOf(sub_models),
    has_drift: drift_json !== NO_DRIFT && hasStructuralDrift(JSON.parse(drift_json) as object),
  };
}

/**
 * The session-list statement: `sessions` alone, explicit columns, no join and no
 * aggregate. Exported because the plan tests prepare this exact text.
 */
export function buildSessionListSql(query: SessionListQuery): SqlQuery {
  const where: string[] = [TOP_LEVEL_ONLY];
  const params: SqlParam[] = [];
  if (query.project !== undefined) {
    where.push('project_root = ?');
    params.push(query.project);
  }
  if (query.q !== undefined) {
    where.push(Q_PREDICATE);
    params.push(likeContains(query.q));
  }
  // Looked up by key, never interpolated. The explicit throw is for the caller
  // that skipped validation: without it an unknown key reaches SQLite as
  // `ORDER BY undefined` and fails with a confusing "no such column".
  const sort = query.sort ?? 'recent';
  const order = SORT_EXPRESSIONS[sort];
  if (order === undefined) throw new Error(`unknown sort: ${String(sort)}`);

  const sql =
    `SELECT ${SESSION_LIST_COLUMNS} FROM sessions WHERE ${where.join(' AND ')}` +
    ` ORDER BY ${order} DESC, id DESC${PAGE_TAIL}`;
  pushPageParams(params, query);
  return { sql, params };
}

/** One page of the session list — precomputed columns only, no file touched. */
export function readSessionList(db: DatabaseSync, query: SessionListQuery): Page<SessionRow> {
  return pageOf<SessionListDbRow, SessionRow>(db, buildSessionListSql(query), toSessionRow, query);
}

// --- Projects --------------------------------------------------------------

/** `GET /api/projects`. The one list the spec specifies as an aggregate. */
export function buildProjectsSql(): SqlQuery {
  return {
    sql:
      `SELECT project_root AS path, count(*) AS session_count,` +
      ` max(last_activity_at) AS last_activity_at FROM sessions WHERE ${TOP_LEVEL_ONLY}` +
      ` GROUP BY project_root ORDER BY last_activity_at DESC, path ASC`,
    params: [],
  };
}

export function readProjects(db: DatabaseSync): { items: ProjectSummary[] } {
  const query = buildProjectsSql();
  return { items: db.prepare(query.sql).all() as unknown as ProjectSummary[] };
}

// --- Detail header ---------------------------------------------------------

type SessionHeaderDbRow = SessionListDbRow & {
  agent_type: string | null;
  agent_description: string | null;
  spawn_depth: number | null;
  parent_session_id: string | null;
  projection_state: ProjectionState;
  projection_error: string | null;
  projector_version: number | null;
  projected_at: string | null;
};

const SESSION_HEADER_COLUMNS = `${SESSION_LIST_COLUMNS},
     agent_type, agent_description, spawn_depth, parent_session_id,
     projection_state, projection_error, projector_version, projected_at`;

function parseDrift(text: string): DriftCounts {
  const raw = JSON.parse(text) as Partial<DriftCounts>;
  return {
    unknown_line_types: raw.unknown_line_types ?? {},
    unknown_block_types: raw.unknown_block_types ?? {},
    unjoined_tool_uses: raw.unjoined_tool_uses ?? 0,
    unresolved_spills: raw.unresolved_spills ?? 0,
  };
}

function toDetailHeader(row: SessionHeaderDbRow): SessionDetailHeader {
  const {
    agent_type,
    agent_description,
    spawn_depth,
    parent_session_id,
    projection_state,
    projection_error,
    projector_version,
    projected_at,
    ...listRow
  } = row;

  const header: SessionDetailHeader = {
    ...toSessionRow(listRow),
    cwd: listRow.project_path,
    projection: {
      state: projection_state,
      projector_version,
      projected_at,
      drift: parseDrift(listRow.drift_json),
    },
  };
  if (projection_error !== null) header.projection.error = projection_error;
  if (agent_type !== null) header.agent_type = agent_type;
  if (agent_description !== null) header.agent_description = agent_description;
  if (spawn_depth !== null) header.spawn_depth = spawn_depth;
  if (parent_session_id !== null) header.parent_session_id = parent_session_id;
  return header;
}

/** The detail header. `undefined` when no such session is indexed. */
export function readSessionHeader(db: DatabaseSync, id: string): SessionDetailHeader | undefined {
  const row = db
    .prepare(`SELECT ${SESSION_HEADER_COLUMNS} FROM sessions WHERE id = ?`)
    .get(id) as unknown as SessionHeaderDbRow | undefined;
  return row === undefined ? undefined : toDetailHeader(row);
}

// --- Orchestrator agents ---------------------------------------------------

/** One orchestrator agent, with its session's label fields when one is indexed. */
export interface OrchestratorAgent {
  agent_id: string;
  session_id: string | null;
  parent_agent_id: string | null;
  provider: string;
  model: string | null;
  role: string | null;
  status: string | null;
  archived_at: string | null;
  created_at: string;
  /** `yes` = a session exists; `expired` = a Claude agent without one; else `not_yet`. */
  readable: 'yes' | 'expired' | 'not_yet';
  title: string | null;
  preview: string | null;
  project_path: string | null;
}

export type OrchestratorDetail = OrchestratorAgent & {
  name: string;
  parent: OrchestratorAgent | null;
  children: OrchestratorAgent[];
};

const AGENT_COLUMNS = `a.agent_id, a.session_id, a.parent_agent_id, a.provider, a.model, a.role,
     a.status, a.archived_at, a.created_at, s.title, s.preview, s.project_path,
     CASE WHEN s.id IS NOT NULL THEN 'yes' WHEN a.provider = 'claude' THEN 'expired'
          ELSE 'not_yet' END AS readable`;

const AGENT_JOIN = 'orchestrator_agents a LEFT JOIN sessions s ON s.id = a.session_id';

/** The agent record behind session `id`, its parent and its children. `null` if none. */
export function readOrchestrator(db: DatabaseSync, id: string): OrchestratorDetail | null {
  const self = db
    .prepare(
      `SELECT a.orchestrator AS name, ${AGENT_COLUMNS} FROM ${AGENT_JOIN}
       WHERE a.session_id = ? ORDER BY a.created_at DESC, a.agent_id LIMIT 1`,
    )
    .get(id) as unknown as (OrchestratorAgent & { name: string }) | undefined;
  if (self === undefined) return null;
  const parent =
    self.parent_agent_id === null
      ? undefined
      : (db
          .prepare(
            `SELECT ${AGENT_COLUMNS} FROM ${AGENT_JOIN} WHERE a.orchestrator = ? AND a.agent_id = ?`,
          )
          .get(self.name, self.parent_agent_id) as unknown as OrchestratorAgent | undefined);
  const children = db
    .prepare(
      `SELECT ${AGENT_COLUMNS} FROM ${AGENT_JOIN} WHERE a.orchestrator = ? AND a.parent_agent_id = ?
       ORDER BY a.created_at, a.agent_id`,
    )
    .all(self.name, self.agent_id) as unknown as OrchestratorAgent[];
  return { ...self, parent: parent ?? null, children };
}

/** Each session's agent role, picking the agent {@link readOrchestrator} picks. */
export function readOrchestratorRoles(
  db: DatabaseSync,
  ids: readonly string[],
): Map<string, string | null> {
  const roles = new Map<string, string | null>();
  if (ids.length === 0) return roles;
  const holes = ids.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT session_id, role FROM orchestrator_agents WHERE session_id IN (${holes})
       ORDER BY created_at DESC, agent_id`,
    )
    .all(...ids) as unknown as Array<{ session_id: string; role: string | null }>;
  for (const { session_id, role } of rows) if (!roles.has(session_id)) roles.set(session_id, role);
  return roles;
}

// --- Turns -----------------------------------------------------------------

const TURN_COLUMNS = `id, seq, kind, parent_event_id, title, started_at, ended_at, duration_ms, duration_source,
     tokens_in, tokens_out, tokens_cache_read, tokens_cache_write, est_cost,
     tool_call_count, error_count, first_seq, last_seq`;

/** Every turn, unpaginated: measured n=213 across 27 sessions. */
export function readTurns(db: DatabaseSync, session_id: string): TurnRow[] {
  return db
    .prepare(`SELECT ${TURN_COLUMNS} FROM turns WHERE session_id = ? ORDER BY seq`)
    .all(session_id) as unknown as TurnRow[];
}

// --- Event page ------------------------------------------------------------

const EVENT_COLUMNS = `id, turn_id, seq, kind, ts, request_id, block_index, name, status,
     duration_ms, duration_source, input, input_bytes, input_storage,
     wire_input, wire_input_bytes, wire_input_storage,
     text, text_bytes, output_storage, spill_path, spill_bytes,
     model, tokens_in, tokens_out, tokens_cache_read, tokens_cache_write, est_cost,
     child_session_id, agent_type, agent_status, raw_type, raw_subtype, image_count,
     json_extract(attrs, '$.renderedRole') AS rendered_role,
     json_extract(attrs, '$.permissionSource') AS permission_source,
     json_extract(attrs, '$.permissionReasonType') AS permission_reason_type`;

export interface EventPageQuery {
  from_seq: number;
  limit: number;
}

/** Cursor-paginated by `seq`, not by offset: `next_seq` is the live-tail cursor. */
export interface EventPage {
  items: EventRow[];
  next_seq: number;
  has_more: boolean;
}

/** Exported for the plan test. `seq >= ?` is what reaches `idx_events_session_seq`. */
export function buildEventPageSql(session_id: string, query: EventPageQuery): SqlQuery {
  return {
    sql:
      `SELECT ${EVENT_COLUMNS} FROM events WHERE session_id = ? AND seq >= ?` +
      ` ORDER BY seq LIMIT ?`,
    params: [session_id, query.from_seq, query.limit + 1],
  };
}

export function readEventPage(
  db: DatabaseSync,
  session_id: string,
  query: EventPageQuery,
): EventPage {
  const built = buildEventPageSql(session_id, query);
  const rows = db.prepare(built.sql).all(...built.params) as unknown as EventRow[];
  const items = rows.slice(0, query.limit);
  const last = items[items.length - 1];
  return {
    items,
    next_seq: last === undefined ? query.from_seq : last.seq + 1,
    has_more: rows.length > query.limit,
  };
}

// --- The live diff ---------------------------------------------------------
// Task 6.1's two readers. `status='running'` is emitted for every `tool_call`
// (`project/pipeline.ts:490`) and rewritten by the async-Agent back-patch
// (`project/tools.ts:185-204`), so "what stopped running" is a plain column
// diff taken either side of one reprojection — no projector change, and no
// second freshness key.

/** Every event of `session_id` still labelled `running`, in `seq` order. */
export function readRunningEventIds(db: DatabaseSync, session_id: string): string[] {
  const rows = db
    .prepare(`SELECT id FROM events WHERE session_id = ? AND status = 'running' ORDER BY seq`)
    .all(session_id) as unknown as { id: string }[];
  return rows.map((row) => row.id);
}

/**
 * The named events of one session, in `seq` order. Scoped by `session_id` as
 * well as by id so a caller cannot read another session's rows through it.
 */
export function readEventsByIds(
  db: DatabaseSync,
  session_id: string,
  ids: readonly string[],
): EventRow[] {
  if (ids.length === 0) return [];
  const holes = ids.map(() => '?').join(', ');
  return db
    .prepare(
      `SELECT ${EVENT_COLUMNS} FROM events WHERE session_id = ? AND id IN (${holes}) ORDER BY seq`,
    )
    .all(session_id, ...ids) as unknown as EventRow[];
}

// --- Event content ---------------------------------------------------------

export const EVENT_CONTENT_COLUMNS = `id, session_id, block_index, input, input_bytes, input_storage,
     text, text_bytes, output_storage, spill_path, spill_bytes,
     src_offset, src_len, result_offset, result_len, result_block, image_count`;

/** The row `resolveContent()` dispatches on. Task 4.4 owns turning it into bytes. */
export function readEventContentRow(
  db: DatabaseSync,
  event_id: string,
): EventContentRow | undefined {
  return db
    .prepare(`SELECT ${EVENT_CONTENT_COLUMNS} FROM events WHERE id = ?`)
    .get(event_id) as unknown as EventContentRow | undefined;
}

/** Where a session's bytes live, and whose sidecar it is. */
export interface EventArchive {
  archive_path: string;
  /** Non-null on a sidecar. It names the session whose `tool-results/` holds the
   *  spills, which is what a sidecar's own directory never does. */
  parent_session_id: string | null;
}

/**
 * The archive path an `events.src_offset` is relative to. A sidecar IS a
 * `sessions` row (`schema.ts:44`), so one lookup answers for both.
 */
export function readEventArchivePath(
  db: DatabaseSync,
  session_id: string,
): EventArchive | undefined {
  return db
    .prepare(`SELECT archive_path, parent_session_id FROM sessions WHERE id = ?`)
    .get(session_id) as unknown as EventArchive | undefined;
}

// --- Search ----------------------------------------------------------------

export interface SearchQuery {
  q: string;
  session?: string;
  limit: number;
}

// Column -1 spans EVERY indexed column. Measured: with column 0 a row whose only
// match is in `input` — every Bash-argument and Grep-pattern hit — renders a
// null snippet, so the search result shows no context at all.
const SNIPPET = `snippet(events_fts, -1, '<mark>', '</mark>', '…', 12)`;

// `spill_fts` column 3 is the body; the other four are UNINDEXED and never match.
const SPILL_SNIPPET = `snippet(spill_fts, 3, '<mark>', '</mark>', '…', 12)`;

/** `q` as one FTS5 string literal. Doubling `"` is FTS5's own escape. */
function ftsPhrase(q: string): string {
  return `"${q.replaceAll('"', '""')}"`;
}

/**
 * Which indexed rows a search may answer with.
 *
 * `events_fts` is external-content, so the WRITER cannot leave a row out — the
 * index must cover `events` exactly or `integrity-check` reports the database
 * malformed. So the filter lives here, on the read, and `db/write.ts` indexes
 * everything.
 *
 * `kind <> 'unknown'` drops harness-injected boilerplate. One reminder the
 * harness repeats on nearly every request is 48% of those rows, so without this
 * a string the user never wrote outranks every real hit. Stated on OUR kind
 * rather than the harness's record type, so this SQL names no harness
 * vocabulary. A row whose attrs name a file is the exception, so a session can
 * be found by a file it touched. Parenthesised so the OR cannot swallow the MATCH.
 */
const SEARCHABLE = `(e.kind <> 'unknown' OR json_extract(e.attrs, '$.filename') IS NOT NULL)`;

// The session clause goes on BOTH arms or neither: node:sqlite throws on a bound
// key the SQL lacks, so the SQL and the bind object come from one flag.
function searchSql(scoped: boolean): string {
  const scope = scoped ? ' AND e.session_id = :session' : '';
  const events =
    `SELECT e.session_id AS session_id, s.title AS session_title, s.project_path AS project_path,` +
    ` e.turn_id AS turn_id, e.id AS event_id, e.seq AS seq, e.kind AS kind, e.name AS name,` +
    ` e.ts AS ts, ${SNIPPET} AS snippet, rank AS score` +
    ` FROM events_fts JOIN events e ON e.rowid = events_fts.rowid` +
    ` JOIN sessions s ON s.id = e.session_id` +
    ` WHERE events_fts MATCH :q AND ${SEARCHABLE}${scope}`;
  // Joined on the LIVE pointer, so a row the reconcile has not reached never surfaces.
  const spills =
    `SELECT e.session_id, s.title, s.project_path, e.turn_id, e.id, e.seq, e.kind, e.name,` +
    ` e.ts, ${SPILL_SNIPPET}, rank` +
    ` FROM spill_fts JOIN events e ON e.id = spill_fts.event_id` +
    ` AND e.output_storage = 'spill' AND e.spill_path = spill_fts.spill_path` +
    ` JOIN sessions s ON s.id = e.session_id` +
    // No `SEARCHABLE` here, and that is not an omission: the join already
    // requires `output_storage = 'spill'`, which `project/tools.ts` sets only
    // while folding a tool result, so every row this arm can reach is a
    // `tool_call`. The predicate could never fire.
    ` WHERE spill_fts MATCH :q${scope}`;
  return (
    `SELECT session_id, session_title, project_path, turn_id, event_id, seq, kind, name, ts,` +
    ` snippet FROM (${events} UNION ALL ${spills}) ORDER BY score LIMIT :limit`
  );
}

/**
 * FTS5 over `events.text`, `events.input` and the spilled bodies in `spill_fts`.
 * `session` scopes to one session; without it this searches every PROJECTED
 * session, which is what {@link countUnprojected} reports the honest denominator
 * for. No dedup: a spill row's `text` is NULL, so it never matches `events_fts`.
 */
export function searchEvents(db: DatabaseSync, query: SearchQuery): SearchHit[] {
  const scoped = query.session !== undefined;
  const sql = searchSql(scoped);
  const run = (q: string): SearchHit[] =>
    db.prepare(sql).all({
      q,
      limit: query.limit,
      ...(scoped && { session: query.session }),
    }) as unknown as SearchHit[];

  try {
    return run(query.q);
  } catch {
    // `foo-bar`, `ENOENT:` and `*` are ordinary search terms AND invalid FTS5
    // expressions. Retry once as a literal phrase, which is what the user meant.
    // The raw arm runs first so `a OR b` and `text:done` keep operator meaning,
    // and a second throw propagates so a real fault still reaches `onError`.
    return run(ftsPhrase(query.q));
  }
}

/**
 * Sessions whose content is not in the index yet. `empty` is a tombstone — the
 * file projected nothing — so it is projected, not pending.
 *
 * NO `TOP_LEVEL_ONLY` HERE, DELIBERATELY: sidecars are 92.6% of the corpus and
 * their bodies are searchable, so this is the honest denominator for INDEXABLE
 * CONTENT rather than for rows any list shows. `readDriftRows` is ruled the same
 * way; change neither without the other.
 */
export function countUnprojected(db: DatabaseSync): number {
  const row = db
    .prepare(`SELECT count(*) AS n FROM sessions WHERE projection_state NOT IN ('ready', 'empty')`)
    .get() as unknown as { n: number };
  return row.n;
}

const WARMABLE_SQL = `SELECT id FROM sessions
  WHERE projection_state NOT IN ('ready', 'empty')
     OR projector_version IS NOT :version
  ORDER BY last_activity_at DESC, id DESC`;

/**
 * Everything the projector must re-read, newest first: never projected, failed,
 * or projected by a DIFFERENT projector. `POST /api/warm`'s queue and its
 * `queued` count are both this array, so the two cannot disagree.
 *
 * `IS NOT`, never `!=`: a never-projected row carries `projector_version NULL`,
 * and `!=` drops the NULL case silently.
 *
 * The version limb is the whole point. `markRollupComplete` (`write.ts:594`)
 * only ever moves `rollup_state` `'own'` -> `'complete'`, so the sweep's second
 * wave warms each tree once and structurally cannot revisit it, and the live
 * tick only sees sessions whose file moved. After a `PROJECTOR_VERSION` bump
 * every row stays `projection_state = 'ready'` with a stale version — invisible
 * to {@link countUnprojected}, reached by nothing else, and reprojected one at a
 * time inside whichever request opens it.
 *
 * NO `TOP_LEVEL_ONLY`, for founder ruling 3's reason: sidecars are 92.9% of the
 * corpus and the warm exists to project them too. This deliberately does NOT
 * share a predicate with {@link countUnprojected} — that counter is the SEARCH
 * denominator and stays frozen; this is a superset of it.
 */
export function readWarmableIds(db: DatabaseSync): string[] {
  const rows = db.prepare(WARMABLE_SQL).all({ version: PROJECTOR_VERSION }) as unknown as {
    id: string;
  }[];
  return rows.map((row) => row.id);
}

// --- Drift -----------------------------------------------------------------

/**
 * Raw rows for `GET /api/drift`. The per-`harness_version` tally and the
 * `unknown_*` merge happen in the mapper, which keeps this a plain row select
 * and keeps the reviewed `count(*)` allowlist honest.
 *
 * NO `TOP_LEVEL_ONLY` HERE, DELIBERATELY: drift is a property of parsed BYTES,
 * and a sidecar's bytes drift like any other. Same ruling as
 * {@link countUnprojected}; change neither without the other.
 */
export function readDriftRows(db: DatabaseSync): DriftRow[] {
  return db
    .prepare(
      `SELECT id, title, harness_version, drift_json FROM sessions
       WHERE projection_state = 'ready'`,
    )
    .all() as unknown as DriftRow[];
}

// --- Health ----------------------------------------------------------------

/** The three `GET /api/health` numbers that are counted rather than stored. */
export interface HealthCounts {
  sessions_indexed: number;
  sessions_projected: number;
  db_bytes: number;
}

/**
 * `projected` is the exact complement of {@link countUnprojected}, so the two
 * always sum to `sessions_indexed`. `db_bytes` comes from the page counters
 * rather than a `statSync`, which keeps `fs` as well as SQL out of the route.
 */
export function readHealthCounts(db: DatabaseSync): HealthCounts {
  const sessions = db
    .prepare(
      `SELECT count(*) AS sessions_indexed,
       coalesce(sum(projection_state IN ('ready', 'empty')), 0) AS sessions_projected
     FROM sessions`,
    )
    .get() as unknown as Omit<HealthCounts, 'db_bytes'>;
  const pages = db.prepare('PRAGMA page_count').get() as unknown as { page_count: number };
  const size = db.prepare('PRAGMA page_size').get() as unknown as { page_size: number };
  return { ...sessions, db_bytes: pages.page_count * size.page_size };
}

/**
 * Events in one session's projection, for what `POST .../reproject` reports it
 * wrote. There is no counterpart for turns because `sessions.turn_count` is a
 * column the projection already stamps.
 */
export function readEventCount(db: DatabaseSync, session_id: string): number {
  const row = db
    .prepare('SELECT count(*) AS n FROM events WHERE session_id = ?')
    .get(session_id) as unknown as { n: number };
  return row.n;
}

// --- Corpus sweep ----------------------------------------------------------
// Not wire shapes: these four serve `src/corpus/`, which walks the archive and
// diffs it against the rows below. They live here for the same reason the rest
// does — the one door.

/** The three freshness columns of one indexed session. */
export interface IndexedRow {
  archive_path: string;
  file_mtime_ms: number;
  file_size: number;
}

/** The whole Tier-A index in one query, keyed the way the walk diffs it. */
export function readIndexedFolds(db: DatabaseSync): Map<string, IndexedRow> {
  const rows = db
    .prepare('SELECT archive_path, file_mtime_ms, file_size FROM sessions')
    .all() as unknown as IndexedRow[];
  return new Map(rows.map((row) => [row.archive_path, row]));
}

/** One `meta` value. `undefined` when the key was never written. */
export function readMeta(db: DatabaseSync, key: string): string | undefined {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
    { value: string } | undefined;
  return row?.value;
}

const TREE_ROOTS_SQL = `SELECT id FROM sessions
  WHERE parent_session_id IS NULL AND rollup_state = 'own'
  ORDER BY last_activity_at DESC, id DESC`;

/** Top-level trees no sweep has rolled up yet, newest first. */
export function readTreeRoots(db: DatabaseSync): string[] {
  const rows = db.prepare(TREE_ROOTS_SQL).all() as unknown as { id: string }[];
  return rows.map((row) => row.id);
}

/** The direct children of one session — wave 2's breadth-first frontier. */
export function readChildSessionIds(db: DatabaseSync, session_id: string): string[] {
  const rows = db
    .prepare('SELECT id FROM sessions WHERE parent_session_id = ?')
    .all(session_id) as unknown as { id: string }[];
  return rows.map((row) => row.id);
}
