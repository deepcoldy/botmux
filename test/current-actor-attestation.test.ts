import { OWNER_GUARD } from '../src/services/constrained-invocation/native-process.js';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  attestCurrentExecutionLoopbackPeer,
  attestPreDispatchGitPeer,
  attestCurrentTurnLoopbackPeer,
  captureExecutionRuntimeIdentity,
  resolveDaemonCurrentActor,
  resolveLoopbackPeerProcesses,
  snapshotProcessIdentities,
} from '../src/core/current-actor-attestation.js';
import { rememberWebhookGitPreDispatchProcesses, forgetWebhookGitPreDispatchProcesses, webhookGitPreDispatchProcesses } from '../src/core/webhook-tool-credential.js';
import { resolveDaemonCurrentExecution } from '../src/core/current-execution.js';
import { __setProcfsLineageReaderForTest } from '../src/core/preview-port-owner.js';
import { readProcessStartIdentity } from '../src/core/session-marker.js';
import { __resetLoopbackPeersCacheForTest } from '../src/utils/loopback-peers.js';

function procStat(pid: number, ppid: number, start: string): string {
  const tail = ['S', String(ppid), '1', '1', '0', '-1', '0', '0', '0', '0', '0', '0', '0', '0', '0', '0', '0', '0', '0', start];
  return `${pid} (proc ${pid}) ${tail.join(' ')}\n`;
}

function writeProc(root: string, pid: number, ppid: number, start: string): void {
  const dir = join(root, String(pid));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'stat'), procStat(pid, ppid, start));
}

function activeSession(): any {
  return {
    session: { sessionId: 's1', status: 'active' },
    worker: { pid: 90, killed: false },
    chatId: 'oc_chat',
    larkAppId: 'cli_app',
    workerGeneration: 7,
    localProcessAttestation: {
      backendType: 'pty',
      credentialIsolated: false,
      cliPid: 100,
      cliProcStart: '1000',
      workerGeneration: 7,
    },
    managedTurnOrigin: {
      capability: 'ca'.repeat(32),
      turnId: 'om_turn',
      callerOpenId: 'ou_current',
      preexistingProcessIdentities: ['100:1000'],
    },
    initConfig: { apiOnly: false },
  };
}

const SCHEDULED_TURN_ID = 'schedule:abcdef12:12345678-1234-1234-1234-123456789abc';

function activeScheduledSession(): any {
  const ds = activeSession();
  ds.managedTurnOrigin.turnId = SCHEDULED_TURN_ID;
  ds.managedTurnOrigin.callerOpenId = 'ou_scheduler';
  ds.scheduledTurnCallers = new Map([[SCHEDULED_TURN_ID, {
    requestUserOpenId: 'ou_scheduler',
    requestLarkAppId: 'cli_app',
    source: 'schedule_creator',
    taskId: 'abcdef12',
  }]]);
  return ds;
}

describe('execution runtime identity capture', () => {
  it('keeps a valid engine-only root but rejects any half-reported root', () => {
    const ds = activeSession();
    ds.localProcessAttestation.enginePid = 200;
    ds.localProcessAttestation.engineProcStart = '3000';
    delete ds.localProcessAttestation.cliProcStart;
    expect(captureExecutionRuntimeIdentity(ds)).toBeUndefined();

    delete ds.localProcessAttestation.cliPid;
    expect(captureExecutionRuntimeIdentity(ds)).toEqual({ enginePid: 200, engineProcStart: '3000' });

    ds.localProcessAttestation.cliPid = 100;
    ds.localProcessAttestation.cliProcStart = '1000';
    delete ds.localProcessAttestation.engineProcStart;
    expect(captureExecutionRuntimeIdentity(ds)).toBeUndefined();
  });
});

describe('daemon current actor attestation', () => {
  afterEach(() => {
    __setProcfsLineageReaderForTest(null);
  });
  it('derives the HTTP client pid from the live kernel socket tuple', async () => {
    const procRoot = mkdtempSync(join(tmpdir(), 'actor-peer-'));
    mkdirSync(join(procRoot, 'net'), { recursive: true });
    writeFileSync(join(procRoot, 'net', 'tcp'), [
      'sl local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode',
      '0: 0100007F:C350 0100007F:1F0F 01 00000000:00000000 00:00000000 00000000 1000 0 4242',
    ].join('\n'));
    writeFileSync(join(procRoot, 'net', 'tcp6'), '');
    writeProc(procRoot, 101, 100, '2000');
    mkdirSync(join(procRoot, '101', 'fd'), { recursive: true });
    symlinkSync('socket:[4242]', join(procRoot, '101', 'fd', '7'));

    expect(await resolveLoopbackPeerProcesses({
      remoteAddress: '127.0.0.1',
      remotePort: 50_000,
      localPort: 7_951,
      procRoot,
    })).toEqual({ ok: true, peer: { pid: 101, procStart: '2000' } });
  });

  it('rejects a non-loopback request before process lookup', async () => {
    expect(await resolveLoopbackPeerProcesses({
      remoteAddress: '10.0.0.1', remotePort: 50_000, localPort: 7_951,
    })).toEqual({ ok: false, reason: 'not_loopback' });
  });

  it('honors BOTMUX_LOOPBACK_PEERS: a configured LAN peer passes the address ring and reaches local socket-inode resolution', async () => {
    const procRoot = mkdtempSync(join(tmpdir(), 'actor-peer-env-'));
    mkdirSync(join(procRoot, 'net'), { recursive: true });
    // No client-side tuple in this host's tables → a remote peer could never
    // pass; an env-allowed LOCAL peer that reaches here gets peer_unresolved,
    // proving the address ring (not the inode ring) was relaxed.
    writeFileSync(join(procRoot, 'net', 'tcp'), 'sl local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n');
    writeFileSync(join(procRoot, 'net', 'tcp6'), '');
    const prev = process.env.BOTMUX_LOOPBACK_PEERS;
    process.env.BOTMUX_LOOPBACK_PEERS = '10.0.0.1';
    __resetLoopbackPeersCacheForTest();
    try {
      expect(await resolveLoopbackPeerProcesses({
        remoteAddress: '10.0.0.1', remotePort: 50_000, localPort: 7_951, procRoot,
      })).toEqual({ ok: false, reason: 'peer_unresolved' });
      expect(await resolveLoopbackPeerProcesses({
        remoteAddress: '10.0.0.2', remotePort: 50_000, localPort: 7_951, procRoot,
      })).toEqual({ ok: false, reason: 'not_loopback' });
    } finally {
      if (prev === undefined) delete process.env.BOTMUX_LOOPBACK_PEERS;
      else process.env.BOTMUX_LOOPBACK_PEERS = prev;
      __resetLoopbackPeersCacheForTest();
      unlinkSync(join(procRoot, 'net', 'tcp'));
      unlinkSync(join(procRoot, 'net', 'tcp6'));
    }
  });

  it('keeps only proven ordinary tasks across consecutive webhook requests, a cleared origin and a new worker', () => {
    const procRoot = mkdtempSync(join(tmpdir(), 'actor-git-webhook-sequence-'));
    const ds = activeSession();
    const origin = ds.managedTurnOrigin;
    const remember = (name: string) => {
      const turnId = `trg_runas_webhook_${name}`;
      rememberWebhookGitPreDispatchProcesses(ds, turnId, procRoot);
      return webhookGitPreDispatchProcesses(ds, turnId);
    };
    try {
      writeProc(procRoot, 90, 1, '900');
      writeProc(procRoot, 100, 1, '1000');
      writeProc(procRoot, 110, 100, '1100');
      expect(remember('a')).toEqual(new Set(['110:1100']));
      ds.managedTurnOrigin = { ...origin, turnId: 'trg_runas_webhook_a' };
      writeProc(procRoot, 120, 100, '1200');
      expect(remember('b')).toEqual(new Set(['110:1100']));
      forgetWebhookGitPreDispatchProcesses(ds, 'trg_runas_webhook_a');
      ds.managedTurnOrigin = undefined;
      expect(remember('c')).toEqual(new Set(['110:1100']));
      ds.managedTurnOrigin = { ...origin, turnId: 'om_new', identityTurnId: 'trg_runas_webhook_b' };
      expect(remember('d')).toEqual(new Set(['110:1100']));
      ds.managedTurnOrigin = { ...origin, turnId: 'om_new', preexistingProcessIdentities: ['100:1000', '110:1100', '120:1200'] };
      writeProc(procRoot, 121, 120, '1210');
      writeProc(procRoot, 130, 100, '1300');
      expect(remember('e')).toEqual(new Set(['110:1100', '130:1300']));
      ds.workerGeneration++;
      ds.managedTurnOrigin = undefined;
      expect(webhookGitPreDispatchProcesses(ds, 'trg_runas_webhook_e')).toBeUndefined();
      expect(remember('f')).toEqual(new Set());
    } finally { rmSync(procRoot, { recursive: true, force: true }); }
  });

  it('proves an older Git task only from a matching pre-dispatch ancestry', () => {
    const procRoot = mkdtempSync(join(tmpdir(), 'actor-git-prior-'));
    const ds = activeSession();
    ds.managedTurnOrigin.turnId = 'trg_runas_webhook_a';
    ds.managedTurnOrigin.preexistingProcessIdentities = ['100:1000', '110:1100', '120:1200'];
    const before = new Set(['100:1000', '110:1100']);
    const attest = (pid: number, procStart: string) => ({
      sessionId: 's1', peer: { pid, procStart }, findSession: () => ds, procRoot,
    });
    try {
      writeProc(procRoot, 90, 1, '900');
      writeProc(procRoot, 100, 1, '1000');
      writeProc(procRoot, 110, 100, '1100');
      writeProc(procRoot, 111, 110, '2000');
      writeProc(procRoot, 120, 100, '1200');
      writeProc(procRoot, 121, 120, '2000');
      writeProc(procRoot, 130, 100, '2000');
      expect(attestCurrentExecutionLoopbackPeer(attest(111, '2000'))).toBeNull();
      expect(attestPreDispatchGitPeer(attest(111, '2000'), before)).toBe(true);
      expect(attestPreDispatchGitPeer(attest(121, '2000'), before)).toBe(false);
      expect(attestPreDispatchGitPeer(attest(130, '2000'), before)).toBe(false);
      expect(attestCurrentExecutionLoopbackPeer(attest(130, '2000'))).not.toBeNull();
      expect(attestPreDispatchGitPeer(attest(111, 'stale-start'), before)).toBe(false);

      writeProc(procRoot, 110, 100, '3000');
      expect(attestPreDispatchGitPeer(attest(111, '2000'), before)).toBe(false);
      writeProc(procRoot, 110, 1, '1100');
      expect(attestPreDispatchGitPeer(attest(111, '2000'), before)).toBe(false);
    } finally { rmSync(procRoot, { recursive: true, force: true }); }
  });

  it('binds a live client descendant to the in-memory turn caller', async () => {
    const procRoot = mkdtempSync(join(tmpdir(), 'actor-proc-'));
    writeProc(procRoot, 90, 1, '900');
    writeProc(procRoot, 100, 1, '1000');
    writeProc(procRoot, 101, 100, '2000');
    const ds = activeSession();
    const resolveIdentity = vi.fn(async () => ({
      openId: 'ou_current', type: 'user' as const, email: 'Current.User@Example.COM',
    }));

    await expect(resolveDaemonCurrentActor({
      sessionId: 's1',
      peer: { pid: 101, procStart: '2000' },
      findSession: () => ds,
      resolveIdentity,
      procRoot,
    })).resolves.toMatchObject({
      ok: true,
      document: {
        actor: { email: 'current.user@example.com' },
        chatId: 'oc_chat',
        turnId: 'om_turn',
      },
    });
    expect(resolveIdentity).toHaveBeenCalledWith('cli_app', 'ou_current');
  });

  it('proves the exact scheduled turn against the live caller registry', async () => {
    const procRoot = mkdtempSync(join(tmpdir(), 'actor-proc-'));
    writeProc(procRoot, 90, 1, '900');
    writeProc(procRoot, 100, 1, '1000');
    writeProc(procRoot, 101, 100, '2000');
    const ds = activeScheduledSession();

    await expect(resolveDaemonCurrentActor({
      sessionId: 's1',
      peer: { pid: 101, procStart: '2000' },
      findSession: () => ds,
      resolveIdentity: async () => ({
        openId: 'ou_scheduler', type: 'user' as const, email: 'scheduler@example.com',
      }),
      procRoot,
    })).resolves.toMatchObject({ ok: true });
  });

  it('proves an ownerless schedule child tool actor without creating a workflow caller', async () => {
    const procRoot = mkdtempSync(join(tmpdir(), 'actor-proc-'));
    writeProc(procRoot, 90, 1, '900');
    writeProc(procRoot, 100, 1, '1000');
    const ds = activeScheduledSession();
    delete ds.managedTurnOrigin.callerOpenId;
    ds.scheduledTurnCallers = undefined;
    ds.scheduledToolActors = new Map([[SCHEDULED_TURN_ID, {
      openId: 'ou_scheduler', unionId: 'on_scheduler',
    }]]);
    const request = () => resolveDaemonCurrentActor({
      sessionId: 's1',
      peer: { pid: 100, procStart: '1000' },
      findSession: () => ds,
      resolveIdentity: async () => ({
        openId: 'ou_scheduler', type: 'user' as const, email: 'scheduler@example.com',
      }),
      procRoot,
      expectedScheduledTurnId: SCHEDULED_TURN_ID,
    });

    await expect(request()).resolves.toMatchObject({ ok: true });
    expect(ds.managedTurnOrigin.callerOpenId).toBeUndefined();
    expect(ds.scheduledTurnCallers).toBeUndefined();

    ds.scheduledToolActors = undefined;
    await expect(request()).resolves.toEqual({
      ok: false, error: 'current_actor_unverified',
    });

    ds.scheduledToolActors = new Map([[SCHEDULED_TURN_ID, {
      openId: 'ou_scheduler', unionId: 'on_scheduler',
    }]]);
    await expect(resolveDaemonCurrentActor({
      sessionId: 's1',
      peer: { pid: 100, procStart: '1000' },
      findSession: () => ds,
      resolveIdentity: async () => {
        ds.scheduledToolActors = undefined;
        return { openId: 'ou_scheduler', type: 'user' as const, email: 'scheduler@example.com' };
      },
      procRoot,
    })).resolves.toEqual({ ok: false, error: 'current_actor_unverified' });
  });

  it('hides the scheduled tool actor from attestation callers that do not opt in', () => {
    const procRoot = mkdtempSync(join(tmpdir(), 'actor-proc-'));
    writeProc(procRoot, 90, 1, '900');
    writeProc(procRoot, 100, 1, '1000');
    const ds = activeScheduledSession();
    delete ds.managedTurnOrigin.callerOpenId;
    ds.scheduledTurnCallers = undefined;
    ds.scheduledToolActors = new Map([[SCHEDULED_TURN_ID, {
      openId: 'ou_scheduler', unionId: 'on_scheduler',
    }]]);
    const base = {
      sessionId: 's1',
      peer: { pid: 100, procStart: '1000' },
      findSession: () => ds,
      procRoot,
    };

    // Workflow / current-execution / session-auth callers never set the
    // opt-in: the execution proof stays callerless rather than promoting the
    // exact-turn tool actor into a human caller, and the turn proof (which
    // requires an ou_ caller) is refused outright.
    const silentProof = attestCurrentExecutionLoopbackPeer(base);
    expect(silentProof?.callerOpenId).toBeUndefined();
    expect(attestCurrentTurnLoopbackPeer(base)).toBeNull();
    expect(attestCurrentExecutionLoopbackPeer({
      ...base, expectedScheduledTurnId: SCHEDULED_TURN_ID,
    })).toBeNull();

    // Only the two narrow identity routes opt in explicitly.
    expect(attestCurrentExecutionLoopbackPeer({ ...base, allowScheduledToolActor: true }))
      .toMatchObject({ callerOpenId: 'ou_scheduler' });
    expect(attestCurrentTurnLoopbackPeer({ ...base, allowScheduledToolActor: true }))
      .toMatchObject({ callerOpenId: 'ou_scheduler' });
  });

  it('rejects a missing, different, or cleaned-up scheduled turn', async () => {
    const procRoot = mkdtempSync(join(tmpdir(), 'actor-proc-'));
    writeProc(procRoot, 90, 1, '900');
    writeProc(procRoot, 100, 1, '1000');
    const ds = activeScheduledSession();
    const request = (expectedScheduledTurnId: string) => resolveDaemonCurrentActor({
      sessionId: 's1',
      peer: { pid: 100, procStart: '1000' },
      findSession: () => ds,
      resolveIdentity: async () => ({
        openId: 'ou_scheduler', type: 'user' as const, email: 'scheduler@example.com',
      }),
      procRoot,
      expectedScheduledTurnId,
    });

    await expect(request(
      'schedule:abcdef12:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    )).resolves.toEqual({ ok: false, error: 'current_actor_unverified' });

    ds.scheduledTurnCallers = undefined;
    await expect(request(SCHEDULED_TURN_ID)).resolves.toEqual({
      ok: false, error: 'current_actor_unverified',
    });
  });

  it('rejects scheduled-turn registry cleanup during identity lookup', async () => {
    const procRoot = mkdtempSync(join(tmpdir(), 'actor-proc-'));
    writeProc(procRoot, 90, 1, '900');
    writeProc(procRoot, 100, 1, '1000');
    const ds = activeScheduledSession();

    await expect(resolveDaemonCurrentActor({
      sessionId: 's1',
      peer: { pid: 100, procStart: '1000' },
      findSession: () => ds,
      resolveIdentity: async () => {
        ds.scheduledTurnCallers = undefined;
        return { openId: 'ou_scheduler', type: 'user' as const, email: 'scheduler@example.com' };
      },
      procRoot,
      expectedScheduledTurnId: SCHEDULED_TURN_ID,
    })).resolves.toEqual({ ok: false, error: 'current_actor_unverified' });
  });

  it('binds an RPC tool descendant to the independently attested engine root', async () => {
    const procRoot = mkdtempSync(join(tmpdir(), 'actor-proc-'));
    writeProc(procRoot, 90, 1, '900');
    writeProc(procRoot, 100, 1, '1000');
    writeProc(procRoot, 200, 90, '3000');
    writeProc(procRoot, 201, 200, '3100');
    const ds = activeSession();
    ds.localProcessAttestation.enginePid = 200;
    ds.localProcessAttestation.engineProcStart = '3000';
    ds.managedTurnOrigin.preexistingProcessIdentities = ['100:1000', '200:3000'];
    const resolveIdentity = vi.fn(async () => ({
      openId: 'ou_current', type: 'user' as const, email: 'current@example.com',
    }));

    await expect(resolveDaemonCurrentActor({
      sessionId: 's1',
      peer: { pid: 201, procStart: '3100' },
      findSession: () => ds,
      resolveIdentity,
      procRoot,
    })).resolves.toMatchObject({
      ok: true,
      document: { actor: { email: 'current@example.com' } },
    });
  });

  it('rejects a peer rooted in another still-active session', async () => {
    const procRoot = mkdtempSync(join(tmpdir(), 'actor-proc-'));
    writeProc(procRoot, 90, 1, '900');
    writeProc(procRoot, 91, 1, '901');
    writeProc(procRoot, 100, 1, '1000');
    writeProc(procRoot, 200, 91, '3000');
    writeProc(procRoot, 201, 200, '3100');
    const target = activeSession();
    const other = activeSession();
    other.session.sessionId = 's2';
    other.worker = { pid: 91, killed: false };
    delete other.localProcessAttestation.cliPid;
    delete other.localProcessAttestation.cliProcStart;
    other.localProcessAttestation.enginePid = 200;
    other.localProcessAttestation.engineProcStart = '3000';
    other.managedTurnOrigin.preexistingProcessIdentities = ['200:3000'];
    const sessions = new Map([['s1', target], ['s2', other]]);
    const resolveIdentity = vi.fn();

    await expect(resolveDaemonCurrentActor({
      sessionId: 's1',
      peer: { pid: 201, procStart: '3100' },
      findSession: id => sessions.get(id),
      resolveIdentity,
      procRoot,
    })).resolves.toEqual({ ok: false, error: 'current_actor_unverified' });
    expect(resolveIdentity).not.toHaveBeenCalled();
  });

  it('supports the RPC opening window before the viewer CLI PID exists', async () => {
    const procRoot = mkdtempSync(join(tmpdir(), 'actor-proc-'));
    writeProc(procRoot, 90, 1, '900');
    writeProc(procRoot, 200, 90, '3000');
    writeProc(procRoot, 201, 200, '3100');
    const ds = activeSession();
    delete ds.localProcessAttestation.cliPid;
    delete ds.localProcessAttestation.cliProcStart;
    ds.localProcessAttestation.enginePid = 200;
    ds.localProcessAttestation.engineProcStart = '3000';
    ds.managedTurnOrigin.preexistingProcessIdentities = ['200:3000'];

    await expect(resolveDaemonCurrentActor({
      sessionId: 's1',
      peer: { pid: 201, procStart: '3100' },
      findSession: () => ds,
      resolveIdentity: async () => ({
        openId: 'ou_current', type: 'user' as const, email: 'current@example.com',
      }),
      procRoot,
    })).resolves.toMatchObject({ ok: true });
  });

  it('rejects an RPC engine PID whose process identity is stale', async () => {
    const procRoot = mkdtempSync(join(tmpdir(), 'actor-proc-'));
    writeProc(procRoot, 90, 1, '900');
    writeProc(procRoot, 100, 1, '1000');
    writeProc(procRoot, 200, 90, 'reused');
    writeProc(procRoot, 201, 200, '3100');
    const ds = activeSession();
    ds.localProcessAttestation.enginePid = 200;
    ds.localProcessAttestation.engineProcStart = 'original';
    ds.managedTurnOrigin.preexistingProcessIdentities = ['100:1000', '200:original'];
    const resolveIdentity = vi.fn();

    await expect(resolveDaemonCurrentActor({
      sessionId: 's1',
      peer: { pid: 201, procStart: '3100' },
      findSession: () => ds,
      resolveIdentity,
      procRoot,
    })).resolves.toEqual({ ok: false, error: 'current_actor_unverified' });
    expect(resolveIdentity).not.toHaveBeenCalled();
  });

  it('rejects a same-uid process outside the attested CLI lineage', async () => {
    const procRoot = mkdtempSync(join(tmpdir(), 'actor-proc-'));
    writeProc(procRoot, 90, 1, '900');
    writeProc(procRoot, 100, 1, '1000');
    writeProc(procRoot, 200, 1, '3000');
    const resolveIdentity = vi.fn(async () => ({
      openId: 'ou_current', type: 'user' as const, email: 'current@example.com',
    }));
    await expect(resolveDaemonCurrentActor({
      sessionId: 's1',
      peer: { pid: 200, procStart: '3000' },
      findSession: () => activeSession(),
      resolveIdentity,
      procRoot,
    })).resolves.toEqual({ ok: false, error: 'current_actor_unverified' });
    expect(resolveIdentity).not.toHaveBeenCalled();
  });

  it('fails closed when a mid-ancestor stat between peer and trusted root is unreadable', async () => {
    // Lineage: peer 101 -> 102 -> trusted CLI root 100. The walk must not skip
    // an unreadable hop to "find" the root above it; the peer's own stat stays
    // readable so this exercises the in-walk catch, not peer resolution.
    const procRoot = mkdtempSync(join(tmpdir(), 'actor-proc-'));
    writeProc(procRoot, 90, 1, '900');
    writeProc(procRoot, 100, 1, '1000');
    writeProc(procRoot, 102, 100, '1200');
    writeProc(procRoot, 101, 102, '1100');
    const input = {
      sessionId: 's1',
      peer: { pid: 101, procStart: '1100' },
      findSession: () => activeSession(),
      procRoot,
    };
    // Positive control: the same chain is attested while the hop is readable.
    expect(resolveDaemonCurrentExecution(input)).toMatchObject({
      schema: 'botmux.current-execution.v1', status: 'verified', sessionId: 's1', turnId: 'om_turn',
    });
    rmSync(join(procRoot, '102', 'stat'), { force: true });
    expect(resolveDaemonCurrentExecution(input)).toBeNull();
  });

  it('rejects a new descendant reached through an old-turn child', async () => {
    const procRoot = mkdtempSync(join(tmpdir(), 'actor-proc-'));
    writeProc(procRoot, 90, 1, '900');
    writeProc(procRoot, 100, 1, '1000');
    writeProc(procRoot, 101, 100, '1100');
    writeProc(procRoot, 102, 101, '1200');
    const ds = activeSession();
    ds.managedTurnOrigin.preexistingProcessIdentities = ['100:1000', '101:1100'];
    const resolveIdentity = vi.fn(async () => ({
      openId: 'ou_current', type: 'user' as const, email: 'current@example.com',
    }));
    await expect(resolveDaemonCurrentActor({
      sessionId: 's1',
      peer: { pid: 102, procStart: '1200' },
      findSession: () => ds,
      resolveIdentity,
      procRoot,
    })).resolves.toEqual({ ok: false, error: 'current_actor_unverified' });
    expect(resolveIdentity).not.toHaveBeenCalled();
  });

  it('binds later OnlyLoops tools to the exact guarded ACP child and rejects retained tasks', () => {
    const procRoot = mkdtempSync(join(tmpdir(), 'actor-onlyloops-'));
    try {
      const ds = activeSession();
      ds.session.cliId = 'onlyloops';
      writeProc(procRoot, 90, 1, '900');
      for (let pid = 100; pid <= 104; pid++) writeProc(procRoot, pid, pid - 1, String(pid * 10));
      const prior = ds.managedTurnOrigin.preexistingProcessIdentities;
      prior.push('101:1010', '102:1020');
      const cmd = (pid: number, args: string[]) => writeFileSync(join(procRoot, String(pid), 'cmdline'), args.join('\0') + '\0');
      const args = ['/native/cli.js', 'acp', '--sessions-dir', '/sessions', '--model', 'm'];
      cmd(100, ['/node', 'onlyloops-runner.js', '--onlyloops-bin', args[0], '--sessions-dir', '/sessions', '--node-bin', '/native/node']);
      cmd(101, ['/bin/sh', '-c', OWNER_GUARD, 'botmux-model-only', ...args]);
      cmd(102, ['node', ...args]);
      symlinkSync('/native/node', join(procRoot, '102', 'exe'));
      const check = (pid: number) => resolveDaemonCurrentExecution({
        sessionId: 's1', peer: { pid, procStart: String(pid * 10) }, findSession: () => ds, procRoot,
      })?.status ?? 'blocked';
      expect(check(103)).toBe('verified');
      expect(check(101)).toBe('blocked');
      expect(check(102)).toBe('blocked');
      prior.push('103:1030');
      expect(check(103)).toBe('blocked');
      expect(check(104)).toBe('blocked');
      prior.pop();
      ds.session.cliId = 'codex';
      expect(check(103)).toBe('blocked');
      ds.session.cliId = 'onlyloops';
      cmd(102, ['node', ...args, 'other']);
      expect(check(103)).toBe('blocked');
      cmd(102, ['node', ...args]);
      cmd(101, ['/bin/sh', '-c', 'other', 'botmux-model-only', ...args]);
      expect(check(103)).toBe('blocked');
    } finally { rmSync(procRoot, { recursive: true, force: true }); }
  });

  describe('persistent native Codex tool host', () => {
    function fixture() {
      const procRoot = mkdtempSync(join(tmpdir(), 'actor-codex-host-'));
      writeProc(procRoot, 90, 1, '900');
      writeProc(procRoot, 100, 1, '1000');
      writeProc(procRoot, 101, 100, '1100');
      writeProc(procRoot, 102, 101, '2000');
      symlinkSync('/release/bin/codex', join(procRoot, '100', 'exe'));
      symlinkSync('/release/bin/codex-code-mode-host', join(procRoot, '101', 'exe'));
      writeFileSync(join(procRoot, '101', 'cmdline'), 'codex-code-mode-host\0');
      const ds = activeSession();
      ds.managedTurnOrigin.preexistingProcessIdentities = ['100:1000', '101:1100'];
      const resolveIdentity = vi.fn(async () => ({
        openId: 'ou_current', type: 'user' as const, email: 'current@example.com',
      }));
      const input = { sessionId: 's1', peer: { pid: 102, procStart: '2000' },
        findSession: () => ds, resolveIdentity, procRoot };
      const check = (pid = 102, procStart = '2000') => resolveDaemonCurrentActor({
        ...input, peer: { pid, procStart },
      });
      return { procRoot, ds, resolveIdentity, check, input };
    }

    it('accepts a fresh command through the attested CLI native host on a later turn', async () => {
      const { check, input } = fixture();
      await expect(check()).resolves.toMatchObject({ ok: true,
        document: { actor: { email: 'current@example.com' }, turnId: 'om_turn' } });
      expect(resolveDaemonCurrentExecution(input)).toMatchObject({ status: 'verified', turnId: 'om_turn' });
      // Incremental auth uses this same proof before creating a user grant.
      expect(attestCurrentTurnLoopbackPeer(input)).toMatchObject({ callerOpenId: 'ou_current', turnId: 'om_turn' });
    });

    it('requires the App runner to attest its nested app-server before new tools can cross turns', async () => {
      const { procRoot, ds, check, input } = fixture();
      writeProc(procRoot, 95, 1, '950');
      writeProc(procRoot, 100, 95, '1000');
      symlinkSync('/usr/bin/node', join(procRoot, '95', 'exe'));
      ds.session.cliId = 'codex';
      ds.localProcessAttestation.cliPid = 95;
      ds.localProcessAttestation.cliProcStart = '950';
      ds.managedTurnOrigin.preexistingProcessIdentities.push('95:950');
      writeFileSync(join(procRoot, '100', 'cmdline'), 'codex\0app-server\0');
      // The runner is the CLI entry; the persistent native engine below it
      // must not be mistaken for a previous-turn tool.
      expect(resolveDaemonCurrentExecution(input)).toBeNull();
      ds.localProcessAttestation.enginePid = 100;
      ds.localProcessAttestation.engineProcStart = '1000';
      expect(resolveDaemonCurrentExecution(input)).toMatchObject({ status: 'verified' });
      await expect(check()).resolves.toMatchObject({ ok: true });
      ds.managedTurnOrigin.preexistingProcessIdentities.push('102:2000');
      writeProc(procRoot, 103, 102, '3000');
      await expect(check(103, '3000')).resolves.toEqual({ ok: false, error: 'current_actor_unverified' });
      writeProc(procRoot, 100, 95, 'recycled');
      expect(resolveDaemonCurrentExecution(input)).toBeNull();
    });

    it.each([
      ['100', '/release/bin/claude'],
      ['101', '/another-release/codex-code-mode-host'],
      ['101', '/release/bin/node'],
      ['101', '/release/bin/codex-code-mode-host (deleted)'],
      ['101', null],
    ])('rejects an unverified executable %s -> %s even with a matching argv name', async (pid, executable) => {
      const { procRoot, check, resolveIdentity } = fixture();
      unlinkSync(join(procRoot, pid!, 'exe'));
      if (executable) symlinkSync(executable, join(procRoot, pid!, 'exe'));
      await expect(check()).resolves.toEqual({ ok: false, error: 'current_actor_unverified' });
      expect(resolveIdentity).not.toHaveBeenCalled();
    });

    it('uses the new turn sender while refusing the previous command below the same host', async () => {
      const { procRoot, ds, check, resolveIdentity } = fixture();
      await expect(check()).resolves.toMatchObject({ ok: true });
      ds.managedTurnOrigin.preexistingProcessIdentities.push('102:2000');
      ds.managedTurnOrigin.turnId = 'om_next';
      ds.managedTurnOrigin.callerOpenId = 'ou_next';
      ds.managedTurnOrigin.capability = 'db'.repeat(32);
      writeProc(procRoot, 103, 101, '3000');
      resolveIdentity.mockResolvedValue({ openId: 'ou_next', type: 'user', email: 'next@example.com' });
      await expect(check(103, '3000')).resolves.toMatchObject({ ok: true,
        document: { actor: { email: 'next@example.com' }, turnId: 'om_next' } });
      await expect(check()).resolves.toEqual({ ok: false, error: 'current_actor_unverified' });
    });

    it('does not grant the persistent host itself current-turn authority', async () => {
      const { check } = fixture();
      await expect(check(101, '1100')).resolves.toEqual({ ok: false, error: 'current_actor_unverified' });
    });

    it('still rejects a previous-turn command and new descendants below it', async () => {
      const { procRoot, ds, check } = fixture();
      ds.managedTurnOrigin.preexistingProcessIdentities.push('102:2000');
      writeProc(procRoot, 103, 102, '3000');
      await expect(check()).resolves.toEqual({ ok: false, error: 'current_actor_unverified' });
      await expect(check(103, '3000')).resolves.toEqual({ ok: false, error: 'current_actor_unverified' });
    });

    it('rejects a host with arguments or a parent outside the attested roots', async () => {
      const { procRoot, check } = fixture();
      writeFileSync(join(procRoot, '101', 'cmdline'), 'codex-code-mode-host\0unexpected\0');
      await expect(check()).resolves.toEqual({ ok: false, error: 'current_actor_unverified' });
      writeFileSync(join(procRoot, '101', 'cmdline'), 'codex-code-mode-host\0\0');
      await expect(check()).resolves.toEqual({ ok: false, error: 'current_actor_unverified' });
      writeFileSync(join(procRoot, '101', 'cmdline'), 'codex-code-mode-host\0');
      writeProc(procRoot, 101, 99, '1100');
      await expect(check()).resolves.toEqual({ ok: false, error: 'current_actor_unverified' });
    });

    it('rejects reused tool PIDs and authority revoked during identity lookup', async () => {
      const { procRoot, ds, resolveIdentity, check } = fixture();
      writeProc(procRoot, 102, 101, 'changed');
      await expect(check()).resolves.toEqual({ ok: false, error: 'current_actor_unverified' });
      writeProc(procRoot, 102, 101, '2000');
      resolveIdentity.mockImplementation(async () => {
        ds.managedTurnOrigin = undefined;
        return { openId: 'ou_current', type: 'user' as const, email: 'current@example.com' };
      });
      await expect(check()).resolves.toEqual({ ok: false, error: 'current_actor_unverified' });
    });
  });

  describe('native Codex behind a launcher root', () => {
    function launcherFixture() {
      const procRoot = mkdtempSync(join(tmpdir(), 'actor-codex-launcher-'));
      writeProc(procRoot, 90, 1, '900');
      writeProc(procRoot, 99, 1, '990');
      writeProc(procRoot, 100, 99, '1000');
      writeProc(procRoot, 101, 100, '1100');
      writeProc(procRoot, 102, 101, '2000');
      symlinkSync('/usr/bin/node', join(procRoot, '99', 'exe'));
      symlinkSync('/release/bin/codex', join(procRoot, '100', 'exe'));
      symlinkSync('/release/bin/codex-code-mode-host', join(procRoot, '101', 'exe'));
      writeFileSync(join(procRoot, '100', 'cmdline'), 'codex\0');
      writeFileSync(join(procRoot, '101', 'cmdline'), 'codex-code-mode-host\0');
      const ds = activeSession();
      ds.session.cliId = 'codex';
      ds.localProcessAttestation.cliPid = 99;
      ds.localProcessAttestation.cliProcStart = '990';
      ds.managedTurnOrigin.preexistingProcessIdentities = ['100:1000', '101:1100'];
      const attest = (pid = 102, procStart = '2000', onRefusal?: (reason: string) => void) =>
        resolveDaemonCurrentExecution({
          sessionId: 's1', peer: { pid, procStart }, findSession: () => ds, procRoot, onRefusal,
        });
      return { procRoot, ds, attest };
    }

    it('accepts a new tool below the pre-existing native codex and its host', () => {
      const { attest } = launcherFixture();
      expect(attest()).toMatchObject({ status: 'verified', turnId: 'om_turn' });
    });

    it('does not treat the native dispatcher as an older Git task', () => {
      const { procRoot, ds } = launcherFixture();
      try {
        expect(attestPreDispatchGitPeer({
          sessionId: 's1', peer: { pid: 102, procStart: '2000' }, findSession: () => ds, procRoot,
        }, new Set(['100:1000', '101:1100']))).toBe(false);
      } finally { rmSync(procRoot, { recursive: true, force: true }); }
    });

    it('does not traverse an old direct child named codex when the session does not run Codex', () => {
      const { procRoot, ds, attest } = launcherFixture();
      ds.session.cliId = 'claude';
      rmSync(join(procRoot, '99', 'exe'));
      symlinkSync('/usr/local/bin/claude', join(procRoot, '99', 'exe'));
      writeProc(procRoot, 120, 100, '4000');
      expect(attest(120, '4000')).toBeNull();
    });

    it('does not let the native codex itself claim the turn', () => {
      const { attest } = launcherFixture();
      expect(attest(100, '1000')).toBeNull();
    });

    it('still refuses a tool below a pre-existing old tool', () => {
      const { procRoot, ds, attest } = launcherFixture();
      writeProc(procRoot, 103, 100, '1300');
      writeProc(procRoot, 104, 103, '3000');
      ds.managedTurnOrigin.preexistingProcessIdentities.push('103:1300');
      expect(attest(104, '3000')).toBeNull();
    });

    it('refuses a native codex whose parent is not a trusted root', () => {
      const { procRoot, attest } = launcherFixture();
      writeProc(procRoot, 98, 1, '980');
      writeProc(procRoot, 100, 98, '1000');
      expect(attest()).toBeNull();
    });

    it('refuses a native codex spawned by a non-root intermediate process under a trusted root', () => {
      const { procRoot, ds, attest } = launcherFixture();
      // A node launcher (98) is a direct child of the trusted root (99) but is
      // not itself a root. A native codex (105) it spawned is only traversable
      // when its OWN parent is a trusted root (isNativeCodexProcess's
      // trustedRootPids.has(parent) guard); merely having a trusted grandparent
      // must not let it through.
      writeProc(procRoot, 98, 99, '980');
      symlinkSync('/usr/bin/node', join(procRoot, '98', 'exe'));
      writeProc(procRoot, 105, 98, '1050');
      symlinkSync('/release/bin/codex', join(procRoot, '105', 'exe'));
      writeFileSync(join(procRoot, '105', 'cmdline'), 'codex\0');
      writeProc(procRoot, 106, 105, '3000');
      ds.managedTurnOrigin.preexistingProcessIdentities.push('105:1050');
      expect(attest(106, '3000')).toBeNull();
    });

    it('refuses a nested codex below a native codex root and reports the stop', () => {
      const { procRoot, ds, attest } = launcherFixture();
      ds.localProcessAttestation.cliPid = 100;
      ds.localProcessAttestation.cliProcStart = '1000';
      writeProc(procRoot, 110, 100, '1500');
      writeProc(procRoot, 111, 110, '3000');
      symlinkSync('/release/bin/codex', join(procRoot, '110', 'exe'));
      writeFileSync(join(procRoot, '110', 'cmdline'), '/release/bin/codex\0exec\0');
      ds.managedTurnOrigin.preexistingProcessIdentities.push('110:1500');
      const reasons: string[] = [];
      expect(attest(111, '3000', r => reasons.push(r))).toBeNull();
      expect(reasons).toHaveLength(1);
      expect(reasons[0]).toContain('pid 110 comm "proc 110" was pre-existing');
      expect(reasons[0]).toContain('trusted roots 100');
    });

    it('reports which precondition refused the proof', () => {
      const { ds, attest } = launcherFixture();
      ds.managedTurnOrigin.capability = undefined;
      const reasons: string[] = [];
      expect(attest(102, '2000', r => reasons.push(r))).toBeNull();
      expect(reasons).toEqual(['no capability']);
    });

    it('reports where the lineage walk stopped and the trusted roots', () => {
      const { procRoot, ds, attest } = launcherFixture();
      writeProc(procRoot, 103, 100, '1300');
      writeProc(procRoot, 104, 103, '3000');
      ds.managedTurnOrigin.preexistingProcessIdentities.push('103:1300');
      const reasons: string[] = [];
      expect(attest(104, '3000', r => reasons.push(r))).toBeNull();
      expect(reasons).toHaveLength(1);
      expect(reasons[0]).toContain('pid 103 comm "proc 103" was pre-existing');
      expect(reasons[0]).toContain('trusted roots 99');
    });
  });

  it('rejects a stale worker generation before identity lookup', async () => {
    const procRoot = mkdtempSync(join(tmpdir(), 'actor-proc-'));
    writeProc(procRoot, 90, 1, '900');
    writeProc(procRoot, 100, 1, '1000');
    const ds = activeSession();
    ds.localProcessAttestation.workerGeneration = 6;
    const resolveIdentity = vi.fn();
    await expect(resolveDaemonCurrentActor({
      sessionId: 's1', peer: { pid: 100, procStart: '1000' },
      findSession: () => ds, resolveIdentity, procRoot,
    })).resolves.toEqual({ ok: false, error: 'current_actor_unverified' });
    expect(resolveIdentity).not.toHaveBeenCalled();
  });

  it('rejects a turn rotation during the live Contact lookup', async () => {
    const procRoot = mkdtempSync(join(tmpdir(), 'actor-proc-'));
    writeProc(procRoot, 90, 1, '900');
    writeProc(procRoot, 100, 1, '1000');
    const ds = activeSession();
    const resolveIdentity = vi.fn(async () => {
      ds.managedTurnOrigin = { capability: 'db'.repeat(32), turnId: 'om_next', callerOpenId: 'ou_other' };
      return { openId: 'ou_current', type: 'user' as const, email: 'current@example.com' };
    });
    await expect(resolveDaemonCurrentActor({
      sessionId: 's1', peer: { pid: 100, procStart: '1000' },
      findSession: () => ds, resolveIdentity, procRoot,
    })).resolves.toEqual({ ok: false, error: 'current_actor_unverified' });
  });

  it('rejects a sender change during the live Contact lookup', async () => {
    const procRoot = mkdtempSync(join(tmpdir(), 'actor-proc-'));
    writeProc(procRoot, 90, 1, '900');
    writeProc(procRoot, 100, 1, '1000');
    const ds = activeSession();
    const resolveIdentity = vi.fn(async () => {
      ds.managedTurnOrigin.callerOpenId = 'ou_other';
      return { openId: 'ou_current', type: 'user' as const, email: 'current@example.com' };
    });
    await expect(resolveDaemonCurrentActor({
      sessionId: 's1', peer: { pid: 100, procStart: '1000' },
      findSession: () => ds, resolveIdentity, procRoot,
    })).resolves.toEqual({ ok: false, error: 'current_actor_unverified' });
  });

  it('invalidates a procfs snapshot when parent enumeration fails instead of returning a partial tree', () => {
    const procRoot = mkdtempSync(join(tmpdir(), 'actor-proc-'));
    writeProc(procRoot, 100, 1, '1000');
    writeProc(procRoot, 103, 100, '1300');
    writeFileSync(join(procRoot, '103', 'stat'), 'not a proc stat\n');

    expect(snapshotProcessIdentities(100, procRoot)).toBeUndefined();

    // A later complete rescan is safe: the old process is back in the
    // pre-existing set rather than having disappeared from a partial snapshot.
    writeProc(procRoot, 103, 100, '1300');
    expect(snapshotProcessIdentities(100, procRoot)).toEqual(['100:1000', '103:1300']);
  });

  it('tolerates unrelated short-lived ENOENT/ESRCH exits while failing closed on EACCES, EPERM, EISDIR, and missing root', () => {
    const procRoot = mkdtempSync(join(tmpdir(), 'actor-proc-enoent-'));
    try {
      writeProc(procRoot, 100, 1, '1000');
      writeProc(procRoot, 101, 100, '1100');
      // Unrelated PID directory whose stat already vanished (real ENOENT race between readdir and readFile).
      mkdirSync(join(procRoot, '999'), { recursive: true });

      expect(snapshotProcessIdentities(100, procRoot)).toEqual(['100:1000', '101:1100']);

      // Non-ENOENT filesystem error (EISDIR on stat) must still fail closed.
      mkdirSync(join(procRoot, '998', 'stat'), { recursive: true });
      expect(snapshotProcessIdentities(100, procRoot)).toBeUndefined();
      rmSync(join(procRoot, '998'), { recursive: true, force: true });

      // Root PID itself missing stat (ENOENT) must fail closed.
      rmSync(join(procRoot, '100', 'stat'));
      expect(snapshotProcessIdentities(100, procRoot)).toBeUndefined();
    } finally {
      rmSync(procRoot, { recursive: true, force: true });
    }

    // Deterministic errno checks via procfs reader seam (works identically under root UID 0).
    const errnoError = (code: string) => Object.assign(new Error(code), { code });
    const runWithErrno = (targetPid: number, code: string) => {
      __setProcfsLineageReaderForTest({
        readdirSync: (path) => (path === '/fake-proc' ? ['100', '101', '999'] : []),
        readFileSync: (path) => {
          if (path === `/fake-proc/${targetPid}/stat`) throw errnoError(code);
          if (path === '/fake-proc/100/stat') return procStat(100, 1, '1000');
          if (path === '/fake-proc/101/stat') return procStat(101, 100, '1100');
          if (path === '/fake-proc/999/stat') return procStat(999, 1, '9990');
          throw errnoError('ENOENT');
        },
      });
      return snapshotProcessIdentities(100, '/fake-proc');
    };

    expect(runWithErrno(999, 'ENOENT')).toEqual(['100:1000', '101:1100']);
    expect(runWithErrno(999, 'ESRCH')).toEqual(['100:1000', '101:1100']);
    expect(runWithErrno(999, 'EACCES')).toBeUndefined();
    expect(runWithErrno(999, 'EPERM')).toBeUndefined();
    expect(runWithErrno(100, 'ENOENT')).toBeUndefined();
    expect(runWithErrno(100, 'ESRCH')).toBeUndefined();
  });

  it('tracks procfs orphans reparented to an in-session subreaper vs init, closes subreaper fork-exit races, and fails closed on inconsistent orphans', () => {
    const errnoError = (code: string) => Object.assign(new Error(code), { code });

    // 1. Subreaper reparent race: 300 is scanned while parent 200 is alive (ppid=200),
    // then 200 exits (ENOENT) and kernel reparents 300 onto subreaper cliPid 100.
    // Meanwhile unrelated 901 is scanned with ppid=900, 900 exits (ESRCH), 901 reparents to init (1).
    let reads300 = 0;
    let reads901 = 0;
    __setProcfsLineageReaderForTest({
      readdirSync: (path) => {
        if (path === '/fake-proc') return ['100', '300', '200', '901', '900'];
        throw errnoError('ENOENT');
      },
      readFileSync: (path) => {
        if (path === '/fake-proc/100/stat') return procStat(100, 1, '1000');
        if (path === '/fake-proc/200/stat') throw errnoError('ENOENT');
        if (path === '/fake-proc/900/stat') throw errnoError('ESRCH');
        if (path === '/fake-proc/300/stat') {
          reads300++;
          return reads300 === 1 ? procStat(300, 200, '3000') : procStat(300, 100, '3000');
        }
        if (path === '/fake-proc/901/stat') {
          reads901++;
          return reads901 === 1 ? procStat(901, 900, '9010') : procStat(901, 1, '9010');
        }
        throw errnoError('ENOENT');
      },
    });
    expect(snapshotProcessIdentities(100, '/fake-proc')).toEqual(['100:1000', '300:3000']);
    expect(reads300).toBe(2);
    expect(reads901).toBe(2);

    // 2. Post-readdir fork-then-exit adopted by in-session subreaper: 200 exits (ENOENT)
    // after forking 300 (absent from initial readdir), and 300 is now visible under 100/task/*/children.
    __setProcfsLineageReaderForTest({
      readdirSync: (path) => {
        if (path === '/fake-proc') return ['100', '200'];
        if (path === '/fake-proc/100/task') return ['100'];
        throw errnoError('ENOENT');
      },
      readFileSync: (path) => {
        if (path === '/fake-proc/100/stat') return procStat(100, 1, '1000');
        if (path === '/fake-proc/200/stat') throw errnoError('ENOENT');
        if (path === '/fake-proc/100/task/100/children') return '300\n';
        if (path === '/fake-proc/300/stat') return procStat(300, 100, '3000');
        throw errnoError('ENOENT');
      },
    });
    expect(snapshotProcessIdentities(100, '/fake-proc')).toEqual(['100:1000', '300:3000']);

    // 3. Inconsistent orphan (real filesystem): 300 always claims dead parent 200 -> fail closed.
    __setProcfsLineageReaderForTest(null);
    const stuckRoot = mkdtempSync(join(tmpdir(), 'actor-proc-stuck-'));
    try {
      writeProc(stuckRoot, 100, 1, '1000');
      mkdirSync(join(stuckRoot, '200'), { recursive: true });
      writeProc(stuckRoot, 300, 200, '3000');
      expect(snapshotProcessIdentities(100, stuckRoot)).toBeUndefined();
    } finally {
      rmSync(stuckRoot, { recursive: true, force: true });
    }

    // 4. Orphan re-read fails with EACCES or points to an unknown non-init parent -> fail closed.
    for (const outcome of ['EACCES', 'unknown-ppid'] as const) {
      let reads = 0;
      __setProcfsLineageReaderForTest({
        readdirSync: (path) => {
          if (path === '/fake-proc') {
            reads = 0;
            return ['100', '300', '200'];
          }
          return [];
        },
        readFileSync: (path) => {
          if (path === '/fake-proc/100/stat') return procStat(100, 1, '1000');
          if (path === '/fake-proc/200/stat') throw errnoError('ENOENT');
          if (path === '/fake-proc/300/stat') {
            reads++;
            if (reads === 1) return procStat(300, 200, '3000');
            if (outcome === 'EACCES') throw errnoError('EACCES');
            return procStat(300, 8888, '3000');
          }
          throw errnoError('ENOENT');
        },
      });
      expect(snapshotProcessIdentities(100, '/fake-proc')).toBeUndefined();
    }
  });

  it('fails closed when supplemental task-children discovery is interrupted by another exit or a read error', () => {
    const errnoError = (code: string) => Object.assign(new Error(code), { code });
    const run = (failure: 'child-gone' | 'children-eacces' | 'children-esrch' | 'children-enoent') => {
      __setProcfsLineageReaderForTest({
        readdirSync: (path) => {
          if (path === '/fake-proc') return ['100', '200'];
          if (path === '/fake-proc/100/task') return ['100'];
          throw errnoError('ENOENT');
        },
        readFileSync: (path) => {
          if (path === '/fake-proc/100/stat') return procStat(100, 1, '1000');
          if (path === '/fake-proc/200/stat') throw errnoError('ENOENT');
          if (path === '/fake-proc/100/task/100/children') {
            if (failure === 'children-eacces') throw errnoError('EACCES');
            if (failure === 'children-enoent') throw errnoError('ENOENT');
            if (failure === 'children-esrch') throw errnoError('ESRCH');
            return '300\n';
          }
          if (path === '/fake-proc/300/stat') throw errnoError('ENOENT');
          throw errnoError('ENOENT');
        },
      });
      return snapshotProcessIdentities(100, '/fake-proc');
    };

    // 300 was absent from readdir and discovered through root's children file. If it
    // disappears before stat, its live descendants may only now be visible under an
    // already-scanned ancestor; returning root-only would silently omit them.
    expect(run('child-gone')).toBeUndefined();
    // A partial supplemental scan is not proof that no adopted descendants exist.
    expect(run('children-eacces')).toBeUndefined();
    // Every enumerated TID's children file is required coverage. Both exit
    // errnos remain fail-closed while the process stays alive and unreadable.
    expect(run('children-esrch')).toBeUndefined();
    expect(run('children-enoent')).toBeUndefined();
  });

  it('collects supplemental children reported by a non-leader thread', () => {
    const errnoError = (code: string) => Object.assign(new Error(code), { code });
    __setProcfsLineageReaderForTest({
      readdirSync: (path) => {
        if (path === '/fake-proc') return ['100', '200'];
        if (path === '/fake-proc/100/task') return ['100', '101'];
        if (path === '/fake-proc/300/task') return ['300'];
        throw errnoError('ENOENT');
      },
      readFileSync: (path) => {
        if (path === '/fake-proc/100/stat') return procStat(100, 1, '1000');
        if (path === '/fake-proc/200/stat') throw errnoError('ENOENT');
        if (path === '/fake-proc/300/stat') return procStat(300, 100, '3000');
        if (path === '/fake-proc/100/task/100/children') return '';
        if (path === '/fake-proc/100/task/101/children') return '300\n';
        if (path === '/fake-proc/300/task/300/children') return '';
        throw errnoError('ENOENT');
      },
    });

    expect(snapshotProcessIdentities(100, '/fake-proc')).toEqual(['100:1000', '300:3000']);
  });

  it('rejects root and descendant birth-identity changes during orphan reparent rereads', () => {
    const errnoError = (code: string) => Object.assign(new Error(code), { code });
    const run = (target: 'root' | 'descendant', changed: boolean) => {
      let targetReads = 0;
      __setProcfsLineageReaderForTest({
        readdirSync: (path) => {
          if (path === '/fake-proc') {
            targetReads = 0;
            return target === 'root' ? ['100', '900'] : ['100', '300', '900'];
          }
          return [];
        },
        readFileSync: (path) => {
          if (path === '/fake-proc/100/stat') {
            if (target === 'root') {
              targetReads++;
              if (targetReads === 1) return procStat(100, 900, '1000');
              return procStat(100, 1, changed ? '9999' : '1000');
            }
            return procStat(100, 1, '1000');
          }
          if (path === '/fake-proc/300/stat') {
            targetReads++;
            if (targetReads === 1) return procStat(300, 900, '3000');
            return procStat(300, 100, changed ? '9999' : '3000');
          }
          if (path === '/fake-proc/900/stat') throw errnoError('ENOENT');
          throw errnoError('ENOENT');
        },
      });
      return snapshotProcessIdentities(100, '/fake-proc');
    };

    expect(run('root', false)).toEqual(['100:1000']);
    expect(run('descendant', false)).toEqual(['100:1000', '300:3000']);
    expect(run('root', true)).toBeUndefined();
    expect(run('descendant', true)).toBeUndefined();
  });

  it.skipIf(process.platform !== 'linux')(
    'reparents children when a lineage node dies before supplemental discovery and fails on node-stat reread errors',
    () => {
      const errnoError = (code: string) => Object.assign(new Error(code), { code });
      const run = (afterDeath: 'gone' | 'error') => {
        let nodeStatReads = 0;
        let childStatReads = 0;
        __setProcfsLineageReaderForTest({
          readdirSync: (path) => {
            if (path === '/proc') {
              nodeStatReads = 0;
              childStatReads = 0;
              return ['100', '150', '300', '900'];
            }
            if (path === '/proc/100/task') return ['100'];
            if (path === '/proc/300/task') return ['300'];
            if (path === '/proc/150/task') throw errnoError('ENOENT');
            throw errnoError('ENOENT');
          },
          readFileSync: (path) => {
            if (path === '/proc/100/stat') return procStat(100, 1, '1000');
            if (path === '/proc/150/stat') {
              nodeStatReads++;
              if (nodeStatReads === 1) return procStat(150, 100, '1500');
              if (afterDeath === 'error') throw errnoError('EACCES');
              throw errnoError('ENOENT');
            }
            if (path === '/proc/300/stat') {
              childStatReads++;
              return childStatReads === 1 ? procStat(300, 150, '3000') : procStat(300, 100, '3000');
            }
            if (path === '/proc/900/stat') throw errnoError('ENOENT');
            if (path === '/proc/100/task/100/children') return '';
            if (path === '/proc/300/task/300/children') return '';
            if (path === '/proc/150/task/150/children') throw errnoError('ENOENT');
            throw errnoError('ENOENT');
          },
        });
        return snapshotProcessIdentities(100);
      };

      // 150 was alive in the main scan but exits before its supplemental read. Its
      // child 300 is adopted by root 100 and must remain in the pre-existing set.
      expect(run('gone')).toEqual(['100:1000', '300:3000']);
      // Failure to establish whether 150 died is not permission to accept a partial tree.
      expect(run('error')).toBeUndefined();
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'remains stable under concurrent short-lived process churn on real Linux /proc',
    async () => {
      // Launch background churn workers that continuously fork and exit short-lived
      // processes (both outside and inside the host process table) while we take
      // repeated strict lineage snapshots of the current process.
      const churn = Array.from({ length: 4 }, () => spawn(
        '/bin/sh',
        ['-c', 'while true; do /bin/true; done'],
        { stdio: 'ignore', detached: true },
      ));
      try {
        // Wait briefly so churn loops are actively spawning/exiting.
        await new Promise(r => setTimeout(r, 100));
        const selfStart = readProcessStartIdentity(process.pid);
        expect(selfStart).toBeDefined();
        const selfToken = `${process.pid}:${selfStart}`;
        for (let i = 0; i < 30; i++) {
          const snap = snapshotProcessIdentities(process.pid);
          expect(snap).toBeDefined();
          expect(snap).toContain(selfToken);
          await new Promise(r => setTimeout(r, 10));
        }
      } finally {
        for (const child of churn) {
          if (child.pid) {
            try { process.kill(-child.pid, 'SIGKILL'); } catch { /* exited */ }
          }
          try { child.kill('SIGKILL'); } catch { /* exited */ }
        }
        await Promise.all(churn.map(child => new Promise<void>(resolve => {
          if (child.exitCode !== null || child.signalCode !== null) return resolve();
          child.once('exit', () => resolve());
        })));
      }
    },
    15_000,
  );

  it('rejects an adopt session that never published its CLI pid', async () => {
    const procRoot = mkdtempSync(join(tmpdir(), 'actor-proc-'));
    writeProc(procRoot, 90, 1, '900');
    writeProc(procRoot, 100, 1, '1000');
    const ds = activeSession();
    ds.localProcessAttestation.cliPid = undefined;
    ds.localProcessAttestation.cliProcStart = undefined;
    ds.managedTurnOrigin.preexistingProcessIdentities = undefined;
    const resolveIdentity = vi.fn(async () => ({
      openId: 'ou_current', type: 'user' as const, email: 'current@example.com',
    }));
    await expect(resolveDaemonCurrentActor({
      sessionId: 's1', peer: { pid: 100, procStart: '1000' },
      findSession: () => ds, resolveIdentity, procRoot,
    })).resolves.toEqual({ ok: false, error: 'current_actor_unverified' });
    expect(resolveIdentity).not.toHaveBeenCalled();
  });

  it('binds an adopt session once its CLI pid is published', async () => {
    const procRoot = mkdtempSync(join(tmpdir(), 'actor-proc-'));
    writeProc(procRoot, 90, 1, '900');
    writeProc(procRoot, 100, 1, '1000');
    writeProc(procRoot, 101, 100, '2000');
    const ds = activeSession();
    const resolveIdentity = vi.fn(async () => ({
      openId: 'ou_current', type: 'user' as const, email: 'current@example.com',
    }));
    await expect(resolveDaemonCurrentActor({
      sessionId: 's1',
      peer: { pid: 101, procStart: '2000' },
      findSession: () => ds,
      resolveIdentity,
      procRoot,
    })).resolves.toMatchObject({ ok: true, document: { actor: { email: 'current@example.com' } } });
  });
});
