// The Codex door: the only module that names a field Codex chose. Pure: no file I/O, no SQL.

import { isoTs, obj, str } from '../transcript/accessors.js';

export interface CodexEnvelope {
  project_path: string;
  harness_version: string | undefined;
  started_at: string;
  last_activity_at: string;
  /** `[[model, turns]]`, most turns first, first-seen tiebreak. */
  models: Array<[string, number]>;
  model: string | undefined;
}

export type CodexEnvelopeFields = Partial<CodexEnvelope> & Pick<CodexEnvelope, 'models'>;

/** Fold parsed rollout records into their envelope. Every field but `models` may be absent. */
export function foldCodexRecords(records: readonly unknown[]): CodexEnvelopeFields {
  let project_path: string | undefined;
  let harness_version: string | undefined;
  let started_at: string | undefined;
  let last_activity_at: string | undefined;
  const turnsPerModel = new Map<string, number>();

  for (const record of records) {
    const line = obj(record, undefined);
    if (line === undefined) continue;
    const payload = obj(line.payload, undefined);

    if (line.type === 'session_meta' && project_path === undefined) {
      project_path = str(payload?.cwd, undefined);
      harness_version = str(payload?.cli_version, undefined);
    }
    const model = line.type === 'turn_context' ? str(payload?.model, undefined) : undefined;
    if (model !== undefined) turnsPerModel.set(model, (turnsPerModel.get(model) ?? 0) + 1);

    const at = isoTs(line.timestamp, undefined);
    if (at === undefined) continue;
    if (started_at === undefined || at < started_at) started_at = at;
    if (last_activity_at === undefined || at > last_activity_at) last_activity_at = at;
  }

  // `sort` is stable, so equal counts keep the Map's first-seen order.
  const models = [...turnsPerModel].sort((a, b) => b[1] - a[1]);
  return {
    project_path,
    harness_version,
    started_at,
    last_activity_at,
    models,
    model: models[0]?.[0],
  };
}

/**
 * Fold a rollout's text into its envelope. A line that does not parse is skipped, so a
 * partial trailing line from a live append is safe. `undefined` when no cwd or no timestamp.
 */
export function foldCodexEnvelope(text: string): CodexEnvelope | undefined {
  const records = text.split('\n').flatMap((raw) => {
    try {
      return [JSON.parse(raw) as unknown];
    } catch {
      return [];
    }
  });
  const { project_path, harness_version, started_at, last_activity_at, models, model } =
    foldCodexRecords(records);
  if (project_path === undefined || started_at === undefined || last_activity_at === undefined) {
    return undefined;
  }
  return { project_path, harness_version, started_at, last_activity_at, models, model };
}
