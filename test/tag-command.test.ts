import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/services/session-tag-readback.js', () => ({ fetchSessionTagReadback: vi.fn() }));

import { runTagCommand } from '../src/cli/tag-command.js';
import { fetchSessionTagReadback } from '../src/services/session-tag-readback.js';

const fetchMock = vi.mocked(fetchSessionTagReadback);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('botmux tag get', () => {
  let stdout = '';
  let stderr = '';
  beforeEach(() => {
    stdout = '';
    stderr = '';
    fetchMock.mockReset();
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => { stdout += String(chunk); return true; });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => { stderr += String(chunk); return true; });
    vi.stubEnv('BOTMUX_SESSION_ID', 'sess-tag');
    vi.stubEnv('BOTMUX_LARK_APP_ID', 'app-tag');
  });

  it('accepts help on the get subcommand without contacting a daemon', async () => {
    await expect(runTagCommand(['get', '--help'])).resolves.toBe(0);
    expect(stdout).toContain('Usage: botmux tag get [--json]');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('prints exact JSON with --json', async () => {
    const sessionTag = {
      selection: { path: ['proj-a'], toggles: { security: true } },
      seq: 2, submittedSeq: 2, sync: 'ok', cardExpired: false,
      sentAt: '2026-11-28T00:00:00.000Z',
    };
    fetchMock.mockResolvedValue({ sessionId: 'sess-tag', sessionTag });
    await expect(runTagCommand(['get', '--json'])).resolves.toBe(0);
    expect(fetchMock).toHaveBeenCalledWith('sess-tag', 'app-tag');
    expect(JSON.parse(stdout)).toEqual({ sessionId: 'sess-tag', sessionTag });
    expect(stderr).toBe('');
  });

  it('prints a concise human readback and an explicit empty state', async () => {
    fetchMock.mockResolvedValueOnce({ sessionId: 'sess-tag', sessionTag: {
      selection: { path: ['proj-a', 'core'], toggles: { security: true, docs: false } },
      seq: 1, submittedSeq: 0, sync: 'pending', cardExpired: true,
      sentAt: '2026-11-28T00:00:00.000Z',
    } });
    await expect(runTagCommand(['get'])).resolves.toBe(0);
    expect(stdout).toContain('proj-a / core');
    expect(stdout).toContain('security');
    expect(stdout).toContain('cardExpired=true');

    stdout = '';
    fetchMock.mockResolvedValueOnce({ sessionId: 'sess-tag', sessionTag: null });
    await expect(runTagCommand(['get'])).resolves.toBe(0);
    expect(stdout).toContain('No session tag');
  });

  it('uses exit 2 for argument errors and exit 1 for unavailable live readback', async () => {
    await expect(runTagCommand([])).resolves.toBe(2);
    await expect(runTagCommand(['get', '--bad'])).resolves.toBe(2);
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockRejectedValue(new Error('daemon offline'));
    await expect(runTagCommand(['get'])).resolves.toBe(1);
    expect(stderr).toContain('daemon offline');
  });

  it('fails instead of guessing when session identity env is absent', async () => {
    delete process.env.BOTMUX_SESSION_ID;
    await expect(runTagCommand(['get'])).resolves.toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
