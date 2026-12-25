import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runStewardBoardSyncHook } from '../src/services/steward-board-sync-hook.js';
import { stewardBoardHookSignals } from '../src/services/steward-board-sync-signals.js';
import { DecisionBoardStore } from '../src/services/decision-board-store.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';
import { withFileLock, acquireFileLockSync } from '../src/utils/file-lock.js';
import * as fileLock from '../src/utils/file-lock.js';
import type { BoardLink, BoardState } from '../src/core/decision-board/model.js';
import { spawnSyncTsScript } from './helpers/ts-runner.js';

const START = 1_700_000_000_000;
const APP = 'cli_steward';
let root: string, data: string, artifacts: string, env: NodeJS.ProcessEnv, store: DecisionBoardStore;
let sync: ReturnType<typeof vi.fn>;

function dbRows(path: string, sql: string, params: unknown[] = []) {
  mkdirSync(join(path, '..'), { recursive: true });
  const db = openDatabaseSyncOrThrow(path);
  try { db.prepare(sql).run(...params); } finally { db.close(); }
}

function session(name = 'target-session', chat = 'oc_work', message = 'om_current', thread: string | null = 'omt_current', extra: Record<string, unknown> = {}, app = APP) {
  const path = join(data, 'session-stores', app, 'sessions.db');
  dbRows(path, `CREATE TABLE IF NOT EXISTS sessions(session_id TEXT PRIMARY KEY, row TEXT,
    chat_id TEXT GENERATED ALWAYS AS (json_extract(row, '$.chatId')) VIRTUAL,
    root_message_id TEXT GENERATED ALWAYS AS (json_extract(row, '$.rootMessageId')) VIRTUAL)`);
  dbRows(path, 'INSERT OR REPLACE INTO sessions VALUES (?, ?)', [name, JSON.stringify({
    sessionId: name, larkAppId: app, chatId: chat, rootMessageId: message, larkThreadId: thread,
    scope: message.startsWith('om_') ? 'thread' : 'chat', lastCliInputTurnId: 'turn_a', ...extra,
  })]);
}

function input(name = 'target-session', turn = 'turn_a', message = 'om_current', extra: Record<string, unknown> = {}) {
  const path = join(data, 'session-turns', 'turns.sqlite');
  dbRows(path, 'CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY, session_id TEXT, turn_id TEXT, event_key TEXT, at INTEGER, payload TEXT)');
  dbRows(path, 'INSERT INTO events(session_id, turn_id, event_key, at, payload) VALUES (?, ?, ?, ?, ?)', [name, turn, 'input:' + message, START, JSON.stringify({ inbound: {
    messageId: message, via: 'lark', sender: { type: 'user', openId: 'ou_owner' },
    placement: { kind: 'thread', rootMessageId: 'om_current' }, ...extra,
  } })]);
}

function config(steward: Record<string, unknown> = {}, wrapped = false) {
  const bots = [{ larkAppId: APP, steward: { enabled: true, boardSyncHook: true, chatId: 'oc_steward', ...steward } }];
  writeFileSync(env.BOTS_CONFIG!, JSON.stringify(wrapped ? { bots } : bots));
}

function bind(state: BoardState = 'waiting', links: BoardLink[] = [{ kind: 'thread', ref: 'oc_work/omt_current' }], app = APP, updated = START - 1) {
  return store.addItem(app, { title: '事项', state, links, waitingOn: state === 'waiting' ? 'owner' : undefined }, 'original', updated).item;
}

function post(command: unknown, extra: Record<string, unknown> = {}) {
  return runStewardBoardSyncHook({ conversationId: 'conversation', artifactDirectoryPath: artifacts, cwd: root,
    hookEventName: 'PostToolUse', toolCall: { name: 'run_command', args: { CommandLine: command } }, ...extra }, env, { syncTarget: sync });
}

function stop(extra: Record<string, unknown> = {}) {
  return runStewardBoardSyncHook({ conversationId: 'conversation', artifactDirectoryPath: artifacts,
    hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', continuationActive: false, ...extra }, env, { syncTarget: sync });
}

const statePath = () => join(artifacts, 'scratch', '.botmux-steward-board-sync.json');

async function stopAfterQueuedPost(command: string) {
  let entered!: () => void, release!: () => void;
  const acquired = new Promise<void>(resolve => { entered = resolve; });
  const proceed = new Promise<void>(resolve => { release = resolve; });
  const original = fileLock.withFileLock;
  let paused = false;
  const spy = vi.spyOn(fileLock, 'withFileLock').mockImplementation((path, fn, options) => original(path, async () => {
    if (path === statePath() && !paused) {
      paused = true;
      entered();
      await proceed;
    }
    return fn();
  }, options));
  const posting = post(command);
  try {
    // Post owns the real ledger lock; Stop cannot overtake its pending write.
    await Promise.race([acquired, posting.then(() => { throw new Error('Post completed before acquiring the ledger lock'); })]);
    const stopping = stop();
    release();
    await posting;
    return await stopping;
  } finally {
    release();
    await posting;
    spy.mockRestore();
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'steward-board-hook-'));
  data = join(root, 'data'); artifacts = join(root, 'artifacts');
  env = { BOTS_CONFIG: join(root, 'bots.json'), SESSION_DATA_DIR: data, BOTMUX_LARK_APP_ID: APP,
    BOTMUX_SESSION_ID: 'target-session', BOTMUX_CHAT_ID: 'oc_work', BOTMUX_ROOT_MESSAGE_ID: 'om_current', BOTMUX_TURN_ID: 'stale_turn' };
  config(); store = DecisionBoardStore.open(data); session(); input();
  sync = vi.fn(async ({ links, sessionId, larkAppId }: { links: string[]; sessionId: string; larkAppId: string }) => {
    return !!store.activateReassignedTarget(larkAppId, links.map(link => {
      const [kind, ref] = link.split('='); return { kind, ref } as BoardLink;
    }), sessionId, START + 10);
  });
});

afterEach(() => { store.close(); rmSync(root, { recursive: true, force: true }); });

describe('successful command signals', () => {
  const signals = (command: unknown, extra: Record<string, unknown> = {}) => stewardBoardHookSignals({
    toolCall: { name: 'run_command', args: { CommandLine: command } }, ...extra,
  }, 'oc_work', 'oc_steward');

  it.each([
    'lark-cli docs +update --doc x', 'lark-cli task +complete --task x', 'lark-cli sheets +cells-set --sheet x',
    'lark-cli api PATCH /open-apis/docx/v1/documents/x/blocks/y', 'lark-cli api POST /open-apis/bitable/v1/apps/a/tables/t/records',
    'rtk proxy lark-cli base +record-upsert --base x', "lark-cli docs +update --doc x && botmux board set '#12' --state accept",
    'lark-cli docs +update --doc x &&\n  botmux board set 12 --state accept',
  ])('records a write only after a supported successful shell shape: %s', command => {
    expect(signals(command).flags.substantiveAction).toBe(true);
  });

  it.each([
    'lark-cli docs +fetch --doc x', 'lark-cli api POST /open-apis/search/v2/doc_wiki/search',
    'lark-cli docs +update --doc x --dry-run', 'lark-cli docs +update --dry-run=true',
    'echo "botmux dispatch --into om_current"', 'botmux dispatch --into om_current || true',
    'botmux dispatch --into om_current; false', 'false &&', 'botmux dispatch --into $ROOT',
    'botmux dispatch --into "$(echo om_current)"', 'botmux dispatch --into om_current # nope',
    'botmux dispatch --into om_current | cat', "botmux send --into om_current <<EOF\n请继续修复\nEOF",
    "botmux send --into om_current <<'EOF'\n请继续修复\nEOF\nfalse", 'botmux board set 12 --help',
    'botmux send --into om_current --dry-run "请继续修复"', 'botmux send --response-kind final --dry-run "已交付"',
  ])('ignores ambiguous, read-only and dry-run commands: %s', command => {
    expect(signals(command)).toEqual({ flags: {}, targets: [] });
  });

  it('preserves the v2 error/background gate and fails open for malformed payloads', () => {
    expect(signals('botmux dispatch --into om_current', { error: 'exit status 1' }).targets).toEqual([]);
    for (const toolResult of [{ exitCode: 1 }, { exit_code: '2' }, { success: false }, { status: 'failed' }, { isError: true }]) {
      expect(signals('botmux dispatch --into om_current', { toolResult })).toEqual({ flags: {}, targets: [] });
    }
    expect(signals('botmux dispatch --into om_current', { toolCall: { name: 'run_command', args: { CommandLine: 'botmux dispatch --into om_current', RunInBackground: true } } }).targets).toEqual([]);
    for (const toolCall of [null, [], { args: null }, { name: 'run_command', args: { CommandLine: {} } }]) {
      expect(stewardBoardHookSignals({ toolCall }, 'oc_work', 'oc_steward')).toEqual({ flags: {}, targets: [] });
    }
  });

  it('extracts only exact successful target roots from rtk, && and literal heredocs', () => {
    const result = signals("rtk proxy botmux dispatch --into=om_current && botmux send --chat-id oc_other --into om_other --no-mention <<'EOF'\n请继续修复。\nEOF");
    expect(result.targets).toEqual([{ chatId: 'oc_work', rootMessageId: 'om_current' }, { chatId: 'oc_other', rootMessageId: 'om_other' }]);
    expect(result.flags).toMatchObject({ substantiveAction: true, dispatched: true });
    expect(signals('botmux send --chat-id oc_steward --into om_current "请继续修复"').targets).toEqual([]);
    expect(signals('botmux send --into omt_current "请继续修复"').targets).toEqual([]);
  });

  it('recognizes content-file final delivery without following symlinks or reading large files', () => {
    writeFileSync(join(root, 'delivery.md'), '已交付，待验收。');
    const payload = (file: string) => ({ cwd: root, toolCall: { name: 'run_command', args: { CommandLine: `botmux send --response-kind=final --no-mention --content-file ${file}` } } });
    expect(stewardBoardHookSignals(payload('delivery.md'), 'oc_work', 'oc_steward').flags.finalSuggestsStateChange).toBe(true);
    symlinkSync(join(root, 'delivery.md'), join(root, 'linked.md'));
    writeFileSync(join(root, 'large.md'), '已交付'.repeat(30_000));
    for (const file of ['linked.md', 'large.md']) expect(stewardBoardHookSignals(payload(file), 'oc_work', 'oc_steward').flags).toEqual({ sentFinal: true });
  });
});

describe('native runtime board synchronization', () => {
  it('gates standalone, disabled, malformed and unrelated app configs before creating scratch', async () => {
    bind(); delete env.BOTMUX_LARK_APP_ID;
    expect(await post('botmux dispatch --into om_current')).toEqual({});
    env.BOTMUX_LARK_APP_ID = APP;
    for (const steward of [{ boardSyncHook: false }, { enabled: false }, { boardSyncHook: 'true' }]) {
      config(steward); expect(await post('botmux dispatch --into om_current')).toEqual({});
    }
    writeFileSync(env.BOTS_CONFIG!, 'not json'); await post('botmux dispatch --into om_current');
    expect(sync).not.toHaveBeenCalled(); expect(existsSync(artifacts)).toBe(false);
  });

  it('reads current config on every invocation, including wrapped and symlinked registries', async () => {
    const item = bind(); config({ boardSyncHook: false }); await post('botmux dispatch --into om_current');
    config({}, true);
    const registry = env.BOTS_CONFIG!; env.BOTS_CONFIG = join(root, 'registry-link'); symlinkSync(registry, env.BOTS_CONFIG);
    await post('botmux dispatch --into om_current');
    expect(store.getItem(APP, item.seq)?.state).toBe('active');
    expect(sync).toHaveBeenCalledOnce();
  });

  it('accepts a legacy single-bot object only for the exact inherited app', async () => {
    const item = bind();
    writeFileSync(env.BOTS_CONFIG!, JSON.stringify({ larkAppId: 'cli_other', steward: { enabled: true, boardSyncHook: true, chatId: 'oc_steward' } }));
    await post('botmux dispatch --into om_current'); expect(sync).not.toHaveBeenCalled();
    writeFileSync(env.BOTS_CONFIG!, JSON.stringify({ larkAppId: APP, steward: { enabled: true, boardSyncHook: true, chatId: 'oc_steward' } }));
    await post('botmux dispatch --into om_current'); expect(store.getItem(APP, item.seq)?.state).toBe('active');
  });

  it('activates a unique linked accept/waiting item through native state/history behavior', async () => {
    const item = bind();
    await post('rtk proxy botmux dispatch --into om_current');
    expect(store.getItem(APP, item.seq)).toMatchObject({ state: 'active', nextCheckAt: START + 10 + 3_600_000, updatedAt: START + 10, rev: item.rev + 1 });
    expect(store.getItem(APP, item.seq)?.waitingOn).toBeUndefined();
    expect(store.events(APP, item.seq).filter(event => event.kind === 'state')).toHaveLength(1);
    expect(store.events(APP, item.seq).some(event => event.kind === 'note' && event.actorRef === 'target-session')).toBe(true);
    await post('botmux dispatch --into om_current');
    expect(store.events(APP, item.seq).filter(event => event.kind === 'state')).toHaveLength(1);
    expect(await stop()).toEqual({});
  });

  it('counts all states for ambiguity, scopes to app, and resolves cross-bot exact session/thread links', async () => {
    const item = bind('accept', [{ kind: 'session', ref: 'remote-session' }]);
    session('remote-session', 'oc_work', 'om_remote', 'omt_actual', {}, 'cli_other');
    bind('waiting', [{ kind: 'thread', ref: 'oc_work/omt_actual' }], 'cli_other');
    await post('botmux dispatch --into om_remote');
    expect(store.getItem(APP, item.seq)?.state).toBe('active');
    const ambiguous = bind(); bind('done');
    await post('botmux dispatch --into om_current');
    expect(store.getItem(APP, ambiguous.seq)?.state).toBe('waiting');
    expect(store.listItems('cli_other', 'all')[0]?.state).toBe('waiting');
    const terminal = bind('closed', [{ kind: 'thread', ref: 'oc_work/omt_closed' }]);
    session('closed', 'oc_work', 'om_closed', 'omt_closed');
    await post('botmux dispatch --into om_closed');
    expect(store.getItem(APP, terminal.seq)?.state).toBe('closed');
  });

  it('does not invent omt links from om ids or match a root in the wrong chat', async () => {
    const item = bind('accept', [{ kind: 'thread', ref: 'oc_work/omt_unknown' }]);
    await post('botmux dispatch --into om_unknown');
    await post('botmux dispatch --chat-id oc_wrong --into om_current');
    expect(store.getItem(APP, item.seq)?.state).toBe('accept'); expect(sync).not.toHaveBeenCalled();
  });

  it('resolves the owner private steward chat before classifying external send reassignment', async () => {
    config({ chatId: undefined, taskBoardCard: true }); env.BOTMUX_OWNER_OPEN_ID = 'ou_owner';
    session('owner_dm', 'oc_private', 'oc_private', null, { chatType: 'p2p', ownerOpenId: 'ou_owner', creatorOpenId: 'ou_owner' });
    const item = bind('accept');
    await post("botmux send --into om_current --no-mention <<'EOF'\n请继续修复\nEOF");
    expect(store.getItem(APP, item.seq)?.state).toBe('active');
    await post('lark-cli docs +update --doc x'); expect(await stop()).toEqual({});
  });

  it('refuses personal assistant sessions and leaves failed IPC eligible for one fallback', async () => {
    bind(); session('target-session', 'oc_work', 'om_current', 'omt_current', { assistantOwnerOpenId: 'ou_private' });
    await post('botmux dispatch --into om_current'); expect(existsSync(artifacts)).toBe(false);
    session(); sync.mockRejectedValue(new Error('daemon offline'));
    await post('botmux dispatch --into om_current');
    expect(await stop({ continuationActive: true })).toEqual({});
    expect(await stop({ terminationReason: 'USER_CANCELED' })).toEqual({});
    expect(await stop()).toMatchObject({ decision: 'continue' }); expect(await stop()).toEqual({});
  });

  it('uses current durable and live PID turn identity ahead of stale environment, without leaking across turns', async () => {
    bind(); await post('lark-cli docs +update --doc x');
    expect(Object.keys(JSON.parse(readFileSync(statePath(), 'utf8')))).toEqual([`${APP}/target-session/conversation/turn_a`]);
    const markers = join(data, '.botmux-cli-pids'); mkdirSync(markers);
    writeFileSync(join(markers, String(process.pid)), JSON.stringify({ sessionId: 'target-session', turnId: 'turn_b', procStart: readProcessStartIdentity(process.pid) }));
    input('target-session', 'turn_b');
    const payload = { conversationId: 'conversation', artifactDirectoryPath: artifacts, hookEventName: 'PostToolUse', toolCall: { name: 'run_command', args: { CommandLine: 'lark-cli task +complete --task x' } } };
    await runStewardBoardSyncHook(payload, env, { syncTarget: sync, startPid: process.pid });
    expect(Object.keys(JSON.parse(readFileSync(statePath(), 'utf8')))).toContain(`${APP}/target-session/conversation/turn_b`);
    session('target-session', 'oc_work', 'om_current', 'omt_current', { lastCliInputTurnId: 'turn_c' });
    expect(await stop()).toEqual({});
  });

  it('suppresses a continuation after native board activity or an item updated after the turn began', async () => {
    const item = bind();
    await post('lark-cli docs +update --doc x && botmux board set 1 --state accept'); expect(await stop()).toEqual({});
    session('target-session', 'oc_work', 'om_current', 'omt_current', { lastCliInputTurnId: 'turn_b' }); input('target-session', 'turn_b');
    await post('lark-cli docs +update --doc x'); store.updateItem(APP, item.seq, { progress: '本轮同步' }, 'human', START + 1);
    expect(await stop()).toEqual({});
  });

  it('serializes scratch, bounds retention, and fails open for corrupt/oversized files', async () => {
    bind(); await post('lark-cli docs +update --doc x');
    await withFileLock(statePath(), async () => { expect(await stop()).toEqual({}); });
    for (let i = 0; i < 35; i++) {
      session('target-session', 'oc_work', 'om_current', 'omt_current', { lastCliInputTurnId: `turn_${i}` });
      await post('lark-cli docs +update --doc x');
    }
    const states = JSON.parse(readFileSync(statePath(), 'utf8'));
    expect(Object.keys(states)).toHaveLength(32); expect(Object.keys(states).at(-1)).toContain('turn_34');
    for (const content of ['not json', 'x'.repeat(65_537)]) {
      writeFileSync(statePath(), content); expect(await stop()).toEqual({}); expect(readFileSync(statePath(), 'utf8')).toBe(content);
    }
  });

  it('runs the board IPC outside the scratch lock so a contended lock cannot drop activation', async () => {
    const item = bind();
    mkdirSync(join(artifacts, 'scratch'), { recursive: true });
    // Another hook in the same workspace holds the shared ledger lock.
    const lease = acquireFileLockSync(statePath(), { maxWaitMs: 5000 });
    try {
      await post('botmux dispatch --into om_current');
    } finally {
      lease.release();
    }
    // The native activation runs before/independent of the ledger lock and must
    // survive contention even if the bounded ledger write later fails open.
    expect(sync).toHaveBeenCalledOnce();
    expect(store.getItem(APP, item.seq)?.state).toBe('active');
  });

  it('waits briefly for a transient ledger lock so Post signals still land and drive Stop', async () => {
    bind();
    mkdirSync(join(artifacts, 'scratch'), { recursive: true });
    const lease = acquireFileLockSync(statePath(), { maxWaitMs: 5000 });
    setTimeout(() => lease.release(), 200);
    await post('lark-cli docs +update --doc x');
    const key = `${APP}/target-session/conversation/turn_a`;
    const states = JSON.parse(readFileSync(statePath(), 'utf8'));
    expect(states[key]?.substantiveAction).toBe(true);
    expect((await stop()).decision).toBe('continue');
  });

  it('waits for a same-turn substantive Post before deciding Stop, including its first ledger write', async () => {
    bind();
    expect(await stopAfterQueuedPost('lark-cli docs +update --doc x')).toMatchObject({ decision: 'continue' });
    const states = JSON.parse(readFileSync(statePath(), 'utf8'));
    expect(states[`${APP}/target-session/conversation/turn_a`]).toEqual({ substantiveAction: true, continued: true });
    expect(await stop()).toEqual({});
  });

  it('waits for a same-turn boardUpdated Post before deciding Stop without claiming a continuation', async () => {
    bind(); await post('lark-cli docs +update --doc x');
    expect(await stopAfterQueuedPost('botmux board set 1 --state accept')).toEqual({});
    const states = JSON.parse(readFileSync(statePath(), 'utf8'));
    expect(states[`${APP}/target-session/conversation/turn_a`]).toEqual({ substantiveAction: true, boardUpdated: true });
  });

  it('does not create scratch or a ledger when Stop has no Post to wait for', async () => {
    bind();
    expect(await stop()).toEqual({});
    expect(existsSync(artifacts)).toBe(false);
    mkdirSync(join(artifacts, 'scratch'), { recursive: true });
    expect(await stop()).toEqual({});
    expect(existsSync(statePath())).toBe(false);
    expect(existsSync(statePath() + '.lock')).toBe(false);
  });

  it('claims only one continuation for concurrent Stops in the same turn', async () => {
    bind(); await post('lark-cli docs +update --doc x');
    const results = await Promise.all([stop(), stop()]);
    expect(results.filter(result => result.decision === 'continue')).toHaveLength(1);
    expect(results.filter(result => !result.decision)).toHaveLength(1);
  });

  it('fails open within the bounded wait when the lock is held past it and recovers after release', async () => {
    bind();
    await post('lark-cli docs +update --doc x');
    const lease = acquireFileLockSync(statePath(), { maxWaitMs: 5000 });
    const started = Date.now();
    const contended = await stop();
    const elapsed = Date.now() - started;
    lease.release();
    expect(contended).toEqual({});
    expect(elapsed).toBeLessThan(3000);
    const recovered = await stop();
    expect(recovered.decision).toBe('continue');
    expect(await stop()).toEqual({});
  });

  it('does not miss a signal written while Stop waits on the lock (atomic read)', async () => {
    bind();
    mkdirSync(join(artifacts, 'scratch'), { recursive: true });
    writeFileSync(statePath(), '{}');
    const key = `${APP}/target-session/conversation/turn_a`;
    const lease = acquireFileLockSync(statePath(), { maxWaitMs: 5000 });
    const stopPromise = stop();
    // A concurrent Post writes its signal before the queued Stop enters the lock.
    writeFileSync(statePath(), JSON.stringify({ [key]: { substantiveAction: true } }));
    lease.release();
    const result = await stopPromise;
    expect(result.decision).toBe('continue');
  });

  it('does not emit a stale continuation after a concurrent Post already recorded boardUpdated', async () => {
    bind();
    await post('lark-cli docs +update --doc x');
    const key = `${APP}/target-session/conversation/turn_a`;
    const lease = acquireFileLockSync(statePath(), { maxWaitMs: 5000 });
    const stopPromise = stop();
    // Concurrent Post completes the board update while Stop is queued.
    const ledger = JSON.parse(readFileSync(statePath(), 'utf8'));
    ledger[key] = { ...ledger[key], boardUpdated: true };
    writeFileSync(statePath(), JSON.stringify(ledger));
    lease.release();
    const result = await stopPromise;
    expect(result).toEqual({});
  });
});

describe('Stop lifecycle decisions', () => {
  function stewardTopic(name: string, sender: string | null = 'user') {
    const message = `om_${name}`, thread = `omt_${name}`;
    env.BOTMUX_SESSION_ID = name; env.BOTMUX_CHAT_ID = 'oc_steward';
    session(name, 'oc_steward', message, thread);
    input(name, 'original', message, { placement: { kind: 'thread', rootMessageId: message }, sender: sender ? { type: sender, openId: 'ou_owner' } : undefined });
    input(name, 'turn_a', 'om_reply', { placement: { kind: 'thread', rootMessageId: message } });
    return { kind: 'thread', ref: `oc_steward/${thread}` } as BoardLink;
  }

  it('requires one board add for a human-origin thread even after a plain acknowledgement', async () => {
    stewardTopic('human'); await post('botmux send --response-kind final --no-mention "收到，我看过了。"');
    const result = await stop(); expect(result.decision).toBe('continue');
    expect(result.reason).toContain('thread=oc_steward/omt_human');
    for (const option of ['--state done', '--state decide', '--state waiting', '--waiting-on', '--state accept', '--state active']) expect(result.reason).toContain(option);
    // owner 本人卡点必须导向 decide，waiting 只留给外部/依赖，旧的冲突口径不得回流。
    expect(result.reason).toContain('owner 本人确认');
    expect(result.reason).toContain('外部第三方');
    expect(result.reason).not.toContain('等 owner 确认或拍板用');
    expect(await stop()).toEqual({});
  });

  it('waits for a verified thread id and then continues once in the next current turn', async () => {
    stewardTopic('delayed_thread');
    session('delayed_thread', 'oc_steward', 'om_delayed_thread', null);
    await post('botmux send --response-kind final "收到"'); expect(await stop()).toEqual({});
    session('delayed_thread', 'oc_steward', 'om_delayed_thread', 'omt_delayed_thread', { lastCliInputTurnId: 'turn_verified' });
    input('delayed_thread', 'turn_verified', 'om_verified_reply', { placement: { kind: 'thread', rootMessageId: 'om_delayed_thread' } });
    await post('botmux send --response-kind final "收到"');
    expect((await stop()).reason).toContain('thread=oc_steward/omt_delayed_thread'); expect(await stop()).toEqual({});
  });

  it('requires add for dispatched card roots, but not bot/system/chat roots or a card with only delivery', async () => {
    stewardTopic('card', null); await post('lark-cli docs +update --doc x'); await post('botmux send --response-kind final "已交付待确认"');
    expect(await stop()).toEqual({});
    await post('botmux dispatch --brief 继续修复', { error: 'dispatch refused' }); expect(await stop()).toEqual({});
    await post('botmux dispatch --brief 继续修复'); expect(await stop()).toMatchObject({ decision: 'continue' });
    stewardTopic('bot', 'bot'); await post('botmux send --response-kind final "收到"'); expect(await stop()).toEqual({});
    stewardTopic('system', null); input('system', 'original', 'om_system', { via: 'trigger' });
    await post('lark-cli docs +update --doc x'); expect(await stop()).toEqual({});
    env.BOTMUX_SESSION_ID = 'main'; session('main', 'oc_steward', 'oc_steward', null); input('main');
    await post('botmux dispatch --brief 继续修复'); expect(await stop()).toEqual({});
  });

  it('deduplicates all-state current and historical links and current add, but not an unrelated set', async () => {
    for (const [name, kind] of [['terminal', 'thread'], ['historical', 'thread'], ['direct', 'session']] as const) {
      const link = stewardTopic(name);
      const item = bind('done', kind === 'session' ? [{ kind, ref: name }] : [link]);
      if (name === 'historical') store.updateItem(APP, item.seq, { unlinks: [{ kind: link.kind, raw: link.ref, ref: link.ref }] }, 'user', START - 1);
      await post('botmux send --response-kind final "收到"'); expect(await stop()).toEqual({});
    }
    stewardTopic('added'); await post('botmux board add 事项 --state done'); await post('botmux send --response-kind final "收到"'); expect(await stop()).toEqual({});
    stewardTopic('unrelated'); await post('botmux board set 1 --state done'); await post('botmux send --response-kind final "收到"');
    expect((await stop()).reason).toContain('botmux board add');
  });

  it.each(['done', 'closed'] as const)('reopens bound %s only for new substantive progress or state-changing final', async state => {
    const link = stewardTopic(state); const item = bind(state, [link], APP, START);
    await post('botmux send --response-kind final "收到，已确认收到。"'); expect(await stop()).toEqual({});
    await post('botmux send --response-kind final "等 owner 确认"');
    const result = await stop(); expect(result.decision).toBe('continue'); expect(result.reason).toContain(`#${item.seq}`); expect(result.reason).toContain('重开原项');
    expect(result.reason).toContain('待 owner 拍板、确认或需 owner 亲手操作转 decide');
    expect(result.reason).toContain('等外部第三方或前置依赖才用 waiting');
    expect(result.reason).not.toContain('待拍板用 waiting');
    expect(await stop()).toEqual({});
  });

  it('routes the unsynced-update nudge to decide for owner blocks and waiting only for external/deps', async () => {
    stewardTopic('update');
    bind('active', [{ kind: 'thread', ref: 'oc_steward/omt_update' }]);
    await post('lark-cli docs +update --doc x');
    const result = await stop();
    expect(result.decision).toBe('continue');
    expect(result.reason).toContain('本轮未同步');
    expect(result.reason).toContain('卡在 owner 本人确认、拍板选方向或亲手操作转 decide');
    expect(result.reason).toContain('只有等外部第三方或前置依赖才用 waiting');
    expect(result.reason).not.toContain('等 owner 确认 waiting');
  });
});

describe('CLI hook dispatcher', () => {
  it('explicit and direct PostToolUse/Stop entries return JSON on standalone/malformed input', () => {
    const repo = fileURLToPath(new URL('..', import.meta.url));
    for (const [args, payload] of [
      [['hook', 'antigravity', 'board-sync'], 'not json'],
      [['hook', 'antigravity', 'board-sync'], JSON.stringify({ hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL' })],
      [['hook', 'antigravity'], JSON.stringify({ hookEventName: 'PostToolUse', toolCall: { name: 'run_command', args: { CommandLine: 'botmux dispatch --into om_current' } } })],
    ] as Array<[string[], string]>) {
      const result = spawnSyncTsScript(join(repo, 'src', 'cli.ts'), args, { cwd: repo, encoding: 'utf8', timeout: 30_000, input: payload,
        env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: data, BOTS_CONFIG: env.BOTS_CONFIG } });
      expect(result.status, String(result.stderr)).toBe(0); expect(JSON.parse(String(result.stdout))).toEqual({});
    }
  }, 90_000);

  it('the standalone fast entry returns fail-open JSON with the same board-sync command', () => {
    const repo = fileURLToPath(new URL('..', import.meta.url));
    for (const args of [
      ['hook', 'antigravity', 'board-sync'],
      ['hook', 'claude-code', 'board-sync'],
      ['hook', 'codex', 'board-sync'],
      ['hook', 'cursor', 'board-sync'],
      ['hook', 'grok', 'board-sync'],
      ['hook', 'board-sync'],
    ]) {
      const result = spawnSyncTsScript(join(repo, 'src', 'standalone-entry.ts'), args, {
        cwd: repo, encoding: 'utf8', timeout: 30_000, input: 'not json',
        env: { PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: data, BOTS_CONFIG: env.BOTS_CONFIG },
      });
      expect(result.status, String(result.stderr)).toBe(0);
      expect(JSON.parse(String(result.stdout))).toEqual({});
    }
  }, 90_000);
});

describe('multi-agent hook protocol support (Claude / Seed / Relay / Codex / Cursor / Grok)', () => {
  it('supports Claude Code (and Seed / Relay) PostToolUse Bash and Stop block continuation without artifactDirectoryPath', async () => {
    const item = bind();
    // Reassignment activates linked item via Bash tool_input.command.
    expect(await runStewardBoardSyncHook({
      hook_event_name: 'PostToolUse',
      session_id: 'claude-sess-1',
      cwd: root,
      tool_name: 'Bash',
      tool_input: { command: 'botmux dispatch --into om_current' },
      tool_response: { stdout: 'ok', stderr: '', interrupted: false },
    }, env, { syncTarget: sync, cliId: 'claude-code' })).toEqual({});
    expect(store.getItem(APP, item.seq)?.state).toBe('active');

    // Substantive write without board update in a later turn (started after the earlier activation) triggers Claude Stop `decision: 'block'` once.
    session('target-session', 'oc_work', 'om_current', 'omt_current', { lastCliInputTurnId: 'turn_claude_2' });
    dbRows(join(data, 'session-turns', 'turns.sqlite'),
      'INSERT INTO events(session_id, turn_id, event_key, at, payload) VALUES (?, ?, ?, ?, ?)',
      ['target-session', 'turn_claude_2', 'input:om_current_2', START + 20, JSON.stringify({
        inbound: { messageId: 'om_current_2', via: 'lark', sender: { type: 'user', openId: 'ou_owner' }, placement: { kind: 'thread', rootMessageId: 'om_current' } },
      })]);
    await runStewardBoardSyncHook({
      hook_event_name: 'PostToolUse',
      session_id: 'claude-sess-1',
      cwd: root,
      tool_name: 'Bash',
      tool_input: { command: 'lark-cli docs +update --doc x' },
      tool_response: { stdout: 'updated', stderr: '', interrupted: false },
    }, env, { syncTarget: sync, cliId: 'claude-code' });
    // stop_hook_active=true must never trigger another continuation.
    expect(await runStewardBoardSyncHook({
      hook_event_name: 'Stop',
      session_id: 'claude-sess-1',
      stop_hook_active: true,
    }, env, { syncTarget: sync, cliId: 'claude-code' })).toEqual({});
    const blocked = await runStewardBoardSyncHook({
      hook_event_name: 'Stop',
      session_id: 'claude-sess-1',
      stop_hook_active: false,
    }, env, { syncTarget: sync, cliId: 'claude-code' });
    expect(blocked.decision).toBe('block');
    expect(blocked.reason).toContain(`#${item.seq}`);
    // One-shot per turn.
    expect(await runStewardBoardSyncHook({
      hook_event_name: 'Stop',
      session_id: 'claude-sess-1',
      stop_hook_active: false,
    }, env, { syncTarget: sync, cliId: 'claude-code' })).toEqual({});
    // Stored under SESSION_DATA_DIR/steward-board-sync/<session> without touching artifacts.
    expect(existsSync(artifacts)).toBe(false);
    expect(existsSync(join(data, 'steward-board-sync', 'target-session', '.botmux-steward-board-sync.json'))).toBe(true);
  });

  it('rejects failed, interrupted, background, and non-shell PostToolUse payloads across CLIs', () => {
    expect(stewardBoardHookSignals({
      hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path: '/etc/hosts' },
    }, 'oc_work', 'oc_steward')).toEqual({ flags: {}, targets: [] });
    expect(stewardBoardHookSignals({
      hook_event_name: 'PostToolUse', tool_name: 'Bash',
      tool_input: { command: 'botmux dispatch --into om_current', run_in_background: true },
    }, 'oc_work', 'oc_steward')).toEqual({ flags: {}, targets: [] });
    expect(stewardBoardHookSignals({
      hook_event_name: 'PostToolUse', tool_name: 'Bash',
      tool_input: { command: 'botmux dispatch --into om_current' },
      tool_response: { stdout: '', stderr: '', interrupted: true },
    }, 'oc_work', 'oc_steward')).toEqual({ flags: {}, targets: [] });
    // Codex string non-zero exit headers must be treated as failed.
    for (const tool_response of ['Process exited with code 1\nerr', 'Exit code: 2\nOutput:\nfailed']) {
      expect(stewardBoardHookSignals({
        hook_event_name: 'PostToolUse', tool_name: 'Bash',
        tool_input: { command: 'botmux dispatch --into om_current' },
        tool_response,
      }, 'oc_work', 'oc_steward')).toEqual({ flags: {}, targets: [] });
    }
    // Exit code 0 string is accepted.
    expect(stewardBoardHookSignals({
      hook_event_name: 'PostToolUse', tool_name: 'Bash',
      tool_input: { command: 'botmux dispatch --into om_current' },
      tool_response: 'Exit code: 0\nOutput:\nok',
    }, 'oc_work', 'oc_steward').targets).toEqual([{ chatId: 'oc_work', rootMessageId: 'om_current' }]);
    // Cursor BackgroundShell and non-zero exitCode in JSON-encoded tool_output are rejected.
    expect(stewardBoardHookSignals({
      hook_event_name: 'postToolUse', tool_name: 'Shell',
      tool_input: { command: 'botmux dispatch --into om_current', cwd: root },
      tool_output: JSON.stringify({ shell_id: 'bg_1', pid: 1234 }),
    }, 'oc_work', 'oc_steward')).toEqual({ flags: {}, targets: [] });
    expect(stewardBoardHookSignals({
      hook_event_name: 'postToolUse', tool_name: 'Shell',
      tool_input: { command: 'botmux dispatch --into om_current', cwd: root },
      tool_output: JSON.stringify({ output: 'failed', exitCode: 1 }),
    }, 'oc_work', 'oc_steward')).toEqual({ flags: {}, targets: [] });
    // Cursor afterShellExecution fallback parses command cleanly.
    expect(stewardBoardHookSignals({
      hook_event_name: 'afterShellExecution',
      command: 'botmux dispatch --into om_current',
      output: 'ok',
    }, 'oc_work', 'oc_steward').targets).toEqual([{ chatId: 'oc_work', rootMessageId: 'om_current' }]);
  });

  it('supports Codex PostToolUse + Stop block continuation and skips subagent stops', async () => {
    const item = bind();
    await runStewardBoardSyncHook({
      hook_event_name: 'PostToolUse',
      session_id: 'thr_123',
      turn_id: 'codex_turn_1',
      cwd: root,
      tool_name: 'Bash',
      tool_input: { command: 'lark-cli task +complete --task x' },
      tool_response: 'Exit code: 0\nOutput:\ndone',
    }, env, { syncTarget: sync, cliId: 'codex' });
    // Subagent stop (agent_id !== session_id) must be ignored.
    expect(await runStewardBoardSyncHook({
      hook_event_name: 'Stop',
      session_id: 'thr_123',
      agent_id: 'sub_456',
      stop_hook_active: false,
    }, env, { syncTarget: sync, cliId: 'codex' })).toEqual({});
    const blocked = await runStewardBoardSyncHook({
      hook_event_name: 'Stop',
      session_id: 'thr_123',
      stop_hook_active: false,
    }, env, { syncTarget: sync, cliId: 'codex' });
    expect(blocked.decision).toBe('block');
    expect(blocked.reason).toContain(`#${item.seq}`);
  });

  it('supports Cursor postToolUse (Shell) and stop followup_message with status/loop_count gates', async () => {
    const item = bind();
    await runStewardBoardSyncHook({
      hook_event_name: 'postToolUse',
      conversation_id: '550e8400-e29b-41d4-a716-446655440000',
      generation_id: 'gen-1',
      tool_name: 'Shell',
      tool_input: { command: 'lark-cli docs +update --doc x', cwd: root },
      tool_output: JSON.stringify({ output: 'ok', exitCode: 0 }),
    }, env, { syncTarget: sync, cliId: 'cursor' });
    // Aborted/error/loop_count > 0 must NOT emit followup_message.
    expect(await runStewardBoardSyncHook({
      hook_event_name: 'stop',
      conversation_id: '550e8400-e29b-41d4-a716-446655440000',
      status: 'aborted',
      loop_count: 0,
    }, env, { syncTarget: sync, cliId: 'cursor' })).toEqual({});
    expect(await runStewardBoardSyncHook({
      hook_event_name: 'stop',
      conversation_id: '550e8400-e29b-41d4-a716-446655440000',
      status: 'completed',
      loop_count: 1,
    }, env, { syncTarget: sync, cliId: 'cursor' })).toEqual({});
    const followup = await runStewardBoardSyncHook({
      hook_event_name: 'stop',
      conversation_id: '550e8400-e29b-41d4-a716-446655440000',
      status: 'completed',
      loop_count: 0,
    }, env, { syncTarget: sync, cliId: 'cursor' });
    expect(followup.decision).toBeUndefined();
    expect(followup.followup_message).toContain(`#${item.seq}`);
    expect(await runStewardBoardSyncHook({
      hook_event_name: 'stop',
      conversation_id: '550e8400-e29b-41d4-a716-446655440000',
      status: 'completed',
      loop_count: 0,
    }, env, { syncTarget: sync, cliId: 'cursor' })).toEqual({});
  });

  it('supports Grok PostToolUse (run_terminal_command) and Stop block while skipping session teardown stops', async () => {
    const item = bind();
    // Non-zero exit_code from Grok toolResult is ignored.
    await runStewardBoardSyncHook({
      hookEventName: 'post_tool_use',
      hook_event_name: 'PostToolUse',
      sessionId: 'grok-sess-1',
      cwd: root,
      toolName: 'run_terminal_command',
      toolInput: { command: 'lark-cli docs +update --doc x' },
      toolResult: { type: 'Bash', exit_code: 1 },
    }, env, { syncTarget: sync, cliId: 'grok' });
    expect(await runStewardBoardSyncHook({
      hookEventName: 'stop',
      hook_event_name: 'Stop',
      sessionId: 'grok-sess-1',
      stopHookActive: false,
      reason: 'end_turn',
    }, env, { syncTarget: sync, cliId: 'grok' })).toEqual({});

    // Successful run_terminal_command drives Stop block on reason='end_turn', but NOT on 'shutdown'/'channel_closed'.
    await runStewardBoardSyncHook({
      hookEventName: 'post_tool_use',
      hook_event_name: 'PostToolUse',
      sessionId: 'grok-sess-1',
      cwd: root,
      toolName: 'run_terminal_command',
      toolInput: { command: 'lark-cli docs +update --doc x' },
      toolResult: { type: 'Bash', exit_code: 0 },
    }, env, { syncTarget: sync, cliId: 'grok' });
    for (const reason of ['channel_closed', 'shutdown']) {
      expect(await runStewardBoardSyncHook({
        hookEventName: 'stop',
        hook_event_name: 'Stop',
        sessionId: 'grok-sess-1',
        stopHookActive: false,
        reason,
      }, env, { syncTarget: sync, cliId: 'grok' })).toEqual({});
    }
    expect(await runStewardBoardSyncHook({
      hookEventName: 'stop',
      hook_event_name: 'Stop',
      sessionId: 'grok-sess-1',
      stopHookActive: true,
      reason: 'end_turn',
    }, env, { syncTarget: sync, cliId: 'grok' })).toEqual({});
    const blocked = await runStewardBoardSyncHook({
      hookEventName: 'stop',
      hook_event_name: 'Stop',
      sessionId: 'grok-sess-1',
      stopHookActive: false,
      reason: 'end_turn',
    }, env, { syncTarget: sync, cliId: 'grok' });
    expect(blocked.decision).toBe('block');
    expect(blocked.reason).toContain(`#${item.seq}`);
  });
});
