import { describe, expect, it } from 'vitest';
import { parseJsonl } from '../../db/__tests__/fixtures/index.js';
import { DriftCounter } from '../../transcript/drift.js';
import { projectCodex } from '../project.js';
import {
  codexRollout,
  developer,
  injected,
  nullUsage,
  prompt,
  reasoning,
  reply,
  toolCall,
  toolOutput,
  unknownItem,
  usage,
  usageRecord,
} from './fixtures.js';

const SID = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';

function project(body: readonly Record<string, unknown>[], models?: readonly string[]) {
  const text = codexRollout({ id: SID, cwd: '/Users/dev/proj', cli: '9.9.9', models, body });
  return projectCodex(parseJsonl(text).lines, { session_id: SID, drift: new DriftCounter() });
}

describe('projectCodex', () => {
  it('emits messages, reasoning and joined tool calls in order, and counts drift', () => {
    const marker = '<persisted-output>\nnot a spill in Codex';
    const projection = project(
      [
        injected(),
        developer('system prompt, never rendered'),
        prompt('fix the build'),
        reply('looking'),
        reasoning([{ type: 'invented_summary' }]),
        toolCall('call-a', 'ls -la'),
        usageRecord(999),
        toolOutput('call-a', marker),
        nullUsage(),
        toolCall('', 'pwd'),
        reply('done'),
        unknownItem('invented_item'),
      ],
      ['gpt-b', 'gpt-a', 'gpt-a'],
    );

    const { events, turns, header } = projection;
    expect(events.map((event) => [event.seq, event.kind])).toEqual([
      [0, 'unknown'],
      [1, 'prompt'],
      [2, 'text'],
      [3, 'thinking'],
      [4, 'unknown'],
      [5, 'tool_call'],
      [6, 'tool_call'],
      [7, 'text'],
      [8, 'unknown'],
    ]);
    expect(events[0]).toMatchObject({ attrs: '{"renderedRole":"user"}' });
    expect(events[0]!.text).toContain('<environment_context>');
    expect(events[1]).toMatchObject({ text: 'fix the build' });

    expect(new Set(events.map((event) => event.id)).size).toBe(events.length);
    const [a, b] = [events[5]!, events[6]!];
    expect(a).toMatchObject({
      id: `${SID}:call-a`,
      name: 'exec',
      input: 'ls -la',
      status: 'ok',
      output_storage: 'inline',
      text: marker,
    });
    expect(b).toMatchObject({ id: `${SID}:${b.src_offset}:0`, status: 'running' });
    expect(events[8]).toMatchObject({ raw_type: 'response_item:invented_item' });

    expect(projection.drift).toBe(
      '{"unjoined_tool_uses":1,"unknown_block_types":{"invented_summary":1},' +
        '"unknown_line_types":{"response_item:invented_item":1}}',
    );
    expect(turns.map((turn) => [turn.kind, turn.title, turn.first_seq, turn.last_seq])).toEqual([
      ['system', '', 0, 0],
      ['human', 'fix the build', 1, 8],
    ]);
    expect(events.every((event) => event.turn_id === `${SID}:${event.seq === 0 ? 0 : 1}`)).toBe(
      true,
    );
    expect(header).toMatchObject({
      session_id: SID,
      project_path: '/Users/dev/proj',
      harness_version: '9.9.9',
      model: 'gpt-a',
      preview: 'fix the build',
      title: undefined,
    });
  });

  it('adds each usage to the first model output since the last one, cached as reads', () => {
    const { events, turns } = project([
      usage(10, 0, 1),
      prompt('go'),
      reply('one'),
      usage(100, 40, 10),
      usage(50, 20, 5),
      toolCall('call-t', 'make'),
      toolOutput('call-t', 'ok'),
      usage(200, 150, 30),
      reply('two'),
      usage(80, 0, 8),
      usageRecord(999),
    ]);

    const tokens = events
      .filter((event) => event.tokens_in !== undefined)
      .map((event) => [event.kind, event.tokens_in, event.tokens_cache_read, event.tokens_out]);
    expect(tokens).toEqual([
      // The leading usage is held for the first output: 10 + (100-40) + (50-20).
      ['text', 100, 60, 16],
      ['tool_call', 50, 150, 30],
      ['text', 80, 0, 8],
    ]);
    expect(turns[0]).toMatchObject({
      tokens_in: 100 + 50 + 80,
      tokens_cache_read: 60 + 150,
      tokens_out: 16 + 30 + 8,
      tokens_cache_write: 0,
    });
    expect(events.filter((event) => event.model === 'gpt-test')).toHaveLength(3);
  });
});
