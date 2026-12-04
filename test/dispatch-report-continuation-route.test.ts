/**
 * `POST /api/report-relay/continue` — the host-side entry that re-issues a
 * thread-scoped dispatch report binding from a closed source session to the
 * live session continuing the same thread. Runs the production route registered
 * by src/daemon.ts against an isolated data dir (real registry file, real
 * session store, real HMAC secret); Lark and the network are mocked so a
 * continuation can never publish, trigger or relay anything.
 *
 * Two properties are pinned beyond the registry itself: a precheck (and any
 * refused apply) leaves EVERY file under the fixture home as it was — secret,
 * session store, lock and sidecar files included — and an apply decides again
 * on the session state current at its write, so a change that lands between
 * its first decision and its locked section makes it back off.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mocks = vi.hoisted(() => ({
  routes: new Map<string, (req: any, res: any, params: any) => Promise<unknown>>(),
  request: vi.fn(), create: vi.fn(), reply: vi.fn(), fetchTarget: vi.fn(),
  /** Runs once between the route's first decision and its locked registry
   * section, standing in for anything else that happens in the daemon meanwhile. */
  beforeLockedSection: undefined as (() => void | Promise<void>) | undefined,
}));
vi.mock('../src/core/dispatch-registry.js', async () => {
  const actual = await vi.importActual<any>('../src/core/dispatch-registry.js');
  const hooked = (name: 'updateDispatchRegistry' | 'updateDispatchRegistrySync') =>
    (path: string, mutate: (registry: any) => unknown) => {
      const rival = mocks.beforeLockedSection;
      mocks.beforeLockedSection = undefined;
      const run = () => actual[name](path, mutate);
      return rival ? Promise.resolve().then(rival).then(run) : run();
    };
  return { ...actual, updateDispatchRegistry: hooked('updateDispatchRegistry'),
    updateDispatchRegistrySync: hooked('updateDispatchRegistrySync') };
});
vi.mock('@larksuiteoapi/node-sdk', () => ({ Client: class {
  request = mocks.request;
  im = { v1: { message: { create: mocks.create, reply: mocks.reply } } };
} }));
vi.mock('../src/core/dashboard-ipc-server.js', async () => ({
  ...await vi.importActual<any>('../src/core/dashboard-ipc-server.js'),
  ipcRoute: (method: string, path: string, handler: any) => { mocks.routes.set(method + ' ' + path, handler); },
  isTrustedHostIpcRequest: () => true,
  readJsonBody: async (req: any) => req.body,
  jsonRes: (res: any, status: number, body: unknown) => Object.assign(res, { status, body }),
}));
import { setActiveSessionsRegistry, getActiveSessionsRegistry } from '../src/core/worker-pool.js';
import { registerBot } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import { __testOnly_activeSessions as activeSessions, __vcMeetingAgentTest } from '../src/daemon.js';
import { __testOnly_resetLarkGate } from '../src/im/lark/api-gate.js';
import {
  createDispatchReportBinding, DISPATCH_REPORT_CONTINUE_ROUTE, dispatchReportBindingSecretPath,
  verifyDispatchReportBinding,
} from '../src/core/dispatch-report-binding.js';
import { loadOrCreateDashboardSecret } from '../src/dashboard/auth.js';
import * as sessionStore from '../src/services/session-store.js';
import { seedPersistedSessionRows, sessionStorePath } from './helpers/session-store-disk.js';

const APP = 'cli_orchestrator';
const CHAT = 'oc_orchestrator';
const THREAD = 'om_orchestrator_thread';
const ROOT = 'om_business_root';
const ORIGINAL = 'session-original';
const SUCCESSOR = 'session-successor';
const oldDataDir = config.session.dataDir;
const originalRegistry = getActiveSessionsRegistry();
let fixtureHome: string;
let root: string;
let registryPath: string;
let secret: string;
let ds: DaemonSession;

function row(sessionId: string, status: string) {
  return { sessionId, larkAppId: APP, chatId: CHAT, scope: 'thread', status, rootMessageId: THREAD,
    createdAt: '2026-11-29T07:37:59.852Z', title: '主控' };
}
function seedRegistry() {
  // Mirrors the production entry shape: lifecycle, acceptance, history and the
  // signed binding live side by side; only the binding may change.
  return { [ROOT]: {
    orchRoot: THREAD, orchChatId: CHAT, orchScope: 'thread', orchAppId: APP, orchSessionId: ORIGINAL,
    targetChatId: 'oc_business_group', targetAppIds: ['cli_worker'], title: '候选只读验收', bots: ['ou_worker'],
    status: 'accepted', transportState: 'dispatched', acceptanceState: 'accepted', errorCode: null,
    createdAt: '2026-11-29T07:37:59.852Z', updatedAt: '2026-12-04T02:05:54.473Z',
    reportBinding: createDispatchReportBinding(secret, { dispatchRoot: ROOT, targetLarkAppId: APP,
      targetSessionId: ORIGINAL, targetChatId: CHAT, targetScope: 'thread', sourceName: '候选只读验收',
      issuedAt: '2026-11-29T07:37:59.852Z' }),
    acceptedBotAppIds: ['cli_worker'], missingBotAppIds: [], acceptedAt: '2026-12-04T02:05:54.473Z',
    attemptAt: '2026-12-04T02:05:44.676Z', kind: 'task',
    lastReport: { status: 'completed', line: '#9 A｜审计回填 r4 同版独立补评完成。', at: '2026-12-04T02:08:06.938Z' },
    failedAt: '2026-12-02T10:05:08.062Z',
  } };
}
const readRegistry = () => JSON.parse(readFileSync(registryPath, 'utf8'));
const readBytes = () => readFileSync(registryPath, 'utf8');
/** Everything in the entry except the signed binding — the protected fields. */
function protectedFields(entry: Record<string, any>) {
  const { reportBinding: _binding, ...rest } = entry;
  return rest;
}
/** Every file under the fixture home with its size, mtime and bytes: the whole
 * host state a request could touch, not only the registry. */
function snapshotHome(): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const rel = full.slice(fixtureHome.length + 1);
      if (statSync(full).isDirectory()) { out[`${rel}/`] = 'dir'; walk(full); continue; }
      out[rel] = `${statSync(full).size}:${statSync(full).mtimeMs}:`
        + createHash('sha256').update(readFileSync(full)).digest('hex');
    }
  };
  walk(fixtureHome);
  return out;
}
function changedPaths(before: Record<string, string>, after: Record<string, string>): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter(path => before[path] !== after[path]).sort();
}

beforeEach(() => {
  vi.clearAllMocks(); __testOnly_resetLarkGate();
  fixtureHome = mkdtempSync(join(tmpdir(), 'dispatch-report-continue-'));
  root = join(fixtureHome, 'data');
  mkdirSync(root, { mode: 0o700 });
  config.session.dataDir = root;
  registryPath = join(root, 'orchestrate-dispatch.json');
  secret = loadOrCreateDashboardSecret(dispatchReportBindingSecretPath(root));
  activeSessions.clear(); setActiveSessionsRegistry(activeSessions);
  __vcMeetingAgentTest.setSelfDaemonLarkAppIdForTest(APP);
  registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code', topicUnavailablePolicy: 'stop' });
  seedPersistedSessionRows(root, APP, { [ORIGINAL]: row(ORIGINAL, 'closed'), [SUCCESSOR]: row(SUCCESSOR, 'active') });
  sessionStore.init(APP);
  // A serving daemon loaded its store at boot; the route itself may only read it.
  sessionStore.listSessionsStrict();
  ds = { larkAppId: APP, chatId: CHAT, scope: 'thread', chatType: 'group',
    managedTurnOrigin: { turnId: 'turn-successor', capability: 'c'.repeat(64), dispatchAttempt: 1 },
    session: { ...row(SUCCESSOR, 'active'), workingDir: root },
  } as unknown as DaemonSession;
  activeSessions.set(activeSessionKey(ds), ds);
  writeFileSync(registryPath, JSON.stringify(seedRegistry()));
});
afterEach(() => {
  activeSessions.clear(); __vcMeetingAgentTest.setSelfDaemonLarkAppIdForTest(undefined);
  config.session.dataDir = oldDataDir; setActiveSessionsRegistry(originalRegistry);
  rmSync(fixtureHome, { recursive: true, force: true });
  __testOnly_resetLarkGate();
});

async function continueBinding(body: Record<string, unknown>, sessionId = SUCCESSOR) {
  const handler = mocks.routes.get('POST ' + DISPATCH_REPORT_CONTINUE_ROUTE);
  expect(handler).toBeDefined();
  const res = {} as { status: number; body: Record<string, any> };
  await handler!({ body: { sessionId, ...body } }, res, {});
  return res;
}
/** Replace the whole session row set on disk, then load it the way a serving daemon would. */
function replaceSessionRows(rows: Record<string, ReturnType<typeof row>>) {
  sessionStore.init(APP);
  rmSync(sessionStorePath(root, APP), { force: true });
  seedPersistedSessionRows(root, APP, rows);
  sessionStore.init(APP);
  sessionStore.listSessionsStrict();
}

describe('dispatch report binding continuation route', () => {
  it('prechecks without writing: reports the transfer and leaves the registry bytes untouched', async () => {
    const before = readBytes();
    const res = await continueBinding({ dispatchRoot: ROOT });
    expect(res).toMatchObject({ status: 200, body: { ok: true, applied: false,
      dispatchRoot: ROOT, previousTargetSessionId: ORIGINAL, targetSessionId: SUCCESSOR } });
    expect(readBytes()).toBe(before);
  });

  it('applies exactly one field change and keeps lifecycle, acceptance and report history', async () => {
    const seeded = seedRegistry();
    const res = await continueBinding({ dispatchRoot: ROOT, apply: true });
    expect(res).toMatchObject({ status: 200, body: { ok: true, applied: true, targetSessionId: SUCCESSOR } });
    const after = readRegistry()[ROOT];
    expect(protectedFields(after)).toEqual(protectedFields(seeded[ROOT]));
    expect(after.reportBinding.payload).toEqual({ ...seeded[ROOT].reportBinding.payload, targetSessionId: SUCCESSOR });
    expect(verifyDispatchReportBinding(secret, ROOT, after.reportBinding)?.targetSessionId).toBe(SUCCESSOR);
  });

  it('is idempotent: a repeated apply writes nothing', async () => {
    expect((await continueBinding({ dispatchRoot: ROOT, apply: true })).body.applied).toBe(true);
    const once = readBytes();
    const again = await continueBinding({ dispatchRoot: ROOT, apply: true });
    expect(again).toMatchObject({ status: 200, body: { ok: true, applied: false } });
    expect(readBytes()).toBe(once);
  });

  it('two concurrent applies converge on one transfer without clobbering', async () => {
    const seeded = seedRegistry();
    const [first, second] = await Promise.all([
      continueBinding({ dispatchRoot: ROOT, apply: true }), continueBinding({ dispatchRoot: ROOT, apply: true }),
    ]);
    const outcomes = [first, second].map(res =>
      res.status === 200 ? `200:${res.body.applied}` : `${res.status}:${res.body.error}`);
    expect(outcomes.filter(outcome => outcome === '200:true')).toHaveLength(1);
    // The loser either re-reads the transferred binding (idempotent) or hits the
    // compare-and-set guard; it must never report a second transfer.
    expect(outcomes.filter(outcome => outcome !== '200:true')).toEqual([
      outcomes.includes('200:false') ? '200:false' : '409:dispatch_binding_changed',
    ]);
    const after = readRegistry()[ROOT];
    expect(protectedFields(after)).toEqual(protectedFields(seeded[ROOT]));
    expect(verifyDispatchReportBinding(secret, ROOT, after.reportBinding)?.targetSessionId).toBe(SUCCESSOR);
  });

  it.each([
    { name: 'the original session is still live',
      rows: { [ORIGINAL]: row(ORIGINAL, 'active'), [SUCCESSOR]: row(SUCCESSOR, 'active') },
      error: 'original_session_not_closed' },
    { name: 'another live session shares the thread',
      rows: { [ORIGINAL]: row(ORIGINAL, 'closed'), [SUCCESSOR]: row(SUCCESSOR, 'active'), 'session-rival': row('session-rival', 'active') },
      error: 'continuation_ambiguous' },
    { name: 'the original session row is gone',
      rows: { [SUCCESSOR]: row(SUCCESSOR, 'active') },
      error: 'continuation_thread_unproven' },
  ])('fails closed when $name and leaves the registry untouched', async ({ rows, error }) => {
    replaceSessionRows(rows);
    const before = readBytes();
    const res = await continueBinding({ dispatchRoot: ROOT, apply: true });
    expect(res).toMatchObject({ status: 409, body: { ok: false, error } });
    expect(readBytes()).toBe(before);
  });

  it('fails closed when a legacy thread row omits scope and shares the thread', async () => {
    // Legacy persisted thread rows predate the optional scope field and default
    // to thread on restore; a live one in the same thread is a rival and must
    // block the transfer with continuation_ambiguous (R2 P2 regression).
    const legacyRival = { ...row('session-legacy-rival', 'active'), scope: undefined } as any;
    replaceSessionRows({
      [ORIGINAL]: row(ORIGINAL, 'closed'),
      [SUCCESSOR]: row(SUCCESSOR, 'active'),
      'session-legacy-rival': legacyRival,
    });
    const before = readBytes();
    const res = await continueBinding({ dispatchRoot: ROOT, apply: true });
    expect(res).toMatchObject({ status: 409, body: { ok: false, error: 'continuation_ambiguous' } });
    expect(readBytes()).toBe(before);
  });

  it('fails closed when the signed target was edited in the registry', async () => {
    const seeded = seedRegistry();
    seeded[ROOT].reportBinding.payload.targetSessionId = 'session_forged';
    writeFileSync(registryPath, JSON.stringify(seeded));
    const before = readBytes();
    const res = await continueBinding({ dispatchRoot: ROOT, apply: true });
    expect(res).toMatchObject({ status: 409, body: { ok: false, error: 'dispatch_binding_unproven' } });
    expect(readBytes()).toBe(before);
  });

  it('backs off when another writer re-issues the binding between its decision and its write', async () => {
    const seeded = seedRegistry();
    mocks.beforeLockedSection = () => {
      const rival = seedRegistry();
      rival[ROOT].reportBinding = createDispatchReportBinding(secret,
        { ...seeded[ROOT].reportBinding.payload, targetSessionId: 'session_rival_writer' });
      writeFileSync(registryPath, JSON.stringify(rival));
    };
    const res = await continueBinding({ dispatchRoot: ROOT, apply: true });
    expect(res).toMatchObject({ status: 409, body: { ok: false, error: 'dispatch_binding_changed' } });
    // The rival's result stands; nothing of this request's write landed.
    expect(verifyDispatchReportBinding(secret, ROOT, readRegistry()[ROOT].reportBinding)?.targetSessionId)
      .toBe('session_rival_writer');
    expect(protectedFields(readRegistry()[ROOT])).toEqual(protectedFields(seeded[ROOT]));
  });

  it.each([
    { name: 'another live session joins the thread', error: 'continuation_ambiguous',
      meanwhile: () => { sessionStore.createSession(CHAT, THREAD, 'rival', 'group', 'thread'); } },
    { name: 'the original session is live again', error: 'original_session_not_closed',
      // The daemon merges a status change into the row it already holds.
      meanwhile: () => { sessionStore.getOwnedSession(ORIGINAL)!.status = 'active'; } },
    { name: 'the caller has closed', error: 'continuation_caller_closed',
      // Closing removes the session from the daemon's live registry.
      meanwhile: () => { activeSessions.delete(activeSessionKey(ds)); } },
  ])('backs off when $name between its decision and its write, binding bytes notwithstanding', async ({ error, meanwhile }) => {
    const before = readBytes();
    mocks.beforeLockedSection = meanwhile;
    const res = await continueBinding({ dispatchRoot: ROOT, apply: true });
    expect(res).toMatchObject({ status: 409, body: { ok: false, error } });
    expect(readBytes()).toBe(before);
    expect(verifyDispatchReportBinding(secret, ROOT, readRegistry()[ROOT].reportBinding)?.targetSessionId).toBe(ORIGINAL);
  });

  it('prechecks against the session state current at the request, not at an earlier one', async () => {
    sessionStore.createSession(CHAT, THREAD, 'rival', 'group', 'thread');
    const res = await continueBinding({ dispatchRoot: ROOT });
    expect(res).toMatchObject({ status: 409, body: { ok: false, error: 'continuation_ambiguous' } });
  });

  describe('host state outside the registry', () => {
    it('a precheck leaves every file under the data home exactly as it was', async () => {
      const before = snapshotHome();
      expect((await continueBinding({ dispatchRoot: ROOT })).status).toBe(200);
      expect(changedPaths(before, snapshotHome())).toEqual([]);
    });

    it('a precheck does not create the signing secret when it is missing', async () => {
      rmSync(dispatchReportBindingSecretPath(root));
      const before = snapshotHome();
      const res = await continueBinding({ dispatchRoot: ROOT });
      expect(res).toMatchObject({ status: 409, body: { ok: false, error: 'continuation_secret_unavailable' } });
      expect(changedPaths(before, snapshotHome())).toEqual([]);
    });

    it('a precheck does not load, bootstrap or migrate a session store this process never loaded', async () => {
      // Rows are on disk; this process has only selected the store, not loaded it.
      sessionStore.init(APP);
      const before = snapshotHome();
      const res = await continueBinding({ dispatchRoot: ROOT });
      expect(res).toMatchObject({ status: 409, body: { ok: false, error: 'continuation_state_unavailable' } });
      expect(changedPaths(before, snapshotHome())).toEqual([]);
    });

    it('an apply with no signing secret on disk refuses and still creates nothing', async () => {
      rmSync(dispatchReportBindingSecretPath(root));
      const before = snapshotHome();
      const res = await continueBinding({ dispatchRoot: ROOT, apply: true });
      expect(res).toMatchObject({ status: 409, body: { ok: false, error: 'continuation_secret_unavailable' } });
      expect(changedPaths(before, snapshotHome())).toEqual([]);
    });

    it('a refused apply leaves every file under the data home exactly as it was', async () => {
      sessionStore.getOwnedSession(ORIGINAL)!.status = 'active';
      const before = snapshotHome();
      const res = await continueBinding({ dispatchRoot: ROOT, apply: true });
      expect(res).toMatchObject({ status: 409, body: { ok: false, error: 'original_session_not_closed' } });
      expect(changedPaths(before, snapshotHome())).toEqual([]);
    });

    it('a successful apply changes the registry file and nothing else', async () => {
      const before = snapshotHome();
      expect((await continueBinding({ dispatchRoot: ROOT, apply: true })).status).toBe(200);
      expect(changedPaths(before, snapshotHome())).toEqual(['data/orchestrate-dispatch.json']);
    });

    it('a repeated apply is a no-op for every file, the registry included', async () => {
      await continueBinding({ dispatchRoot: ROOT, apply: true });
      const once = snapshotHome();
      const again = await continueBinding({ dispatchRoot: ROOT, apply: true });
      expect(again).toMatchObject({ status: 200, body: { ok: true, applied: false } });
      expect(changedPaths(once, snapshotHome())).toEqual([]);
    });
  });

  it('refuses a caller session this daemon does not serve', async () => {
    const res = await continueBinding({ dispatchRoot: ROOT, apply: true }, 'session_unknown');
    expect(res.status).toBe(403);
    expect(readRegistry()[ROOT].reportBinding.payload.targetSessionId).toBe(ORIGINAL);
  });

  it('never publishes, triggers or relays as part of a continuation', async () => {
    await continueBinding({ dispatchRoot: ROOT, apply: true });
    expect(mocks.request).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.reply).not.toHaveBeenCalled();
    expect(mocks.fetchTarget).not.toHaveBeenCalled();
    expect(readRegistry()[ROOT].lastReport).toEqual(seedRegistry()[ROOT].lastReport);
  });
});
