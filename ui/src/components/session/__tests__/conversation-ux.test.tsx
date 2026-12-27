import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { activitySummary, buildThread, groupThread } from '@/lib/thread';
import { makeEventRow, makeSessionRow } from '@/lib/__tests__/fixtures';
import { ThreadView } from '../ThreadView';
import { MessageContent } from '../MessageContent';
import { SessionHeader } from '../SessionHeader';
import type { OrchestratorAgent, OrchestratorDetail } from '@/lib/api';

const startedAt = '2026-09-12T10:00:00Z';

describe('conversation grouping', () => {
  it('preserves every event in sequence, including records outside turns', () => {
    const kinds = [
      'unknown',
      'prompt',
      'thinking',
      'tool_call',
      'unknown',
      'text',
      'error',
      'compaction',
      'unknown',
      'prompt',
    ];
    const rows = buildThread(
      kinds.map((kind, seq) =>
        makeEventRow({ id: `e${seq}`, seq, kind, turn_id: 'unmatched-turn' }),
      ),
    );
    const sections = groupThread(rows);
    expect(
      sections.flatMap((section) => (section.kind === 'message' ? [section.row] : section.rows)),
    ).toEqual(rows);
    expect(sections.map((section) => section.kind)).toEqual([
      'activity',
      'message',
      'activity',
      'message',
      'message',
      'message',
      'activity',
      'message',
    ]);
  });

  it('keeps the activity key stable when live events append', () => {
    const first = makeEventRow({ id: 'first', kind: 'tool_call', seq: 1 });
    const second = makeEventRow({ id: 'second', kind: 'thinking', seq: 2 });
    expect(groupThread(buildThread([first]))[0]?.id).toBe(
      groupThread(buildThread([first, second]))[0]?.id,
    );
    expect(groupThread([])).toEqual([]);
  });

  it('summarizes tool calls, linked agents, reasoning and raw records', () => {
    const rows = buildThread([
      makeEventRow({ kind: 'tool_call', child_session_id: 'child' }),
      makeEventRow({ kind: 'thinking' }),
      makeEventRow({ kind: 'unknown' }),
    ]);
    expect(activitySummary(rows)).toBe('1 tool call · 1 subagent · reasoning · 1 record');
  });
});

describe('progressive disclosure', () => {
  it('starts activity, tools and real reasoning closed while preserving the complete recorded text', () => {
    const reasoning = 'Recorded reasoning. '.repeat(100);
    const output = 'Long output. '.repeat(100);
    const rows = buildThread([
      makeEventRow({ id: 'p', seq: 1, kind: 'prompt', text: 'Please help' }),
      makeEventRow({ id: 'r', seq: 2, kind: 'thinking', text: reasoning }),
      makeEventRow({
        id: 't',
        seq: 3,
        kind: 'tool_call',
        text: output,
        status: 'error',
        child_session_id: 'child/1',
      }),
      makeEventRow({ id: 'a', seq: 4, kind: 'text', text: 'All done' }),
    ]);
    const markup = renderToStaticMarkup(<ThreadView rows={rows} startedAt={startedAt} />);
    const cards = markup.match(/<article[\s\S]*?<\/article>/g) ?? [];
    expect(cards[0]).toContain('>You<');
    expect(cards.at(-1)).toContain('>Claude<');
    expect(markup).toContain('>Errors<');
    expect(markup).toContain('data-slot="thread-activity"');
    expect(markup).toContain('data-slot="thread-tool-detail"');
    expect(markup).toContain('data-slot="thread-reasoning"');
    expect(markup).not.toMatch(/<details[^>]*\bopen(?:=|>)/);
    expect(markup).toContain(reasoning);
    expect(markup).toContain(output);
    expect(markup).toContain('href="/session/child%2F1"');
    expect(markup).toContain('Open subagent thread');
  });

  it('provides an explicit empty state', () => {
    expect(renderToStaticMarkup(<ThreadView rows={[]} startedAt={startedAt} />)).toContain(
      'No messages recorded yet.',
    );
  });

  it('shows the session title and a way back from subagents', () => {
    const markup = renderToStaticMarkup(
      <SessionHeader
        session={makeSessionRow({ title: 'Fix the compiler' })}
        parentSessionId="root-session"
        now={0}
      />,
    );
    expect(markup).toContain('Fix the compiler');
    expect(markup).toContain('Back to parent session');
    expect(markup).toContain('href="/session/root-session"');
  });

  it('lists spawned agents in wire order and links only readable ones', () => {
    const markup = renderToStaticMarkup(
      <SessionHeader
        session={{
          ...makeSessionRow(),
          orchestrator: orchestrator({
            children: [
              agent({
                agent_id: 'a1',
                session_id: 'child-1',
                model: 'claude-sonnet-5',
                role: null,
                status: 'idle',
              }),
              agent({
                agent_id: 'b2',
                provider: 'antigravity',
                model: 'gemini-4-neon-high',
                role: 'critic',
                status: 'closed',
                archived_at: '2026-12-01T00:00:00Z',
                session_id: 'plugin:{"version":1,"data":{"sessionId":"3043426f"}}',
                project_path: null,
                readable: 'not_yet',
              }),
              agent({
                agent_id: 'c3',
                session_id: '9f1e2d3c-0000-4000-8000-000000000000',
                status: null,
                project_path: null,
                readable: 'expired',
              }),
            ],
          }),
        }}
        now={0}
      />,
    );
    expect(markup).toContain('data-slot="spawned-agents"');
    expect(markup).toContain('Spawned agents · 3');
    const items = markup.match(/<li\b[^>]*>.*?<\/li>/g) ?? [];
    expect(items).toHaveLength(3);
    const [a, b, c] = items as [string, string, string];
    expect(a).toContain('href="/session/child-1"');
    expect(a).toContain('claude · claude-sonnet-5');
    expect(a).toContain('idle');
    expect(a).not.toContain('archived');
    expect(b).toContain('antigravity · gemini-4-neon-high · critic');
    expect(b).toContain('closed');
    expect(b).toContain('archived');
    expect(b).toContain('transcript not readable yet');
    expect(b).not.toContain('href');
    expect(c).toContain('transcript expired before capture');
    expect(c).not.toContain('href');
    expect(c).not.toMatch(/<span[^>]*><\/span>/);
  });

  it('links a Paseo child back to its parent and falls back to sessions', () => {
    const header = (parent: OrchestratorAgent | null) =>
      renderToStaticMarkup(
        <SessionHeader
          session={{ ...makeSessionRow(), orchestrator: orchestrator({ parent }) }}
          now={0}
        />,
      );
    const parent = agent({
      agent_id: 'p',
      session_id: 'parent-1',
      title: '<command-name>x',
      preview: 'Plan the release',
    });

    const spawned = header(parent);
    expect(spawned).toContain('href="/session/parent-1"');
    expect(spawned).toContain('aria-label="Spawned by Plan the release"');
    expect(spawned).toContain('data-slot="back-to-sessions"');
    expect(spawned).not.toContain('Parent session');
    expect(spawned).not.toContain('spawned-agents');

    expect(header({ ...parent, title: null, preview: null })).toContain(
      'aria-label="Spawned by /Users/dev/mosaic"',
    );

    for (const unreadable of [
      agent({
        session_id: '9f1e2d3c-0000-4000-8000-000000000000',
        project_path: null,
        readable: 'expired',
      }),
      agent({ session_id: null, project_path: null, readable: 'not_yet' }),
    ]) {
      const markup = header(unreadable);
      expect(markup).toContain('aria-label="Back to sessions"');
      expect(markup).toContain('href="/"');
      expect(markup).not.toContain('Spawned by');
    }

    expect(
      renderToStaticMarkup(
        <SessionHeader session={{ ...makeSessionRow(), orchestrator: null }} now={0} />,
      ),
    ).toBe(renderToStaticMarkup(<SessionHeader session={makeSessionRow()} now={0} />));
  });
});

it('uses the recorded subagent description instead of a directory fallback', () => {
  const markup = renderToStaticMarkup(
    <SessionHeader
      session={{
        ...makeSessionRow({ title: null, preview: null }),
        agent_description: 'Inspect archive retention',
      }}
      now={0}
    />,
  );
  expect(markup).toMatch(/<h1[^>]*>Inspect archive retention<\/h1>/);
});

describe('safe transcript Markdown', () => {
  it('renders headings, lists, fenced code and tables', () => {
    const markup = renderToStaticMarkup(
      <MessageContent
        text={
          '## Result\n\n**Done**\n\n- First\n- Second\n\n```sh\necho hello\n```\n\n| A | B |\n| --- | --- |\n| 1 | 2 |'
        }
      />,
    );
    expect(markup).toContain('<h2>Result</h2>');
    expect(markup).toContain('<strong>Done</strong>');
    expect(markup).toContain('<li>First</li>');
    expect(markup).toContain('<pre><code');
    expect(markup).toContain('<table>');
  });

  it('never loads transcript images or executes raw HTML and unsafe links', () => {
    const markup = renderToStaticMarkup(
      <MessageContent
        text={
          '![private](https://example.com/track)\n\n<img src="https://example.com/raw">\n\n<script>alert(1)</script>\n\n[bad](javascript:alert%281%29)\n\n[docs](https://example.com/docs)'
        }
      />,
    );
    expect(markup).not.toContain('<img');
    expect(markup).not.toContain('<script');
    expect(markup).not.toContain('href="javascript:');
    expect(markup).toContain('[Image: private]');
    expect(markup).toContain('rel="noopener noreferrer"');
  });
});

function agent(overrides: Partial<OrchestratorAgent> = {}): OrchestratorAgent {
  return {
    agent_id: 'agent-1',
    session_id: 'session-1',
    parent_agent_id: null,
    provider: 'claude',
    model: null,
    role: null,
    status: null,
    archived_at: null,
    created_at: '2026-12-01T00:00:00Z',
    readable: 'yes',
    title: null,
    preview: null,
    project_path: '/Users/dev/mosaic',
    ...overrides,
  };
}

function orchestrator(overrides: Partial<OrchestratorDetail> = {}): OrchestratorDetail {
  return {
    ...agent({ agent_id: 'self' }),
    name: 'paseo',
    parent: null,
    children: [],
    ...overrides,
  };
}
