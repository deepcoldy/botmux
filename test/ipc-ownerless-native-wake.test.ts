// A background task often settles after the turn that launched it has ended (a
// scheduled turn never retains its authority). The isolated hook then has no
// capability to present, and refusing it loses the completion notice for good.
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as attestation from '../src/core/current-actor-attestation.js';
import { resetOriginAuthRefusalLogCache, setIpcAuthSecret, startIpcServer } from '../src/core/dashboard-ipc-server.js';
import { readProcStart } from '../src/core/loopback-peer-process.js';
import * as workerPool from '../src/core/worker-pool.js';
import { fingerprintPromptText, prefixOf, writePromptContext } from '../src/services/prompt-context-store.js';

const SID = 'ownerless-wake';
const PROMPT = '<task-notification>\n<task-id>task-1</task-id>\n<status>completed</status>';
const LIVE = { turnId: 'om_live', capability: 'a'.repeat(64) };
let handle: Awaited<ReturnType<typeof startIpcServer>>;
let root: string;
let previous: string | undefined;
let send: ReturnType<typeof vi.fn>;
let ds: any;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'botmux-ownerless-wake-'));
  previous = process.env.SESSION_DATA_DIR;
  process.env.SESSION_DATA_DIR = root;
  resetOriginAuthRefusalLogCache();
  const worker = new EventEmitter();
  send = vi.fn((message: any) => {
    if (message.nativeWake) worker.emit('message', {
      type: 'prompt_submitted_processed', requestId: message.nativeWake.requestId, disposition: 'ordinary',
    });
  });
  const start = readProcStart(process.pid, '/proc');
  ds = {
    session: { sessionId: SID, status: 'active', cliId: 'claude-code' },
    chatId: 'oc_wake', larkAppId: 'cli_wake', workerGeneration: 1, managedTurnOrigin: undefined,
    localProcessAttestation: { workerGeneration: 1, cliPid: process.pid, cliProcStart: start },
    worker: Object.assign(worker, { pid: process.pid, connected: true, killed: false, send }),
  };
  vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => (id === SID ? ds : undefined));
  setIpcAuthSecret('ownerless-wake-secret');
  handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
});

afterEach(async () => {
  await handle.close();
  setIpcAuthSecret(null);
  vi.restoreAllMocks();
  if (previous === undefined) delete process.env.SESSION_DATA_DIR;
  else process.env.SESSION_DATA_DIR = previous;
  rmSync(root, { recursive: true, force: true });
});

const url = () => `http://127.0.0.1:${handle.port}/api/sessions/${SID}/prompt-ctx/claim`;
const payload = (native = true) => JSON.stringify({
  fingerprint: fingerprintPromptText(PROMPT), prefix: prefixOf(PROMPT),
  ...(native ? { nativeWakeTaskIds: ['task-1'] } : {}),
});
/** Unsigned, like a sandboxed hook that cannot read the host secret. */
async function claim(native = true): Promise<{ status: number; body: any }> {
  const res = await fetch(url(), { method: 'POST', headers: { 'content-type': 'application/json' }, body: payload(native) });
  return { status: res.status, body: await res.json() };
}
function memberOfSession(proven: boolean, duringLookup?: () => void): void {
  vi.spyOn(attestation, 'resolveLoopbackPeerProcesses').mockImplementation(async () => {
    duringLookup?.();
    return { ok: true, peer: { pid: 4242 } } as any;
  });
  vi.spyOn(attestation, 'attestSessionProcessLoopbackPeer').mockImplementation(() => (proven ? ds : null));
}

it('delivers the wake of an ended turn to the worker without naming an owner', async () => {
  memberOfSession(true);
  expect(await claim()).toEqual({ status: 200, body: { ok: true } });
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]![0].nativeWake).toEqual({ requestId: expect.any(String), taskIds: ['task-1'] });
  expect(ds.managedTurnOrigin).toBeUndefined();
});

it('accepts a session that retains only its anonymous policy residue', async () => {
  ds.managedTurnOrigin = { capability: 'c'.repeat(64), policyCapability: 'session-policy' };
  memberOfSession(true);
  expect((await claim()).status).toBe(200);
});

it('refuses a caller outside the session process tree', async () => {
  memberOfSession(false);
  expect(await claim()).toEqual({ status: 403, body: { ok: false, error: 'origin_unproven' } });
  expect(send).not.toHaveBeenCalled();
});

it('never accepts process membership in place of a live turn capability', async () => {
  ds.managedTurnOrigin = LIVE;
  memberOfSession(true);
  expect((await claim()).status).toBe(403);
  expect(send).not.toHaveBeenCalled();
});

it('refuses when a turn goes live during the peer lookup', async () => {
  memberOfSession(true, () => { ds.managedTurnOrigin = LIVE; });
  expect((await claim()).status).toBe(403);
  expect(send).not.toHaveBeenCalled();
});

it('refuses when a turn goes live during the worker round trip', async () => {
  memberOfSession(true);
  // `revoked`: the worker already held that turn before the daemon saw it.
  send.mockImplementation((message: any) => {
    ds.managedTurnOrigin = LIVE;
    ds.worker.emit('message', {
      type: 'prompt_submitted_processed', requestId: message.nativeWake.requestId, disposition: 'revoked',
    });
  });
  expect(await claim()).toMatchObject({ status: 503, body: { error: 'native_wake_owner_changed' } });
});

it('does not open ordinary claims or meeting receivers to process membership', async () => {
  memberOfSession(true);
  writePromptContext(SID, 'om_old', PROMPT, 'IM context');
  expect((await claim(false)).status).toBe(403);
  ds.session.vcMeetingReceiver = {};
  expect((await claim()).status).toBe(403);
  expect(send).not.toHaveBeenCalled();
});

// Real socket and process lineage: a child stands in for the hook.
const viaChild = () => new Promise<number>((resolve, reject) => {
  const child = spawn(process.execPath, ['-e', `fetch(process.argv[1],{method:'POST',headers:{'content-type':'application/json'},body:process.argv[2]}).then(async r=>{await r.text();process.stdout.write(String(r.status))})`, url(), payload()]);
  let out = '';
  child.stdout.on('data', chunk => { out += chunk; });
  child.on('error', reject);
  child.on('close', () => resolve(Number(out)));
});
it('proves a real descendant of the attested CLI, and only that', async () => {
  expect(await viaChild()).toBe(200);
  ds.localProcessAttestation.cliProcStart = 'not-this-process';
  expect(await viaChild()).toBe(403);
}, 40_000);
