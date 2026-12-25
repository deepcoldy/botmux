import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  AgyCliServerClient,
  AgyConnectHttpError,
  AgyServerDiscoveryError,
  discoverAntigravityCliServer,
  isDefiniteAntigravityCreateNotExecutedError,
  type AntigravitySharedConversationSummary,
} from '../src/services/antigravity-shared-server.js';
import {
  openAntigravitySharedConversation,
  type AntigravitySharedOpeningRemote,
} from '../src/core/shared-antigravity-opening.js';
import { __setLoopbackTransportForTests } from '../src/core/loopback-fetch.js';
import { DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE } from '../src/core/existing-app-server.js';
import { createAntigravityAdapter } from '../src/adapters/cli/antigravity.js';
import { createAntigravityAcpAdapter } from '../src/adapters/cli/antigravity-acp.js';
import {
  antigravityModelDisallowsEffortFlag,
  isAntigravityParenthesizedTierModel,
  reasoningEffortsForCliModel,
} from '../src/services/codex-reasoning-effort.js';
import type { Session } from '../src/types.js';

function writeServerFile(dir: string, payload: Record<string, unknown>): string {
  const daemonDir = join(dir, '.gemini', 'antigravity-cli', 'daemon');
  mkdirSync(daemonDir, { recursive: true });
  const filePath = join(daemonDir, 'cli-server.json');
  writeFileSync(filePath, JSON.stringify(payload), { mode: 0o600 });
  chmodSync(filePath, 0o600);
  return filePath;
}

function makePreparedSession(home: string, overrides: Partial<Session> = {}): Session {
  return {
    sessionId: 'sess-agy-open-1',
    chatId: 'oc_1',
    larkAppId: 'cli_agy_1',
    rootMessageId: 'om_root_1',
    title: 'Shared Topic',
    workingDir: home,
    createdAt: '2026-12-21T00:00:00Z',
    lastActiveAt: '2026-12-21T00:00:00Z',
    status: 'active',
    cliId: 'antigravity',
    projectRouteRevision: 1,
    antigravitySharedOpening: {
      serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE,
      home,
      cwd: home,
      title: 'Shared Topic',
      projectRouteRevision: 1,
    },
    ...overrides,
  };
}

describe('AgyCliServerClient.createConversation & deleteConversation', () => {
  let tempHome: string;

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), 'botmux-agy-create-client-'));
  });

  afterEach(() => {
    __setLoopbackTransportForTests(undefined);
    rmSync(tempHome, { recursive: true, force: true });
  });

  it('creates a conversation via Connect RPC, retries once on 401/403, and never auto-retries transport errors', async () => {
    const secret1 = 'create-secret-stale';
    const secret2 = 'create-secret-fresh';
    writeServerFile(tempHome, {
      schemaVersion: 1,
      protocolVersion: 1,
      pid: process.pid,
      port: 13733,
      csrfToken: secret1,
      mode: 'remote-control',
      version: '1.6.1',
    });

    const seenTokens: string[] = [];
    const seenBodies: unknown[] = [];
    __setLoopbackTransportForTests(async (url, init) => {
      expect(url).toMatch(/\/product\.v1\.ConversationService\/CreateConversation$/);
      const headers = (init.headers ?? {}) as Record<string, string>;
      const tok = headers['x-antigravity-csrf-token'] ?? '';
      seenTokens.push(tok);
      seenBodies.push(JSON.parse(typeof init.body === 'string' ? init.body : '{}'));
      if (tok === secret1) {
        writeServerFile(tempHome, {
          schemaVersion: 1,
          protocolVersion: 1,
          pid: process.pid,
          port: 13734,
          csrfToken: secret2,
          mode: 'local',
          version: '1.6.1',
        });
        return new Response(JSON.stringify({ code: 'unauthenticated' }), { status: 401 });
      }
      return new Response(
        JSON.stringify({
          conversation: {
            id: '0C0DC236-52A4-4A39-9D70-D86B8B96D11B',
            annotations: { title: 'New Shared Topic' },
            state: { runState: 'RUN_STATE_IDLE' },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const client = new AgyCliServerClient({
      home: tempHome,
      discover: (opts) => discoverAntigravityCliServer({
        ...opts,
        isProcessAlive: () => true,
        readStartIdentity: () => 'id-1',
      }),
    });

    const created = await client.createConversation({ title: 'New Shared Topic' });
    expect(seenTokens).toEqual([secret1, secret2]);
    expect(seenBodies).toEqual([{ title: 'New Shared Topic' }, { title: 'New Shared Topic' }]);
    expect(created.conversationId).toBe('0c0dc236-52a4-4a39-9d70-d86b8b96d11b');
    expect(created.title).toBe('New Shared Topic');

    // Transport error MUST NOT auto-retry CreateConversation (prevents duplicate orphans)
    let transportAttempts = 0;
    __setLoopbackTransportForTests(async () => {
      transportAttempts++;
      throw new Error(`socket reset with ${secret2}`);
    });
    try {
      await client.createConversation({ title: 'No Retry' });
      expect.unreachable('should fail on transport error');
    } catch (err) {
      expect(String(err)).not.toContain(secret2);
    }
    expect(transportAttempts).toBe(1);

    // Invalid empty receipt throws
    __setLoopbackTransportForTests(async () => new Response(JSON.stringify({}), { status: 200 }));
    await expect(client.createConversation({ title: 'Bad Receipt' })).rejects.toThrow(/invalid conversation receipt/i);
  });

  it('retries CreateConversation once on HTTP 403 after refreshing cli-server.json and marks 4xx as definiteNotCreated', async () => {
    const stale = 'stale-403-token';
    const fresh = 'fresh-403-token';
    writeServerFile(tempHome, {
      schemaVersion: 1,
      protocolVersion: 1,
      pid: process.pid,
      port: 13733,
      csrfToken: stale,
      mode: 'local',
      version: '1.6.1',
    });

    const tokens: string[] = [];
    __setLoopbackTransportForTests(async (_url, init) => {
      const tok = ((init.headers ?? {}) as Record<string, string>)['x-antigravity-csrf-token'] ?? '';
      tokens.push(tok);
      if (tok === stale) {
        writeServerFile(tempHome, {
          schemaVersion: 1,
          protocolVersion: 1,
          pid: process.pid,
          port: 13735,
          csrfToken: fresh,
          mode: 'remote-control',
          version: '1.6.1',
        });
        return new Response(JSON.stringify({ code: 'permission_denied' }), { status: 403 });
      }
      return new Response(JSON.stringify({
        conversation: { id: '40300000-1111-2222-3333-444444444444', annotations: { title: 'After 403' } },
      }), { status: 200 });
    });

    const client = new AgyCliServerClient({
      home: tempHome,
      discover: (opts) => discoverAntigravityCliServer({
        ...opts,
        isProcessAlive: () => true,
        readStartIdentity: () => 'id-403',
      }),
    });

    const created = await client.createConversation({ title: 'After 403' });
    expect(tokens).toEqual([stale, fresh]);
    expect(created.conversationId).toBe('40300000-1111-2222-3333-444444444444');

    // Persistent 400 is definiteNotCreated=true; 500 is definiteNotCreated=false
    __setLoopbackTransportForTests(async () => new Response(JSON.stringify({ code: 'invalid_argument' }), { status: 400 }));
    try {
      await client.createConversation({ title: 'Bad Arg' });
      expect.unreachable('should throw 400');
    } catch (err) {
      expect(err).toBeInstanceOf(AgyConnectHttpError);
      expect(isDefiniteAntigravityCreateNotExecutedError(err)).toBe(true);
    }

    __setLoopbackTransportForTests(async () => new Response(JSON.stringify({ code: 'internal' }), { status: 500 }));
    try {
      await client.createConversation({ title: 'Server 500' });
      expect.unreachable('should throw 500');
    } catch (err) {
      expect(err).toBeInstanceOf(AgyConnectHttpError);
      expect(isDefiniteAntigravityCreateNotExecutedError(err)).toBe(false);
    }
  });
});

describe('openAntigravitySharedConversation three-checkpoint durability', () => {
  const home = '/tmp/agy-opening-test-home';

  it('runs all three checkpoints, passes only title to CreateConversation, snapshots model/effort, and clears shell overrides', async () => {
    let session = makePreparedSession(home, {
      model: 'gemini-helium',
      reasoningEffort: 'high',
      wrapperCli: undefined,
      agentFrozen: true,
    });
    const mutate = <T>(change: (row: Session) => T): T => {
      const copy = structuredClone(session);
      const result = change(copy);
      session = copy;
      return result;
    };

    const calls: string[] = [];
    const createPayloads: unknown[] = [];
    const remote: AntigravitySharedOpeningRemote = {
      async createConversation(input) {
        calls.push('create');
        createPayloads.push(input);
        expect(session.antigravitySharedOpening?.phase).toBe('creating');
        return { conversationId: '11111111-2222-3333-4444-555555555555', title: input?.title };
      },
      async getConversation(id) {
        calls.push(`get:${id}`);
        expect(session.antigravitySharedOpening?.phase).toBe('created');
        expect(session.antigravitySharedOpening?.conversationId).toBe(id);
        return { conversationId: id, title: 'Shared Topic' };
      },
    };

    const id = await openAntigravitySharedConversation(mutate, remote, {
      model: 'gemini-helium',
      reasoningEffort: 'high',
    });

    expect(id).toBe('11111111-2222-3333-4444-555555555555');
    expect(calls).toEqual(['create', 'get:11111111-2222-3333-4444-555555555555']);
    expect(createPayloads).toEqual([{ title: 'Shared Topic' }]);
    expect(session.cliSessionId).toBe(id);
    expect(session.sharedServer).toEqual({
      transport: 'agy-connect',
      serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE,
      home,
    });
    expect(session.antigravitySharedOpening?.pendingDefaults).toEqual({
      model: 'gemini-helium',
      reasoningEffort: 'high',
    });
    expect(session.model).toBeUndefined();
    expect(session.reasoningEffort).toBeUndefined();
    expect(session.agentFrozen).toBeUndefined();

    // Idempotent re-entry returns existing id without calling createConversation again
    const id2 = await openAntigravitySharedConversation(mutate, remote);
    expect(id2).toBe(id);
    expect(calls).toEqual([
      'create',
      'get:11111111-2222-3333-4444-555555555555',
      'get:11111111-2222-3333-4444-555555555555',
    ]);
  });

  it('fails closed on retry after interrupted creating phase and resumes idempotently after created phase', async () => {
    let session = makePreparedSession(home);
    const mutate = <T>(change: (row: Session) => T): T => {
      const copy = structuredClone(session);
      const result = change(copy);
      session = copy;
      return result;
    };

    let createCalls = 0;
    const failingRemote: AntigravitySharedOpeningRemote = {
      async createConversation() {
        createCalls++;
        throw new Error('connection dropped mid-flight');
      },
      async getConversation() {
        return undefined;
      },
    };

    await expect(openAntigravitySharedConversation(mutate, failingRemote)).rejects.toThrow(/connection dropped/);
    expect(session.antigravitySharedOpening?.phase).toBe('creating');
    expect(createCalls).toBe(1);

    // Retry while phase === 'creating' MUST fail closed without re-invoking createConversation
    await expect(openAntigravitySharedConversation(mutate, failingRemote)).rejects.toThrow(/creation result unknown/);
    expect(createCalls).toBe(1);

    // Crash after Checkpoint 2 (phase === 'created', conversationId saved, not yet bound):
    // retry skips createConversation and finishes binding via getConversation
    let sessionAfterCp2 = makePreparedSession(home, {
      antigravitySharedOpening: {
        serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE,
        home,
        cwd: home,
        title: 'Shared Topic',
        projectRouteRevision: 1,
        phase: 'created',
        conversationId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      },
    });
    let cp2Creates = 0;
    const cp2Remote: AntigravitySharedOpeningRemote = {
      async createConversation() {
        cp2Creates++;
        throw new Error('must not call createConversation after Checkpoint 2');
      },
      async getConversation(cid): Promise<AntigravitySharedConversationSummary | undefined> {
        return { conversationId: cid, title: 'Shared Topic' };
      },
    };
    const committed = await openAntigravitySharedConversation(change => {
      const copy = structuredClone(sessionAfterCp2);
      const res = change(copy);
      sessionAfterCp2 = copy;
      return res;
    }, cp2Remote);
    expect(committed).toBe('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
    expect(cp2Creates).toBe(0);
    expect(sessionAfterCp2.sharedServer?.home).toBe(home);
  });

  it('recovers cleanly on preflight failure or definite HTTP 4xx rejection without locking the topic in creating', async () => {
    let session = makePreparedSession(home);
    const mutate = <T>(change: (row: Session) => T): T => {
      const copy = structuredClone(session);
      const result = change(copy);
      session = copy;
      return result;
    };

    // 1. Preflight fails (e.g. server not started yet): phase never enters 'creating'
    let serverReady = false;
    let rejectWith400 = true;
    let createCalls = 0;
    const remote: AntigravitySharedOpeningRemote = {
      preflight() {
        if (!serverReady) {
          throw new AgyServerDiscoveryError('Antigravity shared server is not running');
        }
      },
      async createConversation(input) {
        createCalls++;
        if (rejectWith400) {
          throw new AgyConnectHttpError('HTTP 400', 400, 'invalid_argument', true);
        }
        return { conversationId: '55555555-6666-7777-8888-999999999999', title: input?.title };
      },
      async getConversation(cid) {
        return { conversationId: cid, title: 'Shared Topic' };
      },
    };

    await expect(openAntigravitySharedConversation(mutate, remote)).rejects.toThrow(/not running/);
    expect(session.antigravitySharedOpening?.phase).toBeUndefined();
    expect(createCalls).toBe(0);

    // 2. Server starts, but rejects CreateConversation with definite HTTP 400: phase rolls back to undefined
    serverReady = true;
    await expect(openAntigravitySharedConversation(mutate, remote)).rejects.toThrow(/HTTP 400/);
    expect(session.antigravitySharedOpening?.phase).toBeUndefined();
    expect(createCalls).toBe(1);

    // 3. Subsequent retry succeeds cleanly
    rejectWith400 = false;
    const cid = await openAntigravitySharedConversation(mutate, remote);
    expect(cid).toBe('55555555-6666-7777-8888-999999999999');
    expect(session.sharedServer?.home).toBe(home);
    expect(createCalls).toBe(2);
  });

  it('keeps creating fail-closed on unknown 4xx (408/409/429) or non-JSON 4xx error responses', async () => {
    writeServerFile(home, {
      schemaVersion: 1,
      protocolVersion: 1,
      pid: process.pid,
      port: 13739,
      csrfToken: 'secret-4xx-narrow',
      mode: 'remote-control',
      version: '1.6.1',
    });
    const cases: Array<{ label: string; status: number; body: string; contentType: string }> = [
      { label: 'HTTP 408 timeout', status: 408, body: JSON.stringify({ code: 'deadline_exceeded' }), contentType: 'application/json' },
      { label: 'HTTP 409 conflict', status: 409, body: JSON.stringify({ code: 'already_exists' }), contentType: 'application/json' },
      { label: 'HTTP 429 rate-limited', status: 429, body: JSON.stringify({ code: 'resource_exhausted' }), contentType: 'application/json' },
      { label: 'HTTP 400 non-JSON HTML', status: 400, body: '<html>Bad Request</html>', contentType: 'text/html' },
      { label: 'HTTP 400 JSON without code', status: 400, body: JSON.stringify({ error: 'bad' }), contentType: 'application/json' },
      { label: 'HTTP 401 non-JSON HTML', status: 401, body: '<html>Unauthorized</html>', contentType: 'text/html' },
      { label: 'HTTP 403 empty body', status: 403, body: '', contentType: 'text/plain' },
      { label: 'HTTP 403 JSON without code', status: 403, body: JSON.stringify({ error: 'forbidden' }), contentType: 'application/json' },
    ];

    try {
      for (const tc of cases) {
        let createRequests = 0;
        __setLoopbackTransportForTests(async () => {
          createRequests += 1;
          return new Response(tc.body, {
            status: tc.status,
            headers: { 'content-type': tc.contentType },
          });
        });
        const client = new AgyCliServerClient({
          serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE,
          home,
          discover: opts => discoverAntigravityCliServer({ ...opts, readStartIdentity: () => 'test-start' }),
        });
        let session = makePreparedSession(home);
        const mutate = <T>(change: (row: Session) => T): T => {
          const copy = structuredClone(session);
          const result = change(copy);
          session = copy;
          return result;
        };

        await expect(openAntigravitySharedConversation(mutate, client), tc.label)
          .rejects.toThrow(new RegExp(`HTTP ${tc.status}`));
        expect(createRequests, tc.label).toBe(1);
        expect(session.antigravitySharedOpening?.phase, tc.label).toBe('creating');

        // Re-entering opening after fail-closed creating MUST NOT issue another CreateConversation
        await expect(openAntigravitySharedConversation(mutate, client), `${tc.label} retry`)
          .rejects.toThrow(/creation result unknown/);
        expect(createRequests, `${tc.label} retry count`).toBe(1);
      }

      // Contrast: HTTP 400 with valid Connect JSON `{ code: "invalid_argument" }` clears 'creating'
      __setLoopbackTransportForTests(async () => new Response(
        JSON.stringify({ code: 'invalid_argument', message: 'invalid title' }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      ));
      const clientOk = new AgyCliServerClient({
        serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE,
        home,
        discover: opts => discoverAntigravityCliServer({ ...opts, readStartIdentity: () => 'test-start' }),
      });
      let retryableSession = makePreparedSession(home);
      await expect(openAntigravitySharedConversation(
        change => {
          const copy = structuredClone(retryableSession);
          const result = change(copy);
          retryableSession = copy;
          return result;
        },
        clientOk,
      )).rejects.toThrow(/HTTP 400/);
      expect(retryableSession.antigravitySharedOpening?.phase).toBeUndefined();
    } finally {
      __setLoopbackTransportForTests(undefined);
    }
  });

  it('retries transient SQLITE_BUSY when clearing creating after definite refusal and surfaces persistent cleanup failure', async () => {
    const busyErr = Object.assign(new Error('session store is busy: SQLITE_BUSY'), { code: 'session_store_busy' });
    const definiteRejectRemote: AntigravitySharedOpeningRemote = {
      async createConversation() {
        throw new AgyConnectHttpError('HTTP 400 invalid_argument', 400, 'invalid_argument', true);
      },
      async getConversation() {
        return undefined;
      },
    };

    // Case A: transient SQLITE_BUSY on attempts 1-2 succeeds on attempt 3
    let sessionA = makePreparedSession(home);
    let clearAttemptsA = 0;
    await expect(openAntigravitySharedConversation(
      change => {
        const copy = structuredClone(sessionA);
        const result = change(copy);
        sessionA = copy;
        return result;
      },
      definiteRejectRemote,
      undefined,
      {
        clearCreatingMutate: change => {
          clearAttemptsA += 1;
          if (clearAttemptsA < 3) throw busyErr;
          const copy = structuredClone(sessionA);
          const result = change(copy);
          sessionA = copy;
          return result;
        },
        maxClearAttempts: 3,
        clearRetryDelayMs: 1,
      },
    )).rejects.toThrow(/HTTP 400 invalid_argument/);
    expect(clearAttemptsA).toBe(3);
    expect(sessionA.antigravitySharedOpening?.phase).toBeUndefined();

    // Case B: persistent SQLITE_BUSY across all attempts MUST NOT be swallowed
    let sessionB = makePreparedSession(home);
    let clearAttemptsB = 0;
    await expect(openAntigravitySharedConversation(
      change => {
        const copy = structuredClone(sessionB);
        const result = change(copy);
        sessionB = copy;
        return result;
      },
      definiteRejectRemote,
      undefined,
      {
        clearCreatingMutate: () => {
          clearAttemptsB += 1;
          throw busyErr;
        },
        maxClearAttempts: 2,
        clearRetryDelayMs: 1,
      },
    )).rejects.toThrow(/failed to clear Antigravity shared opening 'creating' phase \(reconcile required before retrying\).*SQLITE_BUSY/);
    expect(clearAttemptsB).toBe(2);
    expect(sessionB.antigravitySharedOpening?.phase).toBe('creating');
  });

  it('retries the idempotent Checkpoint-2 write on transient busy without a second CreateConversation', async () => {
    let session = makePreparedSession(home);
    let mutateCalls = 0;
    const mutate = <T>(change: (row: Session) => T): T => {
      mutateCalls += 1;
      // precheck=1, CP1=2; CP2 attempts are calls 3..5. Fail the first two CP2 writes.
      if (mutateCalls === 3 || mutateCalls === 4) {
        throw Object.assign(new Error('session store is busy: SQLITE_BUSY'), { code: 'session_store_busy' });
      }
      const copy = structuredClone(session);
      const result = change(copy);
      session = copy;
      return result;
    };
    let createCalls = 0;
    const remote: AntigravitySharedOpeningRemote = {
      async createConversation() {
        createCalls += 1;
        return { conversationId: '33333333-4444-5555-6666-777777777777' };
      },
      async getConversation(cid) {
        return { conversationId: cid };
      },
    };

    const id = await openAntigravitySharedConversation(mutate, remote, undefined, {
      maxCheckpointAttempts: 5,
      clearRetryDelayMs: 1,
    });
    expect(id).toBe('33333333-4444-5555-6666-777777777777');
    expect(createCalls).toBe(1);
    expect(session.antigravitySharedOpening?.phase).toBe('created');
    expect(session.antigravitySharedOpening?.conversationId).toBe('33333333-4444-5555-6666-777777777777');
  });

  it('leaves creating and does not retry RPC when Checkpoint-2 stays busy', async () => {
    let session = makePreparedSession(home);
    const busyErr = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    const mutate = <T>(change: (row: Session) => T): T => {
      const before = structuredClone(session);
      const copy = structuredClone(session);
      const result = change(copy);
      // Fail the CP2 write (the transition creating -> created) on every attempt.
      if (copy.antigravitySharedOpening?.phase === 'created' && before.antigravitySharedOpening?.phase === 'creating') {
        throw busyErr;
      }
      session = copy;
      return result;
    };
    let createCalls = 0;
    const remote: AntigravitySharedOpeningRemote = {
      async createConversation() {
        createCalls += 1;
        return { conversationId: '44444444-5555-6666-7777-888888888888' };
      },
      async getConversation() {
        return { conversationId: '44444444-5555-6666-7777-888888888888' };
      },
    };
    let cp2Error: unknown;
    try {
      await openAntigravitySharedConversation(mutate, remote, undefined, {
        maxCheckpointAttempts: 2, clearRetryDelayMs: 1,
      });
      throw new Error('expected CP2 failure');
    } catch (err) {
      cp2Error = err;
    }
    expect(String((cp2Error as Error)?.message)).toMatch(/database is locked/);
    // The terminal error must carry the known remote id for reconciliation.
    expect(String((cp2Error as Error)?.message)).toContain('conversationId=44444444-5555-6666-7777-888888888888');
    expect((cp2Error as { conversationId?: string })?.conversationId).toBe('44444444-5555-6666-7777-888888888888');
    expect(createCalls).toBe(1);
    expect(session.antigravitySharedOpening?.phase).toBe('creating');
    expect(session.antigravitySharedOpening?.conversationId).toBeUndefined();
  });

  it('persists created onto a session closed during RPC so reactivation resumes without a second create', async () => {
    let session = makePreparedSession(home);
    const mutate = <T>(change: (row: Session) => T): T => {
      const copy = structuredClone(session);
      const result = change(copy);
      session = copy;
      return result;
    };
    let createCalls = 0;
    const remote: AntigravitySharedOpeningRemote = {
      async createConversation() {
        createCalls += 1;
        // Close the topic while CreateConversation is in flight.
        session.status = 'closed';
        return { conversationId: '55555555-6666-7777-8888-999999999999' };
      },
      async getConversation(cid) {
        return { conversationId: cid };
      },
    };
    // Checkpoint 3 refuses to bind a closed session, but Checkpoint 2 has durably
    // recorded created + the id (the id is not lost).
    await expect(openAntigravitySharedConversation(mutate, remote)).rejects.toThrow(/session changed before binding/);
    expect(session.status).toBe('closed');
    expect(session.antigravitySharedOpening?.phase).toBe('created');
    expect(session.antigravitySharedOpening?.conversationId).toBe('55555555-6666-7777-8888-999999999999');

    // Reactivate and retry: resumes from `created`, verifies and binds with no second Create.
    session.status = 'active';
    let resumeCreates = 0;
    const resumeRemote: AntigravitySharedOpeningRemote = {
      async createConversation() {
        resumeCreates += 1;
        throw new Error('must not create again');
      },
      async getConversation(cid) {
        return { conversationId: cid };
      },
    };
    const id = await openAntigravitySharedConversation(mutate, resumeRemote);
    expect(id).toBe('55555555-6666-7777-8888-999999999999');
    expect(resumeCreates).toBe(0);
    expect(createCalls).toBe(1);
    expect(session.cliSessionId).toBe('55555555-6666-7777-8888-999999999999');
  });

  it('awaits an async preflight before writing Checkpoint 1', async () => {
    let session = makePreparedSession(home);
    const mutate = <T>(change: (row: Session) => T): T => {
      const copy = structuredClone(session);
      const result = change(copy);
      session = copy;
      return result;
    };
    let preflightResolved = false;
    let createSawPreflight = false;
    const remote: AntigravitySharedOpeningRemote = {
      async preflight() {
        await new Promise(resolve => setTimeout(resolve, 1));
        preflightResolved = true;
      },
      async createConversation() {
        createSawPreflight = preflightResolved;
        return { conversationId: '66666666-7777-8888-9999-aaaaaaaaaaaa' };
      },
      async getConversation(cid) {
        return { conversationId: cid };
      },
    };
    await openAntigravitySharedConversation(mutate, remote);
    expect(preflightResolved).toBe(true);
    expect(createSawPreflight).toBe(true);
  });

  it('never falls back to normal bot defaults on shared restart or partial effort-only snapshots, and guards ACP too', () => {
    const adapter = createAntigravityAdapter('/usr/local/bin/agy');
    const convId = '33333333-4444-5555-6666-777777777777';

    // Partial effort-only snapshot MUST NOT mix in later bot model
    const partialArgs = adapter.buildArgs({
      sessionId: 'sess-partial',
      resume: true,
      resumeSessionId: convId,
      workingDir: home,
      cliVersion: '1.6.1',
      model: 'later-changed-bot-model',
      reasoningEffort: 'low',
      antigravitySharedServer: true,
      sharedThreadDefaults: { reasoningEffort: 'high' },
    });
    expect(partialArgs).not.toContain('--model');
    expect(partialArgs).toContain('--effort');
    expect(partialArgs[partialArgs.indexOf('--effort') + 1]).toBe('high');

    // Restart after ACK clears sharedThreadDefaults: emits NEITHER --model NOR --effort
    const restartArgs = adapter.buildArgs({
      sessionId: 'sess-restart',
      resume: true,
      resumeSessionId: convId,
      workingDir: home,
      cliVersion: '1.6.1',
      model: 'bot-default-model',
      reasoningEffort: 'high',
      antigravitySharedServer: true,
    });
    expect(restartArgs).not.toContain('--model');
    expect(restartArgs).not.toContain('--effort');

    // ACP adapter also strips --effort for parenthesized-tier labels (P2-7)
    const acp = createAntigravityAcpAdapter('/usr/local/bin/agy');
    const acpArgs = acp.buildArgs({
      sessionId: 'sess-acp-tier',
      resume: false,
      workingDir: home,
      model: 'Gemini 4 Hydrogen (Low)',
      reasoningEffort: 'low',
    });
    expect(acpArgs).toContain('--model');
    expect(acpArgs).not.toContain('--effort');
  });

  it('omits reasoningEffort for parenthesized-tier labels, hyphenated-tier slugs, orchestrator and -thinking models while rejecting non-default serverFile', async () => {
    expect(isAntigravityParenthesizedTierModel('Gemini 4 Hydrogen (Low)')).toBe(true);
    expect(isAntigravityParenthesizedTierModel('Gemini Neon (High)')).toBe(true);
    expect(isAntigravityParenthesizedTierModel('gemini-helium-medium')).toBe(false);
    expect(antigravityModelDisallowsEffortFlag('Gemini 4 Hydrogen (Low)')).toBe(true);
    expect(antigravityModelDisallowsEffortFlag('gemini-3.1-pro-low-thinking')).toBe(true);
    expect(antigravityModelDisallowsEffortFlag('gemini-helium-medium')).toBe(true);
    expect(antigravityModelDisallowsEffortFlag('gemini-pro-orchestrator')).toBe(true);
    expect(antigravityModelDisallowsEffortFlag('gemini-pro-orchestrator-neon')).toBe(true);
    expect(antigravityModelDisallowsEffortFlag('gemini-helium')).toBe(false);
    expect(reasoningEffortsForCliModel('antigravity', 'Gemini 4 Hydrogen (Low)')).toEqual([]);
    expect(reasoningEffortsForCliModel('antigravity', 'gemini-helium-medium')).toEqual([]);
    expect(reasoningEffortsForCliModel('antigravity', 'gemini-pro-orchestrator')).toEqual([]);
    expect(reasoningEffortsForCliModel('antigravity', 'gemini-helium')).toEqual(['low', 'medium', 'high']);

    let session = makePreparedSession(home);
    const remote: AntigravitySharedOpeningRemote = {
      async createConversation() {
        return { conversationId: '22222222-3333-4444-5555-666666666666' };
      },
      async getConversation(cid) {
        return { conversationId: cid };
      },
    };

    await openAntigravitySharedConversation(
      change => {
        const copy = structuredClone(session);
        const res = change(copy);
        session = copy;
        return res;
      },
      remote,
      { model: 'Gemini 4 Hydrogen (Low)', reasoningEffort: 'low' },
    );

    expect(session.antigravitySharedOpening?.pendingDefaults).toEqual({
      model: 'Gemini 4 Hydrogen (Low)',
    });

    // Adapter wire guard: omits --effort for parenthesized tier labels and preserves --model
    const adapter = createAntigravityAdapter('/usr/local/bin/agy');
    const argsTier = adapter.buildArgs({
      sessionId: 'sess-tier',
      resume: true,
      resumeSessionId: '22222222-3333-4444-5555-666666666666',
      workingDir: home,
      cliVersion: '1.6.1',
      antigravitySharedServer: true,
      sharedThreadDefaults: { model: 'Gemini 4 Hydrogen (Low)', reasoningEffort: 'low' },
    });
    expect(argsTier).toContain('--server');
    expect(argsTier).toContain('--model');
    expect(argsTier[argsTier.indexOf('--model') + 1]).toBe('Gemini 4 Hydrogen (Low)');
    expect(argsTier).not.toContain('--effort');

    // Hyphenated tier slug omits --effort on sharedThreadDefaults too
    const argsHyphenTier = adapter.buildArgs({
      sessionId: 'sess-hyphen-tier',
      resume: true,
      resumeSessionId: '22222222-3333-4444-5555-666666666666',
      workingDir: home,
      cliVersion: '1.6.1',
      antigravitySharedServer: true,
      sharedThreadDefaults: { model: 'gemini-helium-medium', reasoningEffort: 'high' },
    });
    expect(argsHyphenTier).toContain('--model');
    expect(argsHyphenTier[argsHyphenTier.indexOf('--model') + 1]).toBe('gemini-helium-medium');
    expect(argsHyphenTier).not.toContain('--effort');

    // Unsuffixed base family slug keeps both --model and --effort from sharedThreadDefaults
    const argsSlug = adapter.buildArgs({
      sessionId: 'sess-slug',
      resume: true,
      resumeSessionId: '22222222-3333-4444-5555-666666666666',
      workingDir: home,
      cliVersion: '1.6.1',
      antigravitySharedServer: true,
      sharedThreadDefaults: { model: 'gemini-helium', reasoningEffort: 'high' },
    });
    expect(argsSlug).toContain('--model');
    expect(argsSlug[argsSlug.indexOf('--model') + 1]).toBe('gemini-helium');
    expect(argsSlug).toContain('--effort');
    expect(argsSlug[argsSlug.indexOf('--effort') + 1]).toBe('high');

    // Non-default custom serverFile fails closed before any RPC call
    let badSession = makePreparedSession(home, {
      antigravitySharedOpening: {
        serverFile: '/tmp/other/daemon/cli-server.json',
        home,
        cwd: home,
        title: 'Bad Path',
        projectRouteRevision: 1,
      },
    });
    let called = false;
    await expect(openAntigravitySharedConversation(
      change => {
        const copy = structuredClone(badSession);
        const res = change(copy);
        badSession = copy;
        return res;
      },
      {
        async createConversation() {
          called = true;
          return { conversationId: 'never' };
        },
        async getConversation() {
          return undefined;
        },
      },
    )).rejects.toThrow(/must resolve to the thin client default/);
    expect(called).toBe(false);
  });
});
