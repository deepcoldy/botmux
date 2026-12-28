import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { wecomConfigId } from '../src/im/wecom/config/discovery.js';
import {
  readWecomFleetDesiredState,
  setWecomFleetDesiredState,
  setWecomFleetDesiredStopped,
  wecomFleetDesiredStatePath,
} from '../src/im/wecom/config/fleet-desired-state.js';
import { listWecomFleetConnections } from '../src/im/wecom/config/fleet-members.js';
import { wecomFleetMemberName } from '../src/im/wecom/contract/fleet-member.js';
import { WECOM_START_SETTLE_MS } from '../src/im/wecom/contract/lifecycle-budgets.js';
import type { FleetMemberCommandOp } from '../src/core/fleet-command-queue.js';
import type { FleetStatusRow } from '../src/core/fleet-runtime.js';
import type { WecomExternalInstance } from '../src/im/wecom/config/fleet-external-instance.js';
import {
  parseWecomLifecycleArgs,
  printWecomLifecycleResult,
  runWecomLifecycle,
  type WecomLifecycleDeps,
  type WecomLifecycleRequest,
  type WecomMemberRequestOutcome,
} from '../src/cli/wecom/fleet-lifecycle.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(config: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'wecom-lifecycle-hardening-'));
  dirs.push(root);
  const file = join(root, 'conn', 'config.json');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ botId: 'bot', coreUrl: 'http://127.0.0.1:18080', allowedUsers: ['u'], ...config }));
  writeFileSync(join(root, 'config-registry.json'), JSON.stringify({ version: 1, paths: [file] }));
  const configId = wecomConfigId(file);
  return { root, file, configId, member: wecomFleetMemberName(configId) };
}

type Answer = WecomMemberRequestOutcome | ((name: string) => WecomMemberRequestOutcome);

function harness(
  root: string,
  answers: Partial<Record<FleetMemberCommandOp, Answer[]>> = {},
  rows: Array<FleetStatusRow | undefined> = [],
) {
  let clock = 1_000_000;
  const requests: Array<{ op: FleetMemberCommandOp; name: string }> = [];
  const lockWaits: number[] = [];
  const outcomeWaits: number[] = [];
  const sleepSteps: number[] = [];
  let setDesiredCalls = 0;
  let nextTicket = 0;
  const pending = new Map<string, WecomMemberRequestOutcome>();
  const queue = {
    'start-member': [...(answers['start-member'] ?? [])],
    'stop-member': [...(answers['stop-member'] ?? [])],
  };
  const rowQueue = [...rows];
  const control: {
    external: WecomExternalInstance | (() => WecomExternalInstance);
    afterWait?: () => void;
    onSleep?: (step: number, index: number) => void;
  } = {
    external: { kind: 'none' },
  };

  const deps: WecomLifecycleDeps = {
    readDesired: () => readWecomFleetDesiredState(root),
    listConnections: () => listWecomFleetConnections(root),
    setDesired: (configId, desired) => {
      setDesiredCalls += 1;
      setWecomFleetDesiredState(configId, desired, { root, now: () => new Date(clock) });
    },
    desiredStatePath: wecomFleetDesiredStatePath(root),
    registryPath: join(root, 'config-registry.json'),
    withFleetLock: async (section, maxWaitMs) => {
      lockWaits.push(maxWaitMs);
      return { ok: true, value: section() };
    },
    submit: (op, name) => {
      requests.push({ op, name });
      const next = queue[op].shift();
      if (!next) throw new Error(`unexpected ${op}`);
      const outcome = typeof next === 'function' ? next(name) : next;
      if (!outcome.ok && outcome.reason === 'fleet_down') return { ok: false, outcome };
      nextTicket += 1;
      const id = `t${nextTicket}`;
      pending.set(id, outcome);
      return { ok: true, ticket: { op, name, id, supervisor: { pid: 4242, processStart: 'S' } } };
    },
    awaitOutcome: async (ticket, maxWaitMs) => {
      outcomeWaits.push(maxWaitMs);
      clock += 100;
      const outcome = pending.get(ticket.id)!;
      control.afterWait?.();
      return outcome;
    },
    findExternalInstance: () => (typeof control.external === 'function' ? control.external() : control.external),
    reconcile: () => {},
    readMemberRow: () => (rowQueue.length > 1 ? rowQueue.shift() : rowQueue[0]),
    logDir: '/logs',
    requestTimeoutSeconds: () => 30,
    memberStopWaitMs: 90_000,
    commandBudgetMs: 300_000,
    now: () => clock,
    sleep: async ms => {
      sleepSteps.push(ms);
      if (sleepSteps.length > 500) {
        throw new Error(`polling loop did not terminate within 500 steps (last step=${ms})`);
      }
      clock += ms;
      control.onSleep?.(ms, sleepSteps.length);
    },
  };

  return {
    deps,
    requests,
    lockWaits,
    outcomeWaits,
    sleepSteps,
    control,
    setDesiredCalls: () => setDesiredCalls,
    getClock: () => clock,
    setClock: (v: number) => { clock = v; },
    elapsed: () => clock - 1_000_000,
  };
}

const started = (name: string): WecomMemberRequestOutcome => ({ ok: true, state: 'started', name });
const alreadyOnline = (name: string): WecomMemberRequestOutcome => ({ ok: true, state: 'already-online', name });
const stoppedOk = (name: string): WecomMemberRequestOutcome => ({ ok: true, state: 'stopped', name });
const fail = (reason: Extract<WecomMemberRequestOutcome, { ok: false }>['reason']) =>
  (name: string): WecomMemberRequestOutcome => ({ ok: false, reason, message: 'm', name });

function liveRow(name: string, overrides: Partial<FleetStatusRow> = {}): FleetStatusRow {
  return {
    name,
    appId: '',
    pid: 4242,
    status: 'online',
    alive: true,
    attestedAlive: true,
    restarts: 0,
    lastExitCode: null,
    startedAt: '2026-01-01T00:00:00.000Z',
    processStart: 'boot-1:100',
    pidNamespace: 'pid:[4026531836]',
    ...overrides,
  };
}

function req(op: WecomLifecycleRequest['op'], configId: string): Pick<WecomLifecycleRequest, 'op' | 'target'> {
  return { op, target: { kind: 'id', configId } };
}

describe('lock-gap TOCTOU and fail-closed revalidation', () => {
  it('fails closed in openLifecycle when desired-state becomes unreadable after listConnections', async () => {
    const f = fixture();
    const h = harness(f.root, { 'start-member': [started] }, [liveRow(f.member)]);
    const origList = h.deps.listConnections;
    h.deps.listConnections = () => {
      const connections = origList();
      writeFileSync(wecomFleetDesiredStatePath(f.root), '{ broken');
      return connections;
    };

    const result = await runWecomLifecycle(req('start', f.configId), h.deps);
    expect(result).toMatchObject({ ok: false, reason: 'desired_state_unavailable', configId: null, member: null });
    expect(readFileSync(wecomFleetDesiredStatePath(f.root), 'utf8')).toBe('{ broken');
    expect(h.setDesiredCalls()).toBe(0);
    expect(h.requests).toEqual([]);
  });

  it('uses the post-listConnections desired-state snapshot in openLifecycle when state changes mid-read', async () => {
    const f = fixture();
    setWecomFleetDesiredState(f.configId, 'stopped', { root: f.root });
    const h = harness(
      f.root,
      { 'stop-member': [stoppedOk], 'start-member': [started] },
      [liveRow(f.member)],
    );
    const origList = h.deps.listConnections;
    let calls = 0;
    h.deps.listConnections = () => {
      calls += 1;
      const connections = origList();
      if (calls === 1) {
        setWecomFleetDesiredState(f.configId, 'running', { root: f.root });
      }
      return connections;
    };

    const result = await runWecomLifecycle(req('restart', f.configId), h.deps);
    expect(result).toMatchObject({ ok: true, state: 'restarted', desired: 'running' });
    expect(h.requests.map(r => r.op)).toEqual(['stop-member', 'start-member']);
  });

  it('restart fails closed with desired_state_unavailable when desired-state corrupts during stop wait', async () => {
    const f = fixture();
    setWecomFleetDesiredState(f.configId, 'running', { root: f.root });
    const h = harness(f.root, { 'stop-member': [stoppedOk] });
    const desiredPath = wecomFleetDesiredStatePath(f.root);
    h.control.afterWait = () => {
      writeFileSync(desiredPath, '{ corrupted');
    };

    const result = await runWecomLifecycle(req('restart', f.configId), h.deps);
    expect(result).toMatchObject({ ok: false, reason: 'desired_state_unavailable', configId: f.configId, member: f.member });
    expect(result.desired).toBeUndefined();
    expect(readFileSync(desiredPath, 'utf8')).toBe('{ corrupted');
    expect(h.setDesiredCalls()).toBe(0);
    expect(h.requests.map(r => r.op)).toEqual(['stop-member']);
  });

  it('restart revalidates external instance after stop and refuses start-member if one appears', async () => {
    const f = fixture();
    setWecomFleetDesiredState(f.configId, 'running', { root: f.root });
    const h = harness(f.root, { 'stop-member': [stoppedOk] });
    h.control.afterWait = () => {
      h.control.external = { kind: 'external', source: 'terminal_gateway', pid: 9999 };
    };

    const result = await runWecomLifecycle(req('restart', f.configId), h.deps);
    expect(result).toMatchObject({ ok: false, reason: 'external_instance', configId: f.configId, member: f.member });
    expect(h.requests.map(r => r.op)).toEqual(['stop-member']);
  });

  it('restart revalidates configuration presence after stop and refuses start-member if file was deleted', async () => {
    const f = fixture();
    setWecomFleetDesiredState(f.configId, 'running', { root: f.root });
    const h = harness(f.root, { 'stop-member': [stoppedOk] });
    h.control.afterWait = () => {
      rmSync(f.file);
    };

    const result = await runWecomLifecycle(req('restart', f.configId), h.deps);
    expect(result).toMatchObject({ ok: false, reason: 'configuration_missing', configId: f.configId, member: f.member });
    expect(h.requests.map(r => r.op)).toEqual(['stop-member']);
  });

  it('restart revalidates registry membership after stop and refuses start-member if unregistered', async () => {
    const f = fixture();
    setWecomFleetDesiredState(f.configId, 'running', { root: f.root });
    const h = harness(f.root, { 'stop-member': [stoppedOk] });
    h.control.afterWait = () => {
      writeFileSync(join(f.root, 'config-registry.json'), JSON.stringify({ version: 1, paths: [] }));
    };

    const result = await runWecomLifecycle(req('restart', f.configId), h.deps);
    expect(result).toMatchObject({ ok: false, reason: 'unknown_connection', configId: f.configId, member: f.member });
    expect(h.requests.map(r => r.op)).toEqual(['stop-member']);
  });

  it('restart fails closed with registry_unavailable when registry corrupts during stop wait', async () => {
    const f = fixture();
    setWecomFleetDesiredState(f.configId, 'running', { root: f.root });
    const h = harness(f.root, { 'stop-member': [stoppedOk] });
    h.control.afterWait = () => {
      writeFileSync(join(f.root, 'config-registry.json'), 'corrupted');
    };

    const result = await runWecomLifecycle(req('restart', f.configId), h.deps);
    expect(result).toMatchObject({ ok: false, reason: 'registry_unavailable', configId: f.configId, member: f.member });
    expect(h.requests.map(r => r.op)).toEqual(['stop-member']);
  });

  it('restart does not overwrite gateway stop reason when revalidation fails after stop', async () => {
    const f = fixture();
    setWecomFleetDesiredState(f.configId, 'running', { root: f.root });
    const h = harness(f.root, { 'stop-member': [stoppedOk] });
    h.control.afterWait = () => {
      setWecomFleetDesiredStopped(f.configId, 'replaced', { root: f.root });
      h.control.external = { kind: 'external', source: 'instance_lock', pid: 8888 };
    };

    const result = await runWecomLifecycle(req('restart', f.configId), h.deps);
    expect(result).toMatchObject({
      ok: false,
      reason: 'external_instance',
      desired: 'stopped',
      stopReason: 'replaced',
    });
    expect(h.setDesiredCalls()).toBe(0);
    expect(h.requests.map(r => r.op)).toEqual(['stop-member']);
  });

  it('member_stopping retry fails closed with desired_state_unavailable instead of superseded when file corrupts', async () => {
    const f = fixture();
    const desiredPath = wecomFleetDesiredStatePath(f.root);
    const h = harness(f.root, { 'start-member': [fail('member_stopping')] }, [
      liveRow(f.member, { pid: 100 }),
      { ...liveRow(f.member, { pid: 0 }), status: 'stopped', alive: false },
    ]);
    h.control.afterWait = () => {
      writeFileSync(desiredPath, '{ broken');
    };

    const result = await runWecomLifecycle(req('start', f.configId), h.deps);
    expect(result).toMatchObject({ ok: false, reason: 'desired_state_unavailable', configId: f.configId, member: f.member });
    expect(readFileSync(desiredPath, 'utf8')).toBe('{ broken');
    expect(h.requests).toHaveLength(1);
  });

  it('member_stopping retry revalidates external instance, config file, and registry before submitting retry', async () => {
    for (const scenario of [
      {
        name: 'external_instance',
        mutate: (_f: ReturnType<typeof fixture>, h: ReturnType<typeof harness>) => {
          h.control.external = { kind: 'external', source: 'same_bot', configId: 'b'.repeat(64), pid: 5555 };
        },
        expected: 'external_instance',
      },
      {
        name: 'configuration_missing',
        mutate: (f: ReturnType<typeof fixture>) => {
          rmSync(f.file);
        },
        expected: 'configuration_missing',
      },
      {
        name: 'unknown_connection',
        mutate: (f: ReturnType<typeof fixture>) => {
          writeFileSync(join(f.root, 'config-registry.json'), JSON.stringify({ version: 1, paths: [] }));
        },
        expected: 'unknown_connection',
      },
      {
        name: 'registry_unavailable',
        mutate: (f: ReturnType<typeof fixture>) => {
          writeFileSync(join(f.root, 'config-registry.json'), 'broken');
        },
        expected: 'registry_unavailable',
      },
    ] as const) {
      const f = fixture();
      const h = harness(f.root, { 'start-member': [fail('member_stopping')] }, [
        liveRow(f.member, { pid: 100 }),
        { ...liveRow(f.member, { pid: 0 }), status: 'stopped', alive: false },
      ]);
      h.control.afterWait = () => scenario.mutate(f, h);

      const result = await runWecomLifecycle(req('start', f.configId), h.deps);
      expect(result, scenario.name).toMatchObject({ ok: false, reason: scenario.expected });
      expect(h.requests, scenario.name).toHaveLength(1);
    }
  });
});

describe('PID reuse blindness and strict generation identity', () => {
  it('settle reports gateway_exited when same PID fails process attestation (attestedAlive: false)', async () => {
    const f = fixture();
    const h = harness(f.root, { 'start-member': [started] }, [
      liveRow(f.member, { pid: 4242, attestedAlive: true }),
      liveRow(f.member, { pid: 4242, attestedAlive: false }),
    ]);

    const result = await runWecomLifecycle(req('start', f.configId), h.deps);
    expect(result).toMatchObject({ ok: false, reason: 'gateway_exited', configId: f.configId });
  });

  it('settle reports gateway_exited when initial row already has attestedAlive: false', async () => {
    const f = fixture();
    const h = harness(f.root, { 'start-member': [started] }, [
      liveRow(f.member, { pid: 4242, attestedAlive: false }),
    ]);

    const result = await runWecomLifecycle(req('start', f.configId), h.deps);
    expect(result).toMatchObject({ ok: false, reason: 'gateway_exited' });
    expect(h.sleepSteps).toEqual([]);
  });

  it.each([
    ['processStart changed', { processStart: 'boot-1:200' }],
    ['restarts incremented', { restarts: 1 }],
    ['startedAt changed', { startedAt: '2026-01-01T00:00:05.000Z' }],
    ['pidNamespace changed', { pidNamespace: 'pid:[4026539999]' }],
  ] as const)('settle reports gateway_exited when same PID changes generation (%s)', async (_label, nextDiff) => {
    const f = fixture();
    const h = harness(f.root, { 'start-member': [started] }, [
      liveRow(f.member, { pid: 4242 }),
      liveRow(f.member, { pid: 4242, ...nextDiff }),
    ]);

    const result = await runWecomLifecycle(req('start', f.configId), h.deps);
    expect(result).toMatchObject({ ok: false, reason: 'gateway_exited' });
  });

  it.each([0, 1, -1, 1.5, Number.NaN])('settle rejects invalid pid %s even when row reports online and alive', async (badPid) => {
    const f = fixture();
    const h = harness(f.root, { 'start-member': [started] }, [
      liveRow(f.member, { pid: badPid }),
    ]);

    const result = await runWecomLifecycle(req('start', f.configId), h.deps);
    expect(result).toMatchObject({ ok: false, reason: 'gateway_exited' });
    expect(h.sleepSteps).toEqual([]);
  });

  it.each([
    ['attestedAlive becomes false', { attestedAlive: false }],
    ['processStart changed', { processStart: 'boot-1:200' }],
    ['restarts incremented', { restarts: 1 }],
    ['startedAt changed', { startedAt: '2026-01-01T00:00:05.000Z' }],
    ['pidNamespace changed', { pidNamespace: 'pid:[4026539999]' }],
  ] as const)('waitGenerationGone exits immediately without waiting 90s when old generation changes (%s)', async (_label, nextDiff) => {
    const f = fixture();
    const h = harness(f.root, { 'start-member': [fail('member_stopping'), started] }, [
      liveRow(f.member, { pid: 4242 }),
      liveRow(f.member, { pid: 4242, ...nextDiff }),
      liveRow(f.member, { pid: 5000, processStart: 'boot-1:300' }),
    ]);

    const result = await runWecomLifecycle(req('start', f.configId), h.deps);
    expect(result).toMatchObject({ ok: true, state: 'started' });
    expect(h.requests).toHaveLength(2);
    expect(h.elapsed()).toBeLessThan(WECOM_START_SETTLE_MS + 2_000);
  });

  it('waitGenerationGone treats invalid initial pid <= 1 as already gone', async () => {
    const f = fixture();
    const h = harness(f.root, { 'start-member': [fail('member_stopping'), started] }, [
      liveRow(f.member, { pid: 0 }),
      liveRow(f.member, { pid: 5001 }),
    ]);

    const result = await runWecomLifecycle(req('start', f.configId), h.deps);
    expect(result).toMatchObject({ ok: true, state: 'started' });
    expect(h.requests).toHaveLength(2);
  });

  it('restart settles an already-online new generation after stop-member stopped the old one and catches immediate exit', async () => {
    const f = fixture();
    setWecomFleetDesiredState(f.configId, 'running', { root: f.root });
    const h = harness(
      f.root,
      { 'stop-member': [stoppedOk], 'start-member': [alreadyOnline] },
      [
        liveRow(f.member, { pid: 7001 }),
        { ...liveRow(f.member, { pid: 0 }), status: 'errored', alive: false, lastExitCode: 78 },
      ],
    );

    const result = await runWecomLifecycle(req('restart', f.configId), h.deps);
    expect(result).toMatchObject({ ok: false, reason: 'gateway_exited' });
  });

  it('restart settles an already-online new generation after stop-member stopped the old one and reports restarted when healthy', async () => {
    const f = fixture();
    setWecomFleetDesiredState(f.configId, 'running', { root: f.root });
    const h = harness(
      f.root,
      { 'stop-member': [stoppedOk], 'start-member': [alreadyOnline] },
      [liveRow(f.member, { pid: 7002 })],
    );

    const result = await runWecomLifecycle(req('restart', f.configId), h.deps);
    expect(result).toMatchObject({ ok: true, state: 'restarted' });
    expect(h.elapsed()).toBeGreaterThanOrEqual(WECOM_START_SETTLE_MS);
  });
});

describe('non-monotonic clock protection and budget clamping', () => {
  it('settle terminates within bounded steps even if wall clock jumps backwards by 1 hour mid-poll', async () => {
    const f = fixture();
    const h = harness(f.root, { 'start-member': [started] }, [liveRow(f.member)]);
    h.control.onSleep = (_step, index) => {
      if (index === 2) {
        h.setClock(h.getClock() - 3_600_000);
      }
    };

    const result = await runWecomLifecycle(req('start', f.configId), h.deps);
    expect(result).toMatchObject({ ok: true, state: 'started' });
    expect(h.sleepSteps.length).toBeLessThanOrEqual(Math.ceil(WECOM_START_SETTLE_MS / 250) + 1);
  });

  it('settle terminates within bounded steps when deps.now() is frozen or returns NaN', async () => {
    for (const badNow of [() => 1_000_000, () => Number.NaN, () => Number.POSITIVE_INFINITY]) {
      const f = fixture();
      const h = harness(f.root, { 'start-member': [started] }, [liveRow(f.member)]);
      h.deps.now = badNow;
      h.deps.sleep = async ms => {
        h.sleepSteps.push(ms);
        if (h.sleepSteps.length > 200) throw new Error('infinite loop detected');
      };

      const result = await runWecomLifecycle(req('start', f.configId), h.deps);
      expect(result).toMatchObject({ ok: true, state: 'started' });
      expect(h.sleepSteps.length).toBeLessThanOrEqual(Math.ceil(WECOM_START_SETTLE_MS / 250) + 1);
    }
  });

  it('waitGenerationGone terminates within bounded steps when wall clock jumps backwards by 1 hour', async () => {
    const f = fixture();
    const h = harness(f.root, { 'start-member': [fail('member_stopping')] }, [liveRow(f.member, { pid: 100 })]);
    h.deps.memberStopWaitMs = 1_000;
    h.control.onSleep = (_step, index) => {
      if (index === 2) {
        h.setClock(h.getClock() - 3_600_000);
      }
    };

    const result = await runWecomLifecycle(req('start', f.configId), h.deps);
    expect(result).toMatchObject({ ok: false, reason: 'member_stopping' });
    expect(h.sleepSteps.length).toBeLessThanOrEqual(Math.ceil(1_000 / 250) + 1);
  });

  it('waitGenerationGone terminates within bounded steps when deps.now() is frozen or returns NaN', async () => {
    for (const badNow of [() => 1_000_000, () => Number.NaN]) {
      const f = fixture();
      const h = harness(f.root, { 'start-member': [fail('member_stopping')] }, [liveRow(f.member, { pid: 100 })]);
      h.deps.memberStopWaitMs = 1_000;
      h.deps.now = badNow;
      h.deps.sleep = async ms => {
        h.sleepSteps.push(ms);
        if (h.sleepSteps.length > 100) throw new Error('infinite loop detected');
      };

      const result = await runWecomLifecycle(req('start', f.configId), h.deps);
      expect(result).toMatchObject({ ok: false, reason: 'member_stopping' });
      expect(h.sleepSteps.length).toBeLessThanOrEqual(Math.ceil(1_000 / 250) + 1);
    }
  });

  it('clamps non-finite and negative commandBudgetMs / memberStopWaitMs to 0 without hanging', async () => {
    for (const badBudget of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -500]) {
      const f = fixture();
      const h = harness(f.root, { 'start-member': [fail('member_stopping')] }, [liveRow(f.member, { pid: 100 })]);
      h.deps.commandBudgetMs = badBudget;
      h.deps.memberStopWaitMs = badBudget;

      const result = await runWecomLifecycle(req('start', f.configId), h.deps);
      expect(result).toMatchObject({ ok: false, reason: 'member_stopping' });
      expect(h.lockWaits).toEqual([0]);
      expect(h.outcomeWaits).toEqual([0]);
      expect(h.sleepSteps).toEqual([]);
    }
  });
});

describe('CLI argument parsing hardening', () => {
  const validId = 'a'.repeat(64);
  const validMember = wecomFleetMemberName(validId);

  it('rejects --json placed as the value of --config instead of shifting the next token into the path', () => {
    const parsed = parseWecomLifecycleArgs(['start', '--config', '--json', 'c.json'], '/w');
    expect(parsed).toMatchObject({ ok: false, help: false, json: false });
  });

  it.each([
    ['NUL byte', 'c.json\0evil'],
    ['newline injection', 'c.json\nFAKE'],
    ['carriage return injection', 'c.json\rFAKE'],
    ['ANSI escape control char', 'c.json\x1b[31m'],
    ['DEL control char', 'c.json\x7f'],
    ['spaces only', '   '],
    ['tab only', '\t'],
    ['empty string', ''],
  ] as const)('rejects --config path containing %s', (_label, badPath) => {
    expect(parseWecomLifecycleArgs(['start', '--config', badPath], '/w')).toMatchObject({ ok: false, help: false });
    expect(parseWecomLifecycleArgs(['start', '--config', badPath, '--json'], '/w')).toMatchObject({
      ok: false,
      help: false,
      json: true,
    });
  });

  it('rejects duplicate --config flags and mixing --config with positional targets', () => {
    expect(parseWecomLifecycleArgs(['start', '--config', 'a.json', '--config', 'b.json'], '/w'))
      .toMatchObject({ ok: false, help: false });
    expect(parseWecomLifecycleArgs(['start', '--config', 'a.json', validId], '/w'))
      .toMatchObject({ ok: false, help: false });
    expect(parseWecomLifecycleArgs(['start', validId, '--config', 'a.json'], '/w'))
      .toMatchObject({ ok: false, help: false });
    expect(parseWecomLifecycleArgs(['start', '--config', 'a.json', validMember], '/w'))
      .toMatchObject({ ok: false, help: false });
  });

  it('preserves valid --json placements alongside --config, configId, and member name', () => {
    expect(parseWecomLifecycleArgs(['start', '--json', '--config', 'c.json'], '/w')).toEqual({
      ok: true,
      request: { op: 'start', target: { kind: 'file', file: '/w/c.json' }, json: true },
    });
    expect(parseWecomLifecycleArgs(['start', '--config', 'c.json', '--json'], '/w')).toEqual({
      ok: true,
      request: { op: 'start', target: { kind: 'file', file: '/w/c.json' }, json: true },
    });
    expect(parseWecomLifecycleArgs(['restart', '--json', validMember], '/w')).toEqual({
      ok: true,
      request: { op: 'restart', target: { kind: 'member', name: validMember }, json: true },
    });
  });
});

describe('fail-closed external checks, prototype safety, and secretEnv validation', () => {
  it.each(['ELOOP', 'EACCES'] as const)('fails closed with external_instance when findExternalInstance throws %s', async (code) => {
    for (const op of ['start', 'restart'] as const) {
      const f = fixture();
      if (op === 'restart') setWecomFleetDesiredState(f.configId, 'running', { root: f.root });
      const desiredPath = wecomFleetDesiredStatePath(f.root);
      const before = existsSync(desiredPath) ? readFileSync(desiredPath, 'utf8') : null;
      const h = harness(f.root, {});
      h.control.external = () => {
        const err = Object.assign(new Error(`${code}: probe failed`), { code });
        throw err;
      };

      const result = await runWecomLifecycle(req(op, f.configId), h.deps);
      expect(result).toMatchObject({ ok: false, reason: 'external_instance', configId: f.configId, member: f.member });
      expect(h.requests).toEqual([]);
      const after = existsSync(desiredPath) ? readFileSync(desiredPath, 'utf8') : null;
      expect(after).toBe(before);

      const lines: string[] = [];
      const exitCode = printWecomLifecycleResult(result, true, { log: line => lines.push(line), error: () => {} });
      expect(exitCode).toBe(1);
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!)).toMatchObject({ ok: false, reason: 'external_instance' });
    }
  });

  it.each(['toString', 'constructor', '__proto__', 'unknown_source'] as const)(
    'does not leak prototype functions or undefined when external instance source is %s',
    async (badSource) => {
      const f = fixture();
      const h = harness(f.root, {});
      h.control.external = {
        kind: 'external',
        source: badSource as unknown as 'instance_lock',
        pid: 1234,
      };

      const result = await runWecomLifecycle(req('start', f.configId), h.deps);
      expect(result).toMatchObject({ ok: false, reason: 'external_instance' });
      expect(result.message).not.toContain('function ');
      expect(result.message).not.toContain('[native code]');
      expect(result.message).not.toContain('undefined');
      expect(h.requests).toEqual([]);
    },
  );

  it.each([
    ['overlong identifier', 'A'.repeat(200)],
    ['newline injection', 'WECOM_SECRET\nFAKE LINE'],
    ['NUL control char', 'WECOM_SECRET\x00EVIL'],
    ['starts with digit', '1BAD_SECRET'],
  ] as const)('ignores invalid secretEnv (%s) instead of injecting it into stop-reason message', async (_label, badEnv) => {
    const f = fixture({ secretEnv: badEnv });
    const h = harness(f.root, {
      'start-member': [name => {
        setWecomFleetDesiredStopped(f.configId, 'credential_env_missing', { root: f.root });
        return started(name);
      }],
    }, [
      liveRow(f.member),
      { ...liveRow(f.member, { pid: 0 }), status: 'errored', alive: false, lastExitCode: 78 },
    ]);

    const result = await runWecomLifecycle(req('start', f.configId), h.deps);
    expect(result).toMatchObject({ ok: false, reason: 'gateway_exited', stopReason: 'credential_env_missing' });
    expect(result.message).not.toContain(badEnv);
    expect(result.message).not.toContain('FAKE LINE');
  });

  it('handles non-object config JSON safely when building stopReasonContext', async () => {
    for (const rawJson of ['null', '[]', '"string"']) {
      const f = fixture();
      writeFileSync(f.file, rawJson);
      const h = harness(f.root, {
        'start-member': [name => {
          setWecomFleetDesiredStopped(f.configId, 'credential_env_missing', { root: f.root });
          return started(name);
        }],
      }, [
        liveRow(f.member),
        { ...liveRow(f.member, { pid: 0 }), status: 'errored', alive: false, lastExitCode: 78 },
      ]);

      const result = await runWecomLifecycle(req('start', f.configId), h.deps);
      expect(result).toMatchObject({ ok: false, reason: 'gateway_exited', stopReason: 'credential_env_missing' });
    }
  });

  it('accepts a valid 128-char POSIX secretEnv identifier in stopReasonContext', async () => {
    const maxValidEnv = 'W' + 'A'.repeat(127);
    const f = fixture({ secretEnv: maxValidEnv });
    const h = harness(f.root, {
      'start-member': [name => {
        setWecomFleetDesiredStopped(f.configId, 'credential_env_missing', { root: f.root });
        return started(name);
      }],
    }, [
      liveRow(f.member),
      { ...liveRow(f.member, { pid: 0 }), status: 'errored', alive: false, lastExitCode: 78 },
    ]);

    const result = await runWecomLifecycle(req('start', f.configId), h.deps);
    expect(result).toMatchObject({ ok: false, reason: 'gateway_exited', stopReason: 'credential_env_missing' });
    expect(result.message).toContain(maxValidEnv);
  });
});
