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
  /** Records after the `turn_context` lines, stamped `BODY_TS` unless they carry their own. */
  body?: readonly Record<string, unknown>[];
}

export const BODY_TS = '2026-08-20T08:01:00.000Z';

/** A rollout's text: `session_meta`, one `turn_context` per model, then `body`. */
export function codexRollout({
  id,
  cwd,
  cli = '0.0.0-test',
  models = ['gpt-test'],
  times = ['2026-08-20T08:00:00.000Z', '2026-08-20T08:05:00.000Z'],
  body = [],
}: RolloutSpec): string {
  const lines = [
    { type: 'session_meta', payload: { id, cwd, cli_version: cli } },
    ...models.map((model) => ({ type: 'turn_context', payload: { cwd, model } })),
  ];
  return [
    ...lines.map((line, i) => ({ timestamp: times[i], ...line })),
    ...body.map((line) => ({ timestamp: BODY_TS, ...line })),
  ]
    .map((line) => `${JSON.stringify(line)}\n`)
    .join('');
}

const item = (payload: Record<string, unknown>): Record<string, unknown> => ({
  type: 'response_item',
  payload,
});

const message = (role: string, type: string, text: string): Record<string, unknown> =>
  item({ type: 'message', role, content: [{ type, text }] });

export const prompt = (text: string) => message('user', 'input_text', text);
export const injected = () =>
  message(
    'user',
    'input_text',
    '<environment_context>\n  <shell>zsh</shell>\n</environment_context>',
  );
export const developer = (text: string) => message('developer', 'input_text', text);
export const reply = (text: string) => message('assistant', 'output_text', text);
export const reasoning = (summary: readonly unknown[] = []) =>
  item({ type: 'reasoning', summary, encrypted_content: 'invented-opaque' });
export const toolCall = (callId: string, input: string) =>
  item({ type: 'custom_tool_call', call_id: callId, name: 'exec', input, status: 'completed' });
export const toolOutput = (callId: string, text: string) =>
  item({
    type: 'custom_tool_call_output',
    call_id: callId,
    output: [{ type: 'input_text', text }],
  });
export const unknownItem = (type: string) => item({ type });

/** One model call's usage. `token_usage_record` repeats it and must add nothing. */
export const usage = (input: number, cached: number, output: number) => ({
  type: 'event_msg',
  payload: {
    type: 'token_count',
    info: {
      last_token_usage: {
        input_tokens: input,
        cached_input_tokens: cached,
        output_tokens: output,
        cache_write_input_tokens: 0,
      },
    },
  },
});
export const usageRecord = (input: number) => ({
  type: 'token_usage_record',
  payload: { usage: { input_tokens: input } },
});
export const nullUsage = () => ({
  type: 'event_msg',
  payload: { type: 'token_count', info: null },
});
