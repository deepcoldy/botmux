import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { readRequestBodyJson } from './helpers/read-request-body.js';
import { isBunRuntime, resolveNodeExecutable, spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';
import { useWorkerTestModulesCleanup, workerTestModules, WORKER_TEST_MODULES_SETUP_TIMEOUT_MS } from './helpers/worker-test-modules.js';
import { RELAY_ORIGIN_CAPABILITY_BASENAME } from '../src/core/managed-origin-capability.js';
import {
  describeReportRelayFallback,
  UNDELIVERED_REPORT_RELAY_REASON_TEXT,
} from '../src/core/report-session-relay.js';
import { composeRowFromPersistedActive } from '../src/core/dashboard-rows.js';
import { createBinding, updateBinding } from '../src/services/issue-board-store.js';
import {
  shouldEmitEmptyCompletedBridgeFallback,
  type BridgeSendMarker,
} from '../src/services/bridge-fallback-gate.js';
import type { Session } from '../src/types.js';

const APP_ID = 'cli_report_worker';
const REVIEWER = 'ou_report_reviewer';
const USER = 'ou_report_user';
const CHAT = 'oc_report_task';
const SEED = 'om_task_dispatch';
const THREAD = 'om_user_thread';
const CAPABILITY = 'ab'.repeat(32);

let compiledModules: ReturnType<typeof workerTestModules> | undefined;
let nodeExecutable: string | undefined;
useWorkerTestModulesCleanup();
beforeAll(() => {
  if (!isBunRuntime()) {
    compiledModules = workerTestModules();
    nodeExecutable = resolveNodeExecutable();
  }
}, WORKER_TEST_MODULES_SETUP_TIMEOUT_MS);

// Batch concurrent tests into pairs behind an afterAll hook barrier so bare
// `bun test` (default --max-concurrency=20) never starts later batches'
// per-test timeouts while earlier batches are running — zero semaphore queueing.
type BatchedEachFn<T> = T extends readonly unknown[] ? (...args: T) => unknown : (arg: T) => unknown;
interface BatchedIt {
  (name: string, fn: () => unknown, timeout?: number): void;
  each<const T>(rows: readonly T[]): (name: string, fn: BatchedEachFn<T>, timeout?: number) => void;
}
function describeBatched(title: string, batchSize: number, body: (test: BatchedIt) => void): void {
  const queue: Array<() => void> = [];
  const batchedIt: BatchedIt = Object.assign(
    (name: string, fn: () => unknown, timeout?: number) => {
      queue.push(() => { it.concurrent(name, fn as () => Promise<void> | void, timeout); });
    },
    {
      each: <const T>(rows: readonly T[]) => (name: string, fn: BatchedEachFn<T>, timeout?: number) => {
        for (const row of rows) {
          queue.push(() => {
            it.concurrent.each([row] as readonly T[])(name, fn as (...args: any[]) => unknown, timeout);
          });
        }
      },
    },
  );
  body(batchedIt);
  describe(title, () => {
    for (let i = 0; i < queue.length; i += batchSize) {
      const slice = queue.slice(i, i + batchSize);
      describe(`batch ${Math.floor(i / batchSize) + 1}`, () => {
        afterAll(() => {});
        for (const register of slice) register();
      });
    }
  });
}

const liveRoots = new Set<string>();
const liveChildren = new Set<ChildProcess>();

afterAll(() => {
  for (const child of liveChildren) {
    try { child.kill('SIGKILL'); } catch { /* exited */ }
  }
  liveChildren.clear();
  for (const root of liveRoots) rmSync(root, { recursive: true, force: true });
  liveRoots.clear();
});

async function runReport(options: {
  args?: string[];
  topicPolicy?: 'stop' | 'legacy';
  unavailableMessage?: string;
  unavailableState?: 'deleted' | 'unknown' | 'missing';
  retryThenWithdraw?: boolean;
  issueInReview?: boolean;
  recipientRoot?: string;
  source?: Record<string, unknown>;
  current?: Record<string, unknown>;
  inlineContent?: boolean;
  peer?: 'missing' | 'other-app' | 'malformed' | 'global-only';
  ambiguous?: boolean;
  chatScope?: boolean;
  legacyThread?: boolean;
  turnPlacement?: 'thread' | 'quote' | 'top-level';
  relayStatus?: number;
  relayBody?: Record<string, unknown>;
  daemonLookup?: boolean;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'report-cli-'));
  liveRoots.add(root);
  const home = join(root, 'home');
  const data = join(root, 'data');
  const context = join(root, 'context');
  const relay = join(root, 'relay');
  for (const dir of [home, data, context, relay]) mkdirSync(dir);
  const contentFile = join(context, 'review.txt');
  writeFileSync(contentFile, 'Ready for review');
  const source = {
    sessionId: 'source-chat', larkAppId: APP_ID, chatId: CHAT, rootMessageId: SEED,
    scope: 'chat', status: 'active', creatorOpenId: REVIEWER,
    createdAt: '2026-08-07T07:30:00.000Z', workingDir: root,
  };
  const current = {
    ...source, sessionId: 'current-thread', rootMessageId: THREAD, scope: options.legacyThread ? undefined : 'thread',
    creatorOpenId: USER, ownerOpenId: USER, quoteTargetSenderOpenId: USER,
    createdAt: '2026-08-07T07:45:00.000Z',
    currentReplyTarget: { rootMessageId: 'om_stale_topic', turnId: 'stale-turn' },
    ...(options.turnPlacement ? { replyTargets: { 'turn-report': {
      ...(options.turnPlacement === 'top-level' ? {} : { rootMessageId: 'om_live_target' }),
      ...(options.turnPlacement === 'quote' ? { quoteOnly: true } : {}),
      updatedAt: '2026-08-07T08:00:00.000Z',
    } } } : {}),
  };
  const rows: Record<string, Record<string, unknown>> = {
    [source.sessionId]: { ...source, replyTargets: current.replyTargets, currentReplyTarget: current.currentReplyTarget, ...options.source },
    [current.sessionId]: { ...current, ...options.current },
    ...(options.ambiguous ? { duplicate: { ...source, sessionId: 'duplicate', creatorOpenId: 'ou_other_human' } } : {}),
  };
  seedPersistedSessionRows(data, APP_ID, rows);
  if (options.issueInReview) {
    // Use an already-settled local issue: the real report path must not call
    // the platform API just to retry its independent delivery notice.
    createBinding(data, { anchorId: CHAT, larkAppId: APP_ID, scope: 'chat', issueId: 'fixture-issue',
      teamId: 'fixture-team', platformBaseUrl: 'https://platform.example.invalid', claimId: 'c'.repeat(32),
      claimEpoch: 1, chatId: CHAT });
    updateBinding(data, CHAT, { bindState: 'bound', platformStateRev: 1, lastSyncedStatus: 'in_review' });
  }
  if (options.peer !== 'missing' && options.peer !== 'global-only') {
    writeFileSync(join(data, `bot-openids-${options.peer === 'other-app' ? 'cli_other' : APP_ID}.json`),
      options.peer === 'malformed' ? 'null' : JSON.stringify({ Reviewer: REVIEWER, CurrentPeer: 'ou_current_peer' }));
  }
  if (options.peer === 'global-only') {
    writeFileSync(join(data, 'bots-info.json'), JSON.stringify([
      { larkAppId: 'cli_reviewer', botName: 'Reviewer', botOpenId: REVIEWER },
    ]));
  }
  const config = join(root, 'bots.json');
  writeFileSync(config, '[]');
  writeFileSync(join(relay, RELAY_ORIGIN_CAPABILITY_BASENAME), JSON.stringify({
    token: CAPABILITY, turnId: 'turn-report', dispatchAttempt: 2,
  }), { mode: 0o600 });
  const requests: Array<{ url?: string; body: Record<string, unknown> }> = [];
  const lookups: string[] = [];
  const server = createServer(async (req, res) => {
    const lookup = options.daemonLookup && req.method === 'GET'
      ? /^\/api\/sessions\/([^/?]+)$/.exec(req.url ?? '') : null;
    const row = lookup ? rows[decodeURIComponent(lookup[1])] : undefined;
    if (row) {
      // Answer like the daemon's by-id route: the dashboard projection, not the persisted row.
      lookups.push(req.url!);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ session: composeRowFromPersistedActive(row as unknown as Session, { includeTokenUsage: false }) }));
      return;
    }
    // A read-only context probe is not a report submission.
    if (req.method !== 'POST') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
      return;
    }
    const body = await readRequestBodyJson(req, { strict: true });
    if (body === undefined) { res.writeHead(400, { 'content-type': 'application/json' }); res.end('{}'); return; }
    requests.push({ url: req.url, body });
    res.writeHead(options.relayStatus ?? 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(options.relayBody ?? { error: 'dispatch_target_unavailable' }));
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  if (options.daemonLookup) {
    mkdirSync(join(home, '.botmux'));
    writeFileSync(join(home, '.botmux', '.dashboard-secret'), 'report-cli-fixture', { mode: 0o600 });
    mkdirSync(join(data, 'dashboard-daemons'));
    writeFileSync(join(data, 'dashboard-daemons', `${APP_ID}.json`), JSON.stringify({
      larkAppId: APP_ID, ipcPort: (server.address() as AddressInfo).port, pid: process.pid, lastHeartbeat: Date.now(),
    }));
  }
  if (options.turnPlacement) {
    const markers = join(data, '.botmux-cli-pids');
    mkdirSync(markers);
    writeFileSync(join(markers, String(process.pid)), JSON.stringify({
      sessionId: options.chatScope ? source.sessionId : current.sessionId,
      turnId: 'turn-report',
      dispatchAttempt: 2,
    }));
  }
  const captureFile = join(root, 'outbound.json');
  const topicReadsFile = join(root, 'topic-reads.json');
  const botRegistryUrl = pathToFileURL(compiledModules ? compiledModules.path('bot-registry.ts') : resolve('src/bot-registry.ts')).href;
  const cliUrl = pathToFileURL(compiledModules ? compiledModules.path('cli.ts') : resolve('src/cli.ts')).href;
  const script = `
    import { writeFileSync } from 'node:fs';
    import { registerBot } from ${JSON.stringify(botRegistryUrl)};
    const state = registerBot({ larkAppId: ${JSON.stringify(APP_ID)}, larkAppSecret: 'test-secret', cliId: 'claude-code', allowedUsers: [], topicUnavailablePolicy: ${JSON.stringify(options.topicPolicy)} });
    const topicReads = [];
    let writes = 0;
    state.client.request = async ({ method, url }) => {
      if (method !== 'GET' || !url.includes('/im/v1/messages/')) throw new Error('Unexpected provider request');
      const id = url.split('/').at(-1);
      topicReads.push(id);
      writeFileSync(${JSON.stringify(topicReadsFile)}, JSON.stringify(topicReads));
      const unavailable = id === ${JSON.stringify(options.unavailableMessage)}
        && (!${!!options.retryThenWithdraw} || writes > 0);
      const mode = ${JSON.stringify(options.unavailableState ?? 'deleted')};
      return { code: 0, data: { items: unavailable && mode === 'missing' ? [] : [{ message_id: id,
        ...(unavailable && mode === 'unknown' ? {} : { deleted: unavailable }) }] } };
    };
    for (const method of ['create', 'reply']) {
      state.client.im.v1.message[method] = async request => {
        writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({ method, request }));
        writes++;
        if (${!!options.retryThenWithdraw} && writes === 1) {
          throw { isAxiosError: true, response: { status: 429 } };
        }
        return { code: 0, data: { message_id: 'om_report_sent' } };
      };
    }
    process.argv = ['node', 'botmux', 'report', ...${JSON.stringify([
      ...(options.args?.includes('--session-id') ? [] : ['--session-id', options.chatScope ? source.sessionId : current.sessionId]),
      ...(options.inlineContent ? ['Ready for review'] : ['--content-file', contentFile]),
      ...(options.recipientRoot === undefined ? [] : ['--recipient-root', options.recipientRoot]),
      ...(options.args ?? []),
    ])}];
    await import(${JSON.stringify(cliUrl)});
  `;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !key.startsWith('BOTMUX_') && !['BOTS_CONFIG', 'SESSION_DATA_DIR'].includes(key)));
  try {
    const result = await new Promise<{ status: number | null; stdout: string; stderr: string }>((done, reject) => {
      const spawnOpts = {
        env: {
          ...env, HOME: home, USERPROFILE: home, SESSION_DATA_DIR: data, BOTS_CONFIG: config,
          BOTMUX_SEND_RELAY: relay, BOTMUX_LARK_GATE_RETRY_BASE_MS: '1',
          BOTMUX_DAEMON_IPC_PORT: String((server.address() as AddressInfo).port),
        },
        stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'], timeout: 30_000,
      };
      const child = compiledModules && nodeExecutable
        ? spawn(nodeExecutable, ['--input-type=module', '-e', script], spawnOpts)
        : spawnTsEvalWithRepoImports(script, spawnOpts);
      liveChildren.add(child);
      let stdout = '';
      let stderr = '';
      child.stdout!.on('data', chunk => { stdout += chunk; });
      child.stderr!.on('data', chunk => { stderr += chunk; });
      child.once('error', err => { liveChildren.delete(child); reject(err); });
      child.once('close', status => { liveChildren.delete(child); done({ status, stdout, stderr }); });
    });
    const outputLine = result.stdout.split('\n').find(line => line.startsWith('{"success":'));
    const markerPath = join(data, 'turn-sends', `${options.chatScope ? source.sessionId : current.sessionId}.jsonl`);
    return {
      topicReads: existsSync(topicReadsFile) ? JSON.parse(readFileSync(topicReadsFile, 'utf8')) as string[] : [],
      ...result, output: outputLine ? JSON.parse(outputLine) : undefined, requests, lookups,
      outbound: existsSync(captureFile) ? JSON.parse(readFileSync(captureFile, 'utf8')) : undefined,
      bridgeMarkers: existsSync(markerPath)
        ? readFileSync(markerPath, 'utf8').trim().split('\n').filter(Boolean)
          .map(line => JSON.parse(line) as BridgeSendMarker)
        : [],
    };
  } finally {
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
    liveRoots.delete(root);
    rmSync(root, { recursive: true, force: true });
  }
}

function expectRecipient(result: Awaited<ReturnType<typeof runReport>>, openId: string) {
  if (result.status !== 0) console.error(result.stderr);
  expect(result.status).toBe(0);
  expect(result.output.recipient.openId).toBe(openId);
  const content = JSON.parse(result.outbound.request.data.content);
  expect(content.zh_cn.content.flat().filter((node: { tag: string }) => node.tag === 'at'))
    .toEqual([{ tag: 'at', user_id: openId }]);
}

describeBatched('report CLI recipient root and authenticated relay', 2, it => {
  it.each(['thread', 'chat'] as const)('publishes through the daemon with an accurate %s receipt', async publishTo => {
    const publicationTarget = publishTo === 'chat'
      ? { mode: 'top-level', chatId: CHAT }
      : { mode: 'thread', rootMessageId: THREAD, chatId: CHAT };
    const result = await runReport({
      args: ['--dispatch-root', THREAD, '--delivery', 'publish', '--publish-to', publishTo],
      relayStatus: 200, relayBody: { ok: true, publishedMessageId: 'om_result', publicationTarget },
    });
    expect(result.status).toBe(0);
    expect(result.requests[0].body).toMatchObject({ delivery: 'publish', publishTo, dispatchRoot: THREAD });
    expect(result.output).toMatchObject({
      delivery: 'lark-message', reportedTo: 'om_result', recipient: { kind: 'chat', chatId: CHAT },
      messageTarget: publicationTarget, publicationTarget,
    });
    expect(result.output.recipient.sessionId).toBeUndefined();
    expect(result.outbound).toBeUndefined();
  });

  it('reports the source-topic receipt after a direct reply without sending another copy', async () => {
    const publicationTarget = { mode: 'thread', rootMessageId: 'om_source', chatId: 'oc_source' };
    const result = await runReport({ args: ['--dispatch-root', THREAD], relayStatus: 200,
      relayBody: { ok: true, delivery: 'reply', publishedMessageId: 'om_answer', publicationTarget,
        reportTarget: { sessionId: 'orchestrator', larkAppId: 'cli_reviewer' } } });
    expect(result.status).toBe(0);
    expect(result.output).toMatchObject({ deliveryMode: 'reply', reportedTo: 'om_answer',
      messageTarget: publicationTarget, relayDelivered: false });
    expect(result.outbound).toBeUndefined();
  });

  it('returns both destinations when publishing and relaying', async () => {
    const result = await runReport({
      args: ['--dispatch-root', THREAD, '--delivery', 'publish-and-relay'],
      relayStatus: 200, relayBody: {
        ok: true, publishedMessageId: 'om_result',
        publicationTarget: { mode: 'thread', rootMessageId: THREAD, chatId: CHAT },
        reportTarget: { sessionId: 'orchestrator', larkAppId: 'cli_reviewer' },
      },
    });
    expect(result.status).toBe(0);
    expect(result.requests[0].body).toMatchObject({ delivery: 'publish-and-relay' });
    expect(result.output).toMatchObject({ reportedTo: 'orchestrator', publishedMessageId: 'om_result', deliveryMode: 'publish-and-relay' });
    expect(result.outbound).toBeUndefined();
  });

  it('preserves the published receipt when relay fails and never falls back to another send', async () => {
    const result = await runReport({
      args: ['--dispatch-root', THREAD, '--delivery', 'publish-and-relay'],
      relayStatus: 502, relayBody: { ok: false, error: 'report_relay_failed', publishedMessageId: 'om_result', deliveryKey: 'delivery-key' },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('"publishedMessageId":"om_result"');
    expect(result.stderr).toContain('"deliveryKey":"delivery-key"');
    expect(result.outbound).toBeUndefined();
  });

  it.each([
    ['--delivery'], ['--delivery', 'invalid'], ['--delivery', 'publish'],
    ['--publish-to', 'chat'], ['--dispatch-root', THREAD, '--delivery', 'publish', '--publish-to', 'other'],
    ...['--top-level', '--legacy-dispatch', '--into=om_other'].map(flag => ['--dispatch-root', THREAD, '--delivery', 'publish', flag]),
  ])('rejects invalid publication arguments before delivery: %j', async (...args) => {
    const result = await runReport({ args });
    expect(result.status).toBe(1);
    expect(result.requests).toHaveLength(0);
    expect(result.outbound).toBeUndefined();
  });

  it('mentions the task reviewer while staying in the user-created thread after implicit relay miss', async () => {
    const result = await runReport({ recipientRoot: SEED });
    expectRecipient(result, REVIEWER);
    expect(result.outbound).toMatchObject({ method: 'reply', request: { path: { message_id: THREAD }, data: { reply_in_thread: true } } });
    expect(result.output.messageTarget).toEqual({ mode: 'thread', rootMessageId: THREAD });
    expect(result.output.recipient).toMatchObject({ source: 'recipient-root-chat-creator', sourceSessionId: 'source-chat' });
    // An implicit root opts into the relay fallback, but never claims the root
    // was named: the daemon must keep answering a registry miss with 404.
    expect(result.requests).toEqual([{ url: '/api/report-relay', body: {
      sessionId: 'current-thread', dispatchRoot: THREAD, content: 'Ready for review',
      originCapability: CAPABILITY, originTurnId: 'turn-report', originDispatchAttempt: 2,
      relayFallback: 'publish',
    } }]);
  });

  it('mentions the reviewer in a legacy thread whose persisted row omits scope', async () => {
    const result = await runReport({ legacyThread: true, recipientRoot: SEED });
    expectRecipient(result, REVIEWER);
    expect(result.output.recipient).toMatchObject({ source: 'recipient-root-chat-creator', sourceSessionId: 'source-chat' });
    expect(result.output.messageTarget).toEqual({ mode: 'thread', rootMessageId: THREAD });
    expect(result.outbound).toMatchObject({ method: 'reply', request: { path: { message_id: THREAD }, data: { reply_in_thread: true } } });
  });

  it('keeps the session creator without an explicit recipient root', async () => {
    expectRecipient(await runReport(), USER);
  });

  it('resolves the recipient root from the persisted row when the daemon answers the session lookup', async () => {
    const result = await runReport({ recipientRoot: SEED, daemonLookup: true });
    expect(result.lookups).toContain('/api/sessions/current-thread');
    expectRecipient(result, REVIEWER);
    expect(result.output.recipient).toMatchObject({ source: 'recipient-root-chat-creator', sourceSessionId: 'source-chat' });
    expect(result.output.messageTarget).toEqual({ mode: 'thread', rootMessageId: THREAD });
  });

  it('keeps the persisted creator ahead of owner and quote sender when the daemon answers the session lookup', async () => {
    const result = await runReport({ chatScope: true, daemonLookup: true, source: { ownerOpenId: USER, quoteTargetSenderOpenId: USER } });
    expect(result.lookups).toContain('/api/sessions/source-chat');
    expectRecipient(result, REVIEWER);
    expect(result.output.recipient.source).toBe('session-creator');
  });

  it('accepts an equals-form recipient root and inline content', async () => {
    const result = await runReport({ args: [`--recipient-root=${SEED}`], inlineContent: true });
    expectRecipient(result, REVIEWER);
    expect(result.requests[0].body.content).toBe('Ready for review');
  });

  it('preserves a current peer creator after validating the explicit source', async () => {
    const result = await runReport({ recipientRoot: SEED, current: { creatorOpenId: 'ou_current_peer' } });
    expectRecipient(result, 'ou_current_peer');
    expect(result.output.recipient.source).toBe('session-creator');
  });

  it.each([
    ['--recipient-root'], ['--recipient-root', '--top-level'], ['--recipient-root='],
    ['--recipient-root', ' '], ['--recipient-root', '-'], ['--recipient-root', 'invalid'],
    ['--recipient-root', 'om_'], [`--recipient-root=om_${'x'.repeat(129)}`],
    ['--recipient-root', SEED, '--recipient-root=invalid'],
    ['--recipient-root', SEED, '--recipient-root'],
    ['--recipient-root', SEED, `--recipient-root=${SEED}`],
  ])('rejects malformed recipient arguments before delivery: %j', async (...args) => {
    const result = await runReport({ args });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('--recipient-root');
    expect(result.requests).toHaveLength(0);
    expect(result.outbound).toBeUndefined();
  });

  it.each(['missing', 'other-app', 'malformed', 'global-only'] as const)('requires sender-scoped peer identity: %s', async peer => {
    const result = await runReport({ peer, recipientRoot: SEED });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('--recipient-root');
    expect(result.requests).toHaveLength(0);
    expect(result.outbound).toBeUndefined();
  });

  it.each([
    { rootMessageId: 'om_other' }, { larkAppId: 'cli_other' }, { chatId: 'oc_other' },
    { createdAt: '2026-08-07T07:45:00.000Z' }, { createdAt: '2026-08-08T00:00:00.000Z' },
    { createdAt: 'invalid' }, { status: 'closed' }, { scope: 'thread' }, { scope: undefined },
    { creatorOpenId: USER },
  ])('rejects an invalid source before delivery: %j', async source => {
    const result = await runReport({ source, recipientRoot: SEED });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('--recipient-root');
    expect(result.requests).toHaveLength(0);
    expect(result.outbound).toBeUndefined();
  });

  it.each([{ status: 'closed' }, { scope: 'chat' }])('rejects an invalid current session: %j', async current => {
    const result = await runReport({ current, recipientRoot: SEED });
    expect(result.status).toBe(1);
    expect(result.requests).toHaveLength(0);
    expect(result.outbound).toBeUndefined();
  });

  it('does not hide an ambiguous human source behind a verified peer', async () => {
    const result = await runReport({ ambiguous: true, recipientRoot: SEED });
    expect(result.status).toBe(1);
    expect(result.requests).toHaveLength(0);
    expect(result.outbound).toBeUndefined();
  });

  it.each([
    { args: [] }, { args: ['--top-level'] }, { args: ['--into', 'om_explicit'] },
    { args: ['--legacy-dispatch'] }, { args: ['--dispatch-root', SEED] },
  ])(
    'does not downgrade an unmatched recipient root via placement or relay: %j', async ({ args }) => {
      const result = await runReport({ args, recipientRoot: 'om_missing', relayStatus: 200, relayBody: { ok: true } });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('--recipient-root');
      expect(result.requests).toHaveLength(0);
      expect(result.outbound).toBeUndefined();
    },
  );

  it.each([
    ['explicit top level', ['--top-level'], 'plain'],
    ['explicit topic', ['--into', 'om_explicit'], 'thread'],
    ['legacy fallback', ['--legacy-dispatch'], 'plain'],
  ])('keeps recipient independent of %s placement', async (_label, args, mode) => {
    const result = await runReport({ args: args as string[], recipientRoot: SEED });
    expectRecipient(result, REVIEWER);
    if (mode === 'plain') {
      expect(result.outbound).toMatchObject({ method: 'create', request: { data: { receive_id: CHAT } } });
    } else {
      expect(result.outbound).toMatchObject({ method: 'reply', request: { path: { message_id: 'om_explicit' } } });
    }
    expect(result.requests).toHaveLength(args.includes('--legacy-dispatch') ? 1 : 0);
  });

  it.each(['thread', 'quote', 'top-level'] as const)('honors the chat session live turn %s placement without changing recipient', async turnPlacement => {
    const result = await runReport({ turnPlacement, chatScope: true });
    expectRecipient(result, REVIEWER);
    expect(result.output.placementSource).toBe('current-turn');
    expect(result.output.messageTarget).toEqual(turnPlacement === 'top-level'
      ? { mode: 'top-level', chatId: CHAT }
      : { mode: turnPlacement, rootMessageId: 'om_live_target' });
    if (turnPlacement !== 'top-level') {
      expect(result.outbound.request.data.reply_in_thread).toBe(turnPlacement === 'thread' ? true : undefined);
    }
  });

  it('keeps thread-session placement anchored even with another live turn target', async () => {
    const result = await runReport({ turnPlacement: 'thread', recipientRoot: SEED });
    expectRecipient(result, REVIEWER);
    expect(result.output.placementSource).toBe('current-turn');
    expect(result.output.messageTarget).toEqual({ mode: 'thread', rootMessageId: THREAD });
  });

  it('keeps original chat reports at the top level', async () => {
    const result = await runReport({ chatScope: true });
    expectRecipient(result, REVIEWER);
    expect(result.outbound.method).toBe('create');
    expect(result.requests).toHaveLength(0);
  });

  it('keeps recipient root independent of an explicit relay root', async () => {
    const result = await runReport({ recipientRoot: SEED, args: ['--dispatch-root', 'om_relay_seed'], relayStatus: 200, relayBody: {
      ok: true, triggerId: 'trigger-report', reportTarget: { sessionId: 'orchestrator', larkAppId: 'cli_reviewer' },
    } });
    expect(result.status).toBe(0);
    expect(result.requests[0].body.dispatchRoot).toBe('om_relay_seed');
    expect(result.output.recipient.openId).toBe(REVIEWER);
    expect(result.outbound).toBeUndefined();
  });

  it('records a successful --dispatch-root relay against the exact source turn', async () => {
    const result = await runReport({
      turnPlacement: 'thread',
      recipientRoot: SEED,
      args: ['--dispatch-root', 'om_relay_seed'],
      relayStatus: 200,
      relayBody: {
        ok: true,
        triggerId: 'trigger-report',
        reportTarget: { sessionId: 'orchestrator', larkAppId: 'cli_reviewer' },
        // Current daemon contract echoes the admitted provenance so the CLI
        // can credit the exact source turn's bridge marker.
        reportOrigin: { turnId: 'turn-report', dispatchAttempt: 2 },
      },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.bridgeMarkers).toHaveLength(1);
    expect(result.bridgeMarkers[0]).toMatchObject({
      sessionId: 'current-thread',
      turnId: 'turn-report',
      dispatchAttempt: 2,
      deliveryKind: 'dispatch_report',
      deliveryId: 'trigger-report',
      targetSessionId: 'orchestrator',
      dispatchRootId: 'om_relay_seed',
    });
    expect(shouldEmitEmptyCompletedBridgeFallback({
      sessionId: 'current-thread',
      turnId: 'turn-report',
      dispatchAttempt: 2,
      markTimeMs: undefined,
      isLocal: false,
      finalText: 'BOTMUX_NOTHING_TO_SEND',
      terminalStatus: 'completed',
    }, undefined, result.bridgeMarkers, false)).toBe(false);
  });

  it('retains authenticated orchestrator relay without a Lark fallback', async () => {
    const result = await runReport({ recipientRoot: SEED, relayStatus: 200, relayBody: {
      ok: true, triggerId: 'trigger-report', reportTarget: { sessionId: 'orchestrator', larkAppId: 'cli_reviewer' },
    } });
    if (result.status !== 0) console.error(result.stderr);
    expect(result.status).toBe(0);
    expect(result.output).toMatchObject({ delivery: 'orchestrator-session', viaRegistry: true, reportedTo: 'orchestrator' });
    expect(result.outbound).toBeUndefined();
  });

  it.each([
    { relayStatus: 403, relayBody: { error: 'invalid_origin_capability' } },
    { relayStatus: 404, args: ['--dispatch-root', SEED] },
  ])('does not downgrade rejected or explicit relay requests: %j', async options => {
    const result = await runReport({ ...options, recipientRoot: SEED });
    expect(result.status).toBe(1);
    expect(result.outbound).toBeUndefined();
    expect(result.requests).toHaveLength(1);
  });
});


describeBatched('report source topic preservation', 2, it => {
  it('refuses top-level publication when the thread source message identity is missing', async () => {
    const result = await runReport({ args: ['--top-level'], current: { rootMessageId: '' }, topicPolicy: 'stop' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('TOPIC_SEND_CHECK_FAILED');
    expect(result.outbound).toBeUndefined();
  });

  it.each([['--top-level'], ['--into', 'om_other'], ['--legacy-dispatch']])(
    'blocks a withdrawn thread before publishing despite %j', async (...args) => {
      const result = await runReport({ args, topicPolicy: 'stop', unavailableMessage: THREAD });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('TOPIC_SEND_BLOCKED');
      expect(result.outbound).toBeUndefined();
      expect(result.topicReads).toContain(THREAD);
    },
  );
  it.each(['thread', 'quote'] as const)('retains the live chat turn %s source under top-level override', async turnPlacement => {
    const result = await runReport({ args: ['--top-level'], chatScope: true, turnPlacement,
      topicPolicy: 'stop', unavailableMessage: 'om_live_target' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('TOPIC_SEND_BLOCKED');
    expect(result.outbound).toBeUndefined();
    expect(result.topicReads).toEqual(['om_live_target']);
  });
  it.each(['unknown', 'missing'] as const)('pauses on %s source evidence', async unavailableState => {
    const result = await runReport({ args: ['--top-level'], topicPolicy: 'stop', unavailableMessage: THREAD, unavailableState });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('TOPIC_SEND_CHECK_FAILED');
    expect(result.outbound).toBeUndefined();
  });
  it('keeps a different executing session source when report selects another session', async () => {
    const result = await runReport({ turnPlacement: 'thread', args: ['--session-id', 'source-chat', '--top-level'],
      topicPolicy: 'stop', unavailableMessage: THREAD });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('TOPIC_SEND_BLOCKED');
    expect(result.outbound).toBeUndefined();
    expect(result.topicReads).toEqual([THREAD]);
  });
  it('rechecks the source inside the transport retry for top-level reporting', async () => {
    const result = await runReport({ args: ['--top-level'], topicPolicy: 'stop', unavailableMessage: THREAD, retryThenWithdraw: true });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('TOPIC_SEND_BLOCKED');
    expect(result.topicReads).toEqual([THREAD, THREAD]);
  });
  it('permits an available source and still protects the selected destination', async () => {
    const [result, live] = await Promise.all([
      runReport({ args: ['--into', 'om_other'], topicPolicy: 'stop', unavailableMessage: 'om_other' }),
      runReport({ args: ['--top-level'], topicPolicy: 'stop' }),
    ]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('TOPIC_SEND_BLOCKED');
    expect(result.outbound).toBeUndefined();
    expect(result.topicReads).toEqual(['om_other']);
    expectRecipient(live, USER);
    expect(live.topicReads).toEqual([THREAD]);
  });
  it('does not infer a source from an old chat root or change legacy reads', async () => {
    const [plain, legacy] = await Promise.all([
      runReport({ args: ['--top-level'], chatScope: true, topicPolicy: 'stop', unavailableMessage: SEED }),
      runReport({ args: ['--top-level'], topicPolicy: 'legacy', unavailableMessage: THREAD }),
    ]);
    expectRecipient(plain, REVIEWER);
    expect(plain.topicReads).toEqual([]);
    expectRecipient(legacy, USER);
    expect(legacy.topicReads).toEqual([]);
  });
});


describeBatched('report issue notice source', 2, it => {
  it('records an exact visible-reply marker only after the issue card reaches Lark', async () => {
    const result = await runReport({
      issueInReview: true,
      topicPolicy: 'legacy',
      turnPlacement: 'thread',
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.output).toMatchObject({
      delivery: 'issue-in-review',
      alreadyInReview: true,
      reportPostedToChat: true,
    });
    expect(result.bridgeMarkers).toHaveLength(1);
    expect(result.bridgeMarkers[0]).toMatchObject({
      sessionId: 'current-thread',
      turnId: 'turn-report',
      dispatchAttempt: 2,
      deliveryKind: 'dispatch_report',
      messageId: 'om_report_sent',
      deliveryId: 'fixture-issue',
      targetChatId: CHAT,
    });
  });

  it('does not record a visible-reply marker when the issue state changed but the Lark card failed', async () => {
    const result = await runReport({
      issueInReview: true,
      topicPolicy: 'stop',
      unavailableMessage: THREAD,
      turnPlacement: 'thread',
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.output).toMatchObject({
      success: true,
      delivery: 'issue-in-review',
      alreadyInReview: true,
      reportPostedToChat: false,
    });
    expect(result.stderr).toContain('TOPIC_SEND_BLOCKED');
    expect(result.bridgeMarkers).toEqual([]);
    expect(shouldEmitEmptyCompletedBridgeFallback({
      sessionId: 'current-thread',
      turnId: 'turn-report',
      dispatchAttempt: 2,
      markTimeMs: 100,
      isLocal: false,
      finalText: '',
      terminalStatus: 'completed',
    }, undefined, result.bridgeMarkers, false)).toBe(true);
  });

  it('retains the settled issue receipt but does not publish its notice after source withdrawal', async () => {
    const result = await runReport({ issueInReview: true, topicPolicy: 'stop', unavailableMessage: THREAD });
    expect(result.status).toBe(0);
    expect(result.output).toMatchObject({ success: true, delivery: 'issue-in-review', alreadyInReview: true, reportPostedToChat: false });
    expect(result.outbound).toBeUndefined(); expect(result.topicReads).toEqual([THREAD]);
    expect(result.requests).toEqual([]); expect(result.stderr).toContain('TOPIC_SEND_BLOCKED');
  });
  it('rechecks the issue notice source before retrying a rate-limited write', async () => {
    const result = await runReport({ issueInReview: true, topicPolicy: 'stop', unavailableMessage: THREAD, retryThenWithdraw: true });
    expect(result.status).toBe(0);
    expect(result.output).toMatchObject({ delivery: 'issue-in-review', alreadyInReview: true, reportPostedToChat: false });
    expect(result.topicReads).toEqual([THREAD, THREAD]); expect(result.requests).toEqual([]);
    expect(result.stderr).toContain('TOPIC_SEND_BLOCKED');
  });
  it.each(['stop', 'legacy'] as const)('delivers an issue notice under %s without losing its original chat', async topicPolicy => {
    const result = await runReport({ issueInReview: true, topicPolicy, ...(topicPolicy === 'legacy' ? { unavailableMessage: THREAD } : {}) });
    expect(result.status).toBe(0);
    expect(result.output).toMatchObject({ delivery: 'issue-in-review', alreadyInReview: true, reportPostedToChat: true });
    expect(result.outbound).toMatchObject({ method: 'create', request: { data: { receive_id: CHAT } } });
    expect(result.topicReads).toEqual(topicPolicy === 'stop' ? [THREAD] : []); expect(result.requests).toEqual([]);
  });
});

describeBatched('report CLI relay fallback (#2262)', 2, it => {
  const failureLine = (stderr: string) => {
    const line = stderr.split('\n').find(entry => entry.startsWith('{"success":false'));
    return line ? JSON.parse(line) : undefined;
  };

  it('asks for the visible fallback on default relay and names an explicit root', async () => {
    const result = await runReport({ args: ['--dispatch-root', 'om_relay_seed'], relayStatus: 200, relayBody: {
      ok: true, triggerId: 'trigger-report', reportTarget: { sessionId: 'orchestrator', larkAppId: 'cli_reviewer' },
    } });
    expect(result.status, result.stderr).toBe(0);
    expect(result.requests[0].body).toMatchObject({ relayFallback: 'publish', explicitDispatchRoot: true });
    expect(result.output).toMatchObject({ delivery: 'orchestrator-session', reportedTo: 'orchestrator' });
    expect(result.output).not.toHaveProperty('relayDelivered');
  });

  it('does not ask for the fallback when the report is published anyway', async () => {
    const result = await runReport({
      args: ['--dispatch-root', THREAD, '--delivery', 'publish'],
      relayStatus: 200, relayBody: { ok: true, publishedMessageId: 'om_result',
        publicationTarget: { mode: 'thread', rootMessageId: THREAD, chatId: CHAT } },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.requests[0].body).not.toHaveProperty('relayFallback');
    expect(result.requests[0].body).not.toHaveProperty('explicitDispatchRoot');
  });

  it('reports a published fallback as a visible delivery the orchestrator did not get', async () => {
    const relayFallback = {
      reason: 'orchestrator_offline', reasonText: UNDELIVERED_REPORT_RELAY_REASON_TEXT.orchestrator_offline,
      relayStatus: 503, relayError: 'orchestrator_daemon_offline', published: true,
    };
    const publicationTarget = { mode: 'thread', rootMessageId: 'om_relay_seed', chatId: CHAT };
    const result = await runReport({
      turnPlacement: 'thread',
      args: ['--dispatch-root', 'om_relay_seed'],
      relayStatus: 200,
      relayBody: { ok: true, delivery: 'publish', publishedMessageId: 'om_fallback', deliveryKey: 'f'.repeat(64),
        projectSynced: false, publicationTarget, relayFallback,
        reportOrigin: { turnId: 'turn-report', dispatchAttempt: 2 } },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.output).toMatchObject({
      success: true, delivery: 'lark-message', reportedTo: 'om_fallback', placementSource: 'relay-fallback',
      relayDelivered: false, publishedMessageId: 'om_fallback', publicationTarget, messageTarget: publicationTarget,
      relayFailure: { reason: 'orchestrator_offline', status: 503, error: 'orchestrator_daemon_offline' },
      notice: describeReportRelayFallback(relayFallback),
    });
    expect(result.output.notice).toContain(UNDELIVERED_REPORT_RELAY_REASON_TEXT.orchestrator_offline);
    // The daemon already published it; the CLI must not post a second copy.
    expect(result.outbound).toBeUndefined();
    expect(result.bridgeMarkers).toHaveLength(1);
    expect(result.bridgeMarkers[0]).toMatchObject({
      sessionId: 'current-thread', turnId: 'turn-report', deliveryKind: 'dispatch_report',
      messageId: 'om_fallback', targetChatId: CHAT, targetRootMessageId: 'om_relay_seed',
      dispatchRootId: 'om_relay_seed',
    });
    expect(result.bridgeMarkers[0]).not.toHaveProperty('targetSessionId');
  });

  it('fails loudly with the reason when the fallback could not be published', async () => {
    const relayFallback = {
      reason: 'orchestrator_session_closed', relayStatus: 409, relayError: 'fallback_scope_unsupported',
      published: false, publicationError: 'report_publication_unavailable', blockedBy: 'private_card',
    };
    const result = await runReport({
      turnPlacement: 'thread',
      args: ['--dispatch-root', 'om_relay_seed'],
      relayStatus: 409,
      relayBody: { ok: false, error: 'fallback_scope_unsupported', relayFallback },
    });
    expect(result.status).toBe(1);
    expect(result.output).toBeUndefined();
    expect(failureLine(result.stderr)).toMatchObject({
      success: false, error: 'fallback_scope_unsupported',
      notice: describeReportRelayFallback(relayFallback),
      relayFailure: { reason: 'orchestrator_session_closed', status: 409, error: 'fallback_scope_unsupported' },
      publicationError: 'report_publication_unavailable', publicationBlockedBy: 'private_card',
    });
    expect(result.outbound).toBeUndefined();
    expect(result.bridgeMarkers).toEqual([]);
  });

  it('does not trust a fallback that claims publication without a message id', async () => {
    const result = await runReport({
      turnPlacement: 'thread',
      args: ['--dispatch-root', 'om_relay_seed'],
      relayStatus: 200,
      relayBody: { ok: true, relayFallback: { reason: 'orchestrator_offline', relayStatus: 503, published: true } },
    });
    expect(result.status).toBe(1);
    expect(failureLine(result.stderr).notice).not.toBe(describeReportRelayFallback({
      reason: 'orchestrator_offline', published: true,
    }));
    expect(result.bridgeMarkers).toEqual([]);
  });
});
