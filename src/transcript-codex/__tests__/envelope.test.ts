import { describe, expect, it } from 'vitest';
import { foldCodexEnvelope } from '../envelope.js';
import { codexRollout } from './fixtures.js';

const ID = 'eeeeeeee-5555-4555-8555-eeeeeeeeeeee';

describe('foldCodexEnvelope', () => {
  it('reads cwd, CLI version, the min and max timestamps and the most-named model', () => {
    const text = codexRollout({
      id: ID,
      cwd: '/Users/dev/proj',
      cli: '9.9.9',
      models: ['gpt-other', 'gpt-test', 'gpt-test'],
      times: [
        '2026-08-20T08:02:00.000Z',
        '2026-08-20T08:00:00.000Z',
        '2026-08-20T08:09:00.000Z',
        '2026-08-20T08:05:00.000Z',
      ],
    });

    expect(foldCodexEnvelope(`${text}{"timestamp":"2026-08-20T09:`)).toEqual({
      project_path: '/Users/dev/proj',
      harness_version: '9.9.9',
      started_at: '2026-08-20T08:00:00.000Z',
      last_activity_at: '2026-08-20T08:09:00.000Z',
      models: [
        ['gpt-test', 2],
        ['gpt-other', 1],
      ],
      model: 'gpt-test',
    });
  });

  it.each([
    ['no cwd', codexRollout({ id: ID })],
    ['no timestamp', codexRollout({ id: ID, cwd: '/Users/dev/proj', times: [] })],
  ])('is undefined with %s', (_, text) => {
    expect(foldCodexEnvelope(text)).toBeUndefined();
  });
});
