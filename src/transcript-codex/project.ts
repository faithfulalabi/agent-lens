// The Codex projector: rollout lines in, the shared `Projection` out. Pure, like `runPipeline`.
// Every type, tag and item name below comes from the census, never from memory: a shape it
// has not seen lands as a counted `unknown` row.

import { arr, isoTs, num, obj, str } from '../transcript/accessors.js';
import type { ParsedLine } from '../transcript/line.js';
import {
  epochMs,
  type EventKind,
  type PipelineContext,
  type ProjectedEvent,
  type ProjectedTurn,
  type Projection,
} from '../project/pipeline.js';
import {
  joinToolCalls,
  NO_INPUT,
  NO_WIRE_INPUT,
  toolInput,
  type ToolResult,
} from '../project/tools.js';
import { foldCodexRecords } from './envelope.js';

/** Lines that render nothing. The envelope fold reads the first two. */
const BOOKKEEPING = new Set([
  'session_meta',
  'turn_context',
  'world_state',
  'token_usage_record',
  'response_item:additional_tools',
  'response_item:configuration_update',
  'event_msg:task_started',
  'event_msg:task_complete',
  'event_msg:item_completed',
  'event_msg:thread_settings_applied',
]);

/** User-role text that the harness injected, not the human typed. */
const INJECTED_TAGS = ['<environment_context>'];

const MAX_TITLE_CHARS = 200;

const NO_FIELDS: Readonly<Record<string, unknown>> = Object.freeze({});

type Line = Pick<ParsedLine, 'raw' | 'byte_offset' | 'byte_length'>;

interface Usage {
  input: number;
  cached: number;
  output: number;
}

const MODEL_OUTPUT: ReadonlySet<EventKind> = new Set(['text', 'tool_call', 'thinking']);

/** `type` alone, or `type:payload.type` — the census's key, and the drift key. */
function rawTypeOf(raw: Readonly<Record<string, unknown>>): string {
  const type = str(raw.type, '');
  const sub = str(obj(raw.payload, undefined)?.type, undefined);
  return sub === undefined ? type : `${type}:${sub}`;
}

function texts(items: readonly unknown[], type: string): string {
  return items
    .flatMap((entry) => {
      const item = obj(entry, undefined);
      return item?.type === type ? [str(item.text, '')] : [];
    })
    .join('\n');
}

/** Project one rollout. `ctx.drift` is the one argument this call writes to. */
export function projectCodex(lines: readonly Line[], ctx: PipelineContext): Projection {
  const events: ProjectedEvent[] = [];
  const groups: { title: string; events: ProjectedEvent[] }[] = [];
  let group: (typeof groups)[number] = { title: '', events: [] };
  const results = new Map<string, ToolResult>();
  let model: string | undefined;
  let preview: string | undefined;

  // The token target: the first model output since the last usage, else the latest one.
  let firstSinceUsage: ProjectedEvent | undefined;
  let latestOutput: ProjectedEvent | undefined;
  let held: Usage | undefined;

  const addUsage = (event: ProjectedEvent, usage: Usage): void => {
    const fresh = usage.input - usage.cached;
    event.tokens_in = (event.tokens_in ?? 0) + (fresh > 0 ? fresh : 0);
    event.tokens_cache_read = (event.tokens_cache_read ?? 0) + usage.cached;
    event.tokens_out = (event.tokens_out ?? 0) + usage.output;
    event.tokens_cache_write = 0;
    event.model ??= model;
  };

  for (const line of lines) {
    const payload = obj(line.raw.payload, NO_FIELDS);
    const rawType = rawTypeOf(line.raw);
    const ts = isoTs(line.raw.timestamp, '');

    const emit = (kind: EventKind, fields: Partial<ProjectedEvent> = {}): void => {
      const index = fields.block_index ?? 0;
      const event: ProjectedEvent = {
        id: `${ctx.session_id}:${line.byte_offset}:${index}`,
        session_id: ctx.session_id,
        turn_id: '',
        seq: events.length,
        kind,
        ts,
        request_id: undefined,
        block_index: index,
        name: undefined,
        status: undefined,
        duration_ms: undefined,
        duration_source: undefined,
        child_session_id: undefined,
        agent_type: undefined,
        ...NO_INPUT,
        ...NO_WIRE_INPUT,
        text: undefined,
        text_bytes: undefined,
        output_storage: undefined,
        spill_path: undefined,
        agent_status: undefined,
        src_offset: line.byte_offset,
        src_len: line.byte_length,
        result_offset: undefined,
        result_len: undefined,
        result_block: undefined,
        image_count: 0,
        model: undefined,
        tokens_in: undefined,
        tokens_out: undefined,
        tokens_cache_read: undefined,
        tokens_cache_write: undefined,
        tokens_cache_write_1h: undefined,
        raw_type: rawType,
        raw_subtype: undefined,
        attrs: '{}',
        ...fields,
      };
      events.push(event);
      if (group.events.length === 0) groups.push(group);
      group.events.push(event);
      if (MODEL_OUTPUT.has(kind)) {
        firstSinceUsage ??= event;
        latestOutput = event;
        if (held !== undefined) addUsage(event, held);
        held = undefined;
      }
    };

    const unknownItem = (entry: unknown, index: number): void => {
      const type = str(obj(entry, undefined)?.type, 'non-object');
      ctx.drift.noteUnknownBlock(type);
      emit('unknown', { block_index: index, raw_type: type });
    };

    if (line.raw.type === 'turn_context') model = str(payload.model, model);

    if (rawType === 'event_msg:token_count') {
      const last = obj(obj(payload.info, undefined)?.last_token_usage, undefined);
      if (last === undefined) continue;
      const usage = {
        input: num(last.input_tokens, 0),
        cached: num(last.cached_input_tokens, 0),
        output: num(last.output_tokens, 0),
      };
      const target = firstSinceUsage ?? latestOutput;
      if (target !== undefined) addUsage(target, usage);
      else
        held = {
          input: (held?.input ?? 0) + usage.input,
          cached: (held?.cached ?? 0) + usage.cached,
          output: (held?.output ?? 0) + usage.output,
        };
      firstSinceUsage = undefined;
      continue;
    }
    if (BOOKKEEPING.has(rawType)) continue;

    if (rawType === 'response_item:message') {
      const role = payload.role;
      // Codex's own system prompt. It also holds local paths, so it never renders.
      if (role === 'developer' || role === 'system') continue;
      if (role === 'user' || role === 'assistant') {
        const itemType = role === 'user' ? 'input_text' : 'output_text';
        const content = arr(payload.content, []);
        if (role === 'user') {
          const text = texts(content, itemType);
          if (INJECTED_TAGS.some((tag) => text.startsWith(tag))) {
            emit('unknown', { text, attrs: JSON.stringify({ renderedRole: 'user' }) });
            continue;
          }
          group = { title: text.slice(0, MAX_TITLE_CHARS), events: [] };
          if (text !== '') preview ??= group.title;
        }
        for (const [index, entry] of content.entries()) {
          const item = obj(entry, undefined);
          if (item?.type !== itemType) {
            unknownItem(entry, index);
            continue;
          }
          emit(role === 'user' ? 'prompt' : 'text', {
            block_index: index,
            text: str(item.text, ''),
          });
        }
        continue;
      }
    }
    if (rawType === 'response_item:reasoning') {
      // The census sees an empty `summary` and opaque `encrypted_content`: the UI says so.
      emit('thinking');
      for (const [index, entry] of arr(payload.summary, []).entries())
        unknownItem(entry, index + 1);
      continue;
    }

    const callId = str(payload.call_id, '');
    if (rawType === 'response_item:custom_tool_call') {
      emit('tool_call', {
        ...(callId === '' ? {} : { id: `${ctx.session_id}:${callId}` }),
        name: str(payload.name, undefined),
        ...toolInput(str(payload.input, undefined)),
        status: 'running',
        output_storage: 'absent',
      });
      continue;
    }

    if (rawType === 'response_item:custom_tool_call_output') {
      const output = arr(payload.output, undefined);
      if (output === undefined) ctx.drift.noteUnknownBlock(typeof payload.output);
      for (const entry of output ?? []) {
        const type = str(obj(entry, undefined)?.type, 'non-object');
        if (type !== 'input_text') ctx.drift.noteUnknownBlock(type);
      }
      const id = `${ctx.session_id}:${callId}`;
      if (callId !== '' && !results.has(id)) {
        results.set(id, {
          text: texts(output ?? [], 'input_text'),
          is_error: false,
          denial: undefined,
          decision: undefined,
          grounds: { source: undefined, reasonType: undefined },
          launch: undefined,
          ts,
          result_offset: line.byte_offset,
          result_len: line.byte_length,
          result_block: 0,
          image_count: 0,
        });
      }
      continue;
    }

    ctx.drift.noteUnknownType(rawType);
    emit('unknown');
  }

  const turns: ProjectedTurn[] = [];
  for (const { title, events: own } of groups) {
    const seq = turns.length;
    const id = `${ctx.session_id}:${seq}`;
    for (const event of own) event.turn_id = id;
    const stamps = own.map((event) => event.ts).filter((stamp) => stamp !== '');
    const started_at = stamps.reduce((a, b) => (a < b ? a : b), stamps[0] ?? '');
    const ended_at = stamps.reduce((a, b) => (a > b ? a : b), stamps[0] ?? '');
    const total = (of: (event: ProjectedEvent) => number | undefined): number =>
      own.reduce((sum, event) => sum + (of(event) ?? 0), 0);
    turns.push({
      id,
      session_id: ctx.session_id,
      seq,
      kind: own[0]!.kind === 'prompt' ? 'human' : 'system',
      parent_event_id: undefined,
      title,
      started_at,
      ended_at,
      duration_ms: stamps.length === 0 ? undefined : epochMs(ended_at) - epochMs(started_at),
      duration_source: 'derived',
      tokens_in: total((event) => event.tokens_in),
      tokens_out: total((event) => event.tokens_out),
      tokens_cache_read: total((event) => event.tokens_cache_read),
      tokens_cache_write: total((event) => event.tokens_cache_write),
      tool_call_count: own.filter((event) => event.kind === 'tool_call').length,
      error_count: 0,
      first_seq: own[0]!.seq,
      last_seq: own[own.length - 1]!.seq,
    });
  }

  // Codex outputs never point at a spill file, so a `<persisted-output>` prefix is plain text.
  joinToolCalls(events, results, [], ctx.drift, { spills: false });

  const envelope = foldCodexRecords(lines.map((line) => line.raw));
  const { started_at, last_activity_at } = envelope;
  const header =
    events.length === 0 || started_at === undefined || last_activity_at === undefined
      ? undefined
      : {
          session_id: ctx.session_id,
          project_path: envelope.project_path,
          git_branch: undefined,
          harness_version: envelope.harness_version,
          model: envelope.model,
          title: undefined,
          preview,
          started_at,
          last_activity_at,
        };

  return { header, turns, events, drift: ctx.drift.serialize(), launches: new Map() };
}
