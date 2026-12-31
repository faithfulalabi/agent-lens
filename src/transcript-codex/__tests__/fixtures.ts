// Synthetic Codex rollouts. Every value is invented; never paste a real rollout line here.

export interface RolloutSpec {
  id: string;
  /** Omitted from `session_meta` when undefined. */
  cwd?: string;
  cli?: string;
  /** One `turn_context` line per entry, in order. */
  models?: readonly string[];
  /** One per line, `session_meta` first; a line past the end carries no timestamp. */
  times?: readonly string[];
}

/** A rollout's text: `session_meta`, then one `turn_context` per model, newline-terminated. */
export function codexRollout({
  id,
  cwd,
  cli = '0.0.0-test',
  models = ['gpt-test'],
  times = ['2026-08-20T08:00:00.000Z', '2026-08-20T08:05:00.000Z'],
}: RolloutSpec): string {
  const lines = [
    { type: 'session_meta', payload: { id, cwd, cli_version: cli } },
    ...models.map((model) => ({ type: 'turn_context', payload: { cwd, model } })),
  ];
  return lines.map((line, i) => `${JSON.stringify({ timestamp: times[i], ...line })}\n`).join('');
}
