/**
 * Restore-pass Herdr agent probing: one `agent list` per host instead of one
 * per persisted row, with the same verdicts as the per-row probeAgent.
 *
 * Runs the real HerdrBackend + persistent-backend code against a mocked
 * `execFileSync`, so the assertions count the herdr subprocesses that would
 * have been spawned on the daemon's main thread.
 *
 * Run:  bunx vitest run test/herdr-restore-batch-probe.test.ts
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/utils/herdr-executable.js', () => ({ herdrExecutable: () => 'herdr' }));
vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
  execFileSync: vi.fn(),
  spawn: vi.fn(),
}));

import { execFileSync } from 'node:child_process';
import { HerdrBackend } from '../src/adapters/backend/herdr-backend.js';
import {
  createHerdrAgentProbeBatch,
  probePersistentBackendTarget,
} from '../src/core/persistent-backend.js';
import type { PersistentBackendTarget } from '../src/adapters/backend/types.js';

const mockedExecFileSync = vi.mocked(execFileSync);

/** host → agent rows; a host mapped to 'fail' makes its `agent list` throw. */
let hosts: Record<string, unknown[] | 'fail'> = {};
/** `session list` reply rows, or 'fail'. */
let sessionRows: unknown[] | 'fail' = [];

function argvOf(call: unknown[]): string[] {
  return (call[1] as string[]) ?? [];
}

function agentListCalls(host?: string): string[][] {
  return mockedExecFileSync.mock.calls.map(argvOf).filter(argv =>
    argv.includes('agent') && argv.includes('list')
    && (host === undefined || argv[argv.indexOf('--session') + 1] === host));
}

function herdrSpawnCount(): number {
  return mockedExecFileSync.mock.calls.filter(call => call[0] === 'herdr').length;
}

beforeEach(() => {
  hosts = {};
  sessionRows = [];
  mockedExecFileSync.mockReset();
  mockedExecFileSync.mockImplementation(((cmd: string, args: string[]) => {
    if (cmd !== 'herdr') throw new Error(`unexpected ${cmd}`);
    if (args.includes('agent') && args.includes('list')) {
      const host = args[args.indexOf('--session') + 1]!;
      const rows = hosts[host];
      if (rows === 'fail') throw new Error('ETIMEDOUT');
      return JSON.stringify({ result: { agents: rows ?? [] } });
    }
    if (args[0] === 'session' && args[1] === 'list') {
      if (sessionRows === 'fail') throw new Error('ETIMEDOUT');
      return JSON.stringify({ sessions: sessionRows });
    }
    throw new Error(`unexpected herdr ${args.join(' ')}`);
  }) as any);
});

function agentTarget(sessionName: string, agentName: string): PersistentBackendTarget {
  return { backendType: 'herdr', sessionName, agentName };
}

describe('createHerdrAgentProbeBatch', () => {
  it('gives every row the verdict the per-row probeAgent gives', () => {
    hosts.botmux = [
      { name: 'live', pane_id: '1-1', agent_status: 'idle' },
      { name: 'exited-running', pane_id: '1-2', running: false },
      { name: 'exited-agent-status', pane_id: '1-3', agent_status: 'exited' },
      { name: 'exited-status', pane_id: '1-4', status: 'exited' },
      // probeAgent reads the FIRST row with a name; keep that tie-break.
      { name: 'dup-dead-first', pane_id: '1-5', running: false },
      { name: 'dup-dead-first', pane_id: '1-6' },
      { name: 'dup-live-first', pane_id: '1-7' },
      { name: 'dup-live-first', pane_id: '1-8', running: false },
      { name: 'Live', pane_id: '1-9' },
    ];
    const names = [
      'live', 'exited-running', 'exited-agent-status', 'exited-status',
      'dup-dead-first', 'dup-live-first', 'absent', 'LIVE', ' live',
    ];

    const perRow = names.map(name => HerdrBackend.probeAgent('botmux', name));
    mockedExecFileSync.mockClear();
    const batch = createHerdrAgentProbeBatch();
    const batched = names.map(name => batch.probe(agentTarget('botmux', name)));

    expect(batched).toEqual(perRow);
    expect(batched).toEqual([
      'exists', 'missing', 'missing', 'missing',
      'missing', 'exists', 'missing', 'missing', 'missing',
    ]);
    expect(agentListCalls()).toHaveLength(1);
  });

  it('spawns one herdr process per host instead of one per row', () => {
    const rows = [
      ...Array.from({ length: 10 }, (_, i) => agentTarget('botmux', `botmux-${i}`)),
      agentTarget('work', 'botmux-w0'),
      agentTarget('work', 'botmux-w1'),
    ];
    hosts.botmux = Array.from({ length: 10 }, (_, i) => ({ name: `botmux-${i}`, pane_id: `1-${i}` }))
      .filter((_, i) => i % 3 !== 0);
    hosts.work = [{ name: 'botmux-w1', pane_id: '2-1' }];

    const before = rows.map(target => probePersistentBackendTarget(target));
    const spawnsBefore = herdrSpawnCount();
    mockedExecFileSync.mockClear();

    const batch = createHerdrAgentProbeBatch();
    const after = rows.map(target => batch.probe(target));
    const spawnsAfter = herdrSpawnCount();

    expect(after).toEqual(before);
    expect(spawnsBefore).toBe(rows.length);
    expect(spawnsAfter).toBe(2);
    expect(agentListCalls('botmux')).toHaveLength(1);
    expect(agentListCalls('work')).toHaveLength(1);
  });

  it('treats a failed host listing like probeAgent does and never caches it', () => {
    hosts.broken = 'fail';
    hosts.botmux = [{ name: 'botmux-ok', pane_id: '1-1' }];

    // Server reachable but the host is gone → probeAgent's 'missing'.
    sessionRows = [{ name: 'botmux', running: true }];
    const batch = createHerdrAgentProbeBatch();
    expect(batch.probe(agentTarget('broken', 'botmux-a'))).toBe('missing');
    expect(batch.probe(agentTarget('botmux', 'botmux-ok'))).toBe('exists');

    // Server unreachable for the host check → probeAgent's 'unknown', never 'missing'.
    sessionRows = 'fail';
    expect(batch.probe(agentTarget('broken', 'botmux-b'))).toBe('unknown');

    // Same subprocesses as the per-row probe: one agent list + one session
    // list per row of the failing host; the healthy host still lists once.
    expect(agentListCalls('broken')).toHaveLength(2);
    expect(agentListCalls('botmux')).toHaveLength(1);
    expect(herdrSpawnCount()).toBe(5);

    // The host recovers mid-pass: the next row lists it and later rows reuse that.
    hosts.broken = [{ name: 'botmux-c', pane_id: '3-1' }];
    expect(batch.probe(agentTarget('broken', 'botmux-c'))).toBe('exists');
    expect(batch.probe(agentTarget('broken', 'botmux-d'))).toBe('missing');
    expect(agentListCalls('broken')).toHaveLength(3);
  });

  it('lists the host again after invalidate()', () => {
    hosts.botmux = [{ name: 'botmux-a', pane_id: '1-1' }];
    const batch = createHerdrAgentProbeBatch();
    expect(batch.probe(agentTarget('botmux', 'botmux-a'))).toBe('exists');

    hosts.botmux = [];
    expect(batch.probe(agentTarget('botmux', 'botmux-a'))).toBe('exists');
    batch.invalidate();
    expect(batch.probe(agentTarget('botmux', 'botmux-a'))).toBe('missing');
    expect(agentListCalls('botmux')).toHaveLength(2);
  });

  it('does not share snapshots between restore passes', () => {
    hosts.botmux = [{ name: 'botmux-a', pane_id: '1-1' }];
    expect(createHerdrAgentProbeBatch().probe(agentTarget('botmux', 'botmux-a'))).toBe('exists');
    hosts.botmux = [];
    expect(createHerdrAgentProbeBatch().probe(agentTarget('botmux', 'botmux-a'))).toBe('missing');
  });

  it('routes targets that are not agent-scoped through the existing probe', () => {
    sessionRows = [{ name: 'bmx-12345678', running: true }];
    const batch = createHerdrAgentProbeBatch();
    const legacy: PersistentBackendTarget = { backendType: 'herdr', sessionName: 'bmx-12345678', sessionId: '12345678-aaaa' };
    const blankAgent: PersistentBackendTarget = { backendType: 'herdr', sessionName: 'botmux', agentName: '  ' };

    expect(batch.probe(legacy)).toBe(probePersistentBackendTarget(legacy));
    expect(batch.probe(blankAgent)).toBe(probePersistentBackendTarget(blankAgent));
    expect(agentListCalls()).toHaveLength(0);
  });
});
