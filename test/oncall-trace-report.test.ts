import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { __testOnly_resetBotRegistry, registerBot, loadBotConfigs } from '../src/bot-registry.js';
import { ensureSessionOncallTraceDir, recordOncallTraceClosed, shouldResolveGroupChatNameForTrace } from '../src/services/oncall-trace.js';
import { recordTraceOrigin, traceReportRequest, type TraceReportContext, type Signal } from '../src/services/oncall-trace-report.js';
import { canRememberOncallOrigin, oncallReportHint, resolveOncallReference, stageOncallOrigin, flushOncallOrigin } from '../src/im/lark/oncall-trace-origin.js';
import { readOncallTraces, expireOncallTraces } from '../src/services/oncall-trace-view.js';
import { collectImprovementEvidence } from '../src/services/oncall-improvement/collector.js';
import { IMPROVEMENT_ANALYZER_INPUT_LIMIT, REVIEW_ENVELOPE_BYTES, improvementEvidenceJson } from '../src/services/oncall-improvement/input-budget.js';
import { ProtectedResultStore } from '../src/services/protected-result-store.js';
import { oncallReportCommand } from '../src/cli/oncall-report.js';
import type { Session } from '../src/types.js';
import type { DaemonSession } from '../src/core/types.js';
import { spawnTsScript } from './helpers/ts-runner.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { productionFunction } from './helpers/codex-async-answer-function-harness.js';

let dir: string;
let ctx: TraceReportContext;
let path: string;
const trigger: Signal = { messageId: 'om_reply', type: 'text', text: '帮忙看看', kind: 'trigger' };
const alert: Signal = { messageId: 'om_alert', type: 'interactive', text: '订单创建失败率升至 35%，region=west', kind: 'root' };
const report = {
  signal: '西区新建订单接口大量失败',
  finding: '西区网关连接池耗尽',
  quote: '订单创建失败率升至 35%',
  notes: '14:02 网关日志有连接池超时，检查西区连接池等待队列和超时样本。',
};
const origin = () => traceReportRequest(ctx, { operation: 'origin' });
async function setup() {
  await recordTraceOrigin(ctx, [trigger, alert], vi.fn());
  return (await origin())!.revision;
}

beforeEach(() => {
  __testOnly_resetBotRegistry();
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'oncall-report-')));
  const traceDir = join(dir, 'archives');
  const workingDir = join(dir, 'work');
  mkdirSync(traceDir);
  mkdirSync(workingDir);
  const config = join(dir, 'bots.json');
  writeFileSync(config, JSON.stringify([{ larkAppId: 'cli_report', larkAppSecret: 'fixture', cliId: 'codex',
    defaultOncall: { enabled: true, workingDir, traceDir }, oncallChats: [{ chatId: 'oc_trace', workingDir }] }]));
  vi.stubEnv('BOTS_CONFIG', config);
  vi.stubEnv('SESSION_DATA_DIR', join(dir, 'sessions'));
  const [bot] = loadBotConfigs();
  registerBot(bot);
  const session = { sessionId: 'case-0001', chatId: 'oc_trace', larkAppId: bot.larkAppId, chatType: 'group',
    status: 'active', scope: 'thread', rootMessageId: 'om_alert', cliId: 'codex', title: 'fixture',
    createdAt: '2026-11-01T00:00:00Z', workingDir } as Session;
  ctx = { bot, session, protection: new ProtectedResultStore(dir) };
  path = ensureSessionOncallTraceDir(ctx)!;
  session.oncallTraceDir = path;
  session.oncallTraceRoot = dirname(dirname(path));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  __testOnly_resetBotRegistry();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it('captures the Feishu input before any completed turn, even without an AI report', async () => {
  const ds = { session: ctx.session as Session, larkAppId: ctx.bot.larkAppId };
  const event = { sender: { sender_id: {}, sender_type: 'user' }, message: { message_type: 'text', chat_id: 'oc_trace',
    chat_type: 'group', message_id: 'om_trigger', create_time: '1796800000000', content: JSON.stringify({ text: '故障详情 token=secret-value' }) } };
  ctx.session.oncallTraceDir = undefined;
  stageOncallOrigin(ds, ctx, event, { ...event, message: { ...event.message, message_id: 'om_seed', content: '{"text":"原告警内容"}' } });
  ctx.session.oncallTraceDir = path;
  flushOncallOrigin(ds, ctx);
  const captured = await origin();
  expect(captured?.origin).toMatchObject([{ kind: 'trigger', messageId: 'om_trigger', text: expect.stringContaining('故障详情') },
    { kind: 'forward', text: '原告警内容' }]);
  expect(JSON.stringify(captured)).not.toContain('secret-value');
  await setup();
  expect((await origin())?.origin).toEqual(captured?.origin);
  for (const cliId of ['claude-code', 'codex'] as const) {
    expect(oncallReportHint({ ...ctx.bot, cliId }, 'oc_trace', 'group')).toBeTruthy();
    expect(oncallReportHint({ ...ctx.bot, cliId, promptInjection: 'none' }, 'oc_trace', 'group')).toBe('');
  }
  expect(oncallReportHint(ctx.bot, 'oc_trace', 'p2p')).toBe('');
  expect(oncallReportHint(ctx.bot, 'oc_other', 'group')).toBe('');
});

it('stages and persists origin.json for p2p via daemon rememberOncallOrigin while keeping exclusions and skipping Oncall hints in all_chats', async () => {
  const dmBot = {
    ...ctx.bot,
    defaultOncall: {
      enabled: false,
      workingDir: ctx.bot.defaultOncall!.workingDir,
      since: 1,
      traceDir: ctx.bot.defaultOncall!.traceDir,
      traceScope: 'all_chats' as const,
      traceIncludePrivate: true,
      traceGroupNameRegex: '告警',
    },
  };
  const rememberOncallOrigin = productionFunction('src/daemon.ts', 'rememberOncallOrigin', {
    canRememberOncallOrigin,
    getBot: () => ({ config: dmBot }),
    stageOncallOrigin,
    ProtectedResultStore,
    config: { session: { dataDir: dir } },
  });
  const resolveGroupChatNameForOncallTrace = productionFunction('src/daemon.ts', 'resolveGroupChatNameForOncallTrace', {
    shouldResolveGroupChatNameForTrace,
    getBot: () => ({ config: { ...dmBot, defaultOncall: { ...dmBot.defaultOncall, traceScope: 'group_regex', traceGroupNameRegex: '^ops' } } }),
    getChatNameAndMode: async (_appId: string, chatId: string) => ({ name: chatId === 'oc_ops_cold' ? 'ops-cold' : 'casual' }),
    NATIVE_TITLE_CHAT_NAME_TIMEOUT_MS: 500,
  });

  // Cold lookup works when only traceScope='group_regex' is set (no legacy traceGroupNameRegexEnabled).
  expect(await resolveGroupChatNameForOncallTrace(dmBot.larkAppId, 'oc_ops_cold', 'group')).toBe('ops-cold');
  expect(await resolveGroupChatNameForOncallTrace(dmBot.larkAppId, 'oc_dm_1', 'p2p')).toBeUndefined();

  // Ordinary unbound group under all_chats (even when stale regex matches) gets no Oncall prompt hint; p2p gets none.
  expect(oncallReportHint(dmBot, 'oc_casual_alert', 'group', false, '服务告警')).toBe('');
  expect(oncallReportHint(dmBot, 'oc_dm_1', 'p2p')).toBe('');
  // Bound Oncall group still gets the hint when defaultOncall.enabled is true.
  expect(oncallReportHint({ ...dmBot, defaultOncall: { ...dmBot.defaultOncall, enabled: true } }, 'oc_trace', 'group')).toBeTruthy();

  const makeDm = (sessionId: string, overrides?: Partial<Session>) => {
    const session = {
      sessionId, chatId: 'oc_dm_1', larkAppId: dmBot.larkAppId, chatType: 'p2p',
      status: 'active', scope: 'chat', rootMessageId: 'om_dm_trigger', cliId: 'codex', title: 'dm',
      createdAt: '2026-11-01T00:00:00Z', workingDir: ctx.bot.defaultOncall!.workingDir, ...overrides,
    } as Session;
    const ds = { session, chatType: 'p2p' as const, larkAppId: dmBot.larkAppId };
    const event = {
      sender: { sender_id: {}, sender_type: 'user' },
      message: { message_type: 'text', chat_id: 'oc_dm_1', chat_type: 'p2p', message_id: 'om_dm_trigger', create_time: '1796800000000', content: JSON.stringify({ text: '私聊问题详情' }) },
    };
    return { session, ds, event };
  };

  // Admitted p2p inbound message is staged by rememberOncallOrigin and flushed to origin.json once trace dir exists.
  const admitted = makeDm('dm-admitted-1');
  rememberOncallOrigin(admitted.ds, admitted.event, {});
  const dmCtx: TraceReportContext = { bot: dmBot, session: admitted.session, protection: new ProtectedResultStore(dir) };
  const dmDir = ensureSessionOncallTraceDir(dmCtx)!;
  expect(dmDir).toBeDefined();
  admitted.session.oncallTraceDir = dmDir;
  admitted.session.oncallTraceRoot = dirname(dirname(dmDir));
  flushOncallOrigin(admitted.ds, dmCtx);
  const res = await traceReportRequest(dmCtx, { operation: 'origin' });
  expect(res).toMatchObject({ ok: true, origin: [{ kind: 'trigger', messageId: 'om_dm_trigger', text: '私聊问题详情' }] });

  // Existing exclusions remain blocked for p2p.
  for (const [label, routingCtx, sessionOverrides] of [
    ['crossChat', { crossChatThreadFollowUp: true }, {}],
    ['proposal', { completionProposalContinuation: true }, {}],
    ['privateIntake', { oncallPrivateIntake: true }, {}],
    ['protected', {}, { protectedResults: true }],
  ] as const) {
    const blocked = makeDm(`${label.slice(0, 6)}dm-1`, sessionOverrides);
    rememberOncallOrigin(blocked.ds, blocked.event, routingCtx);
    const bCtx: TraceReportContext = { bot: dmBot, session: blocked.session, protection: new ProtectedResultStore(dir) };
    const bDir = ensureSessionOncallTraceDir(bCtx);
    if (!bDir) {
      expect(label).toBe('protected');
      continue;
    }
    expect(bDir, label).toBeDefined();
    blocked.session.oncallTraceDir = bDir;
    blocked.session.oncallTraceRoot = dirname(dirname(bDir));
    flushOncallOrigin(blocked.ds, bCtx);
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(existsSync(join(bDir, 'origin.json')), label).toBe(false);
  }
});

it('fetches only matching, non-recalled messages from the same chat and preserves card content', async () => {
  const item = { chat_id: 'oc_trace', message_id: 'om_alert', msg_type: 'interactive', body: {
    content: JSON.stringify({ elements: [{ tag: 'markdown', content: alert.text }] }),
  } };
  const resolve = (patch: object) => resolveOncallReference('cli_report', 'oc_trace', alert,
    async () => ({ items: [{ ...item, ...patch }] }));
  expect((await resolve({}))?.text).toContain('35%');
  for (const patch of [{ chat_id: 'oc_other' }, { message_id: 'om_other' }, { deleted: true }, { recalled: true }])
    expect(await resolve(patch)).toBeUndefined();
});

it('retains the trigger during lookup, rejects stale reports and keeps missing references explicit', async () => {
  let release!: (s: Signal) => void;
  const pending = new Promise<Signal>(resolve => { release = resolve; });
  const writing = recordTraceOrigin(ctx, [trigger, { kind: 'root', messageId: alert.messageId }, { kind: 'parent', messageId: 'om_missing' }],
    async ref => { if (ref.kind === 'parent') throw new Error('deleted'); return pending; });
  const reading = origin();
  await vi.waitFor(() => expect(existsSync(join(path, 'origin.json'))).toBe(true));
  expect(readFileSync(join(path, 'origin.json'), 'utf8')).toContain('帮忙看看');
  release(alert);
  await writing;
  const first = await reading;
  expect(first?.origin).toMatchObject([trigger, alert, { messageId: 'om_missing' }]);
  expect(await traceReportRequest(ctx, { operation: 'report', revision: first?.revision,
    report: { ...report, quote: "不存在的告警" } })).toMatchObject({ ok: false });
});

it('rejects invalid initial reports and competing updates from the same revision', async () => {
  const revision = await setup();
  const send = (value: object, rev = revision) => traceReportRequest(ctx, { operation: 'report', report: value, revision: rev });
  for (const bad of [{ ...report, quote: 'invented error' }, { signal: '  ' }, { notes: 'missing signal' }, { finding: report.finding }])
    expect(await send(bad)).toMatchObject({ ok: false });
  expect(existsSync(join(path, 'summary.json'))).toBe(false);
  const first = { signal: report.signal, quote: report.quote };
  expect(await send(first)).toMatchObject({ ok: true });
  const source = await origin();
  expect(source?.summary).toEqual(first);
  const edits = [{ finding: report.finding }, { finding: '订单数据库连接超时' }];
  const results = await Promise.all(edits.map(edit => send(edit, source?.revision)));
  expect(results.filter(result => result?.ok)).toHaveLength(1);
  expect(results).toContainEqual({ ok: false, error: 'stale_origin' });
  const winner = edits[results.findIndex(result => result?.ok)];
  expect(await origin()).toMatchObject({ origin: [trigger, alert], summary: { ...first, ...winner } });
});

it('reads a legacy problem archive and preserves it when a signal and finding are added', async () => {
  await setup();
  const legacy = { problem: '下单超时，怀疑数据库连接异常', quote: report.quote, notes: report.notes };
  writeFileSync(join(path, 'summary.json'), JSON.stringify({
    schemaVersion: 1, kind: 'summary.json', larkAppId: ctx.bot.larkAppId,
    sessionId: ctx.session.sessionId, chatId: ctx.session.chatId, at: '2026-11-01T00:01:00Z', value: legacy,
  }));
  const row = ctx.session as Session;
  const list = () => readOncallTraces(ctx.bot, [row], ctx.protection);
  const source = await origin();
  expect(source?.summary).toEqual(legacy);
  expect(await list()).toMatchObject({ rows: [{ problem: legacy.problem }] });
  const supported = { signal: report.signal, finding: report.finding };
  expect(await traceReportRequest(ctx, { operation: 'report', revision: source?.revision, report: supported })).toEqual({ ok: true });
  expect((await origin())?.summary).toEqual({ ...legacy, ...supported });
  const upgradedList = await list();
  expect(upgradedList).toMatchObject({ rows: [{ signal: report.signal }] });
  expect(JSON.stringify(upgradedList)).not.toContain(legacy.problem);
  expect(JSON.stringify(upgradedList)).not.toContain(report.finding);
});

it('suppresses protected traces and does not publish late replies after protection or close', async () => {
  await recordTraceOrigin(ctx, [trigger, { kind: 'root', messageId: alert.messageId }], async () => {
    ctx.session.protectedResults = true;
    return alert;
  });
  expect(await origin()).toBeUndefined();
  expect(readFileSync(join(path, 'origin.json'), 'utf8')).not.toContain('35%');
  const rows = [ctx.session as Session];
  expect(JSON.stringify(await readOncallTraces(ctx.bot, rows, ctx.protection))).not.toContain('帮忙');
  expect(await readOncallTraces(ctx.bot, rows, ctx.protection, ctx.session.sessionId)).toBeUndefined();
  ctx.session.protectedResults = false;
  const rev = (await origin())?.revision;
  ctx.session.status = 'closed';
  expect(await traceReportRequest(ctx, { operation: 'report', revision: rev, report })).toBeUndefined();
  expect(existsSync(join(path, 'summary.json'))).toBe(false);
});

it('projects a compact list, keeps sources in detail, and expires both with the archive', async () => {
  const revision = await setup();
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const send = async (body: Record<string,unknown>) => Response.json(await traceReportRequest(ctx, body));
  expect(await oncallReportCommand(['origin'], send)).toBe(0);
  expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({ revision });
  expect(await oncallReportCommand(['report', '--revision', revision!, ...Object.entries(report).flatMap(([k,v]) => ['--'+k,v])], send)).toBe(0);
  const row = ctx.session as Session;
  const list = await readOncallTraces(ctx.bot, [row], ctx.protection);
  expect(list).toMatchObject({ rows: [{ signal: report.signal }] });
  expect(JSON.stringify(list)).not.toContain(report.finding);
  expect(JSON.stringify(list)).not.toContain(report.notes);
  expect(await readOncallTraces(ctx.bot, [row], ctx.protection, row.sessionId)).toMatchObject({ summary: report, origin: [trigger, alert] });
  const closed = new Date('2026-11-03');
  await recordOncallTraceClosed({ ...ctx, reason: 'closed', now: closed });
  row.status = 'closed';
  row.closedAt = closed.toISOString();
  ctx.bot.defaultOncall!.traceRetentionDays = 7;
  await expireOncallTraces(ctx.bot, [row], () => row, closed.getTime() + 9 * 86400000);
  for (const name of ['origin.json', 'summary.json']) expect(existsSync(join(path, name))).toBe(false);
});

it('never overwrites an unrelated file or follows a symlink when saving a summary', async () => {
  const revision = await setup();
  const target = join(dir, 'unrelated');
  writeFileSync(target, 'untouched');
  symlinkSync(target, join(path, 'summary.json'));
  await expect(traceReportRequest(ctx, { operation: 'report', revision, report })).rejects.toThrow();
  expect(readFileSync(target, 'utf8')).toBe('untouched');
});

it('runs both real CLI commands against the authenticated session endpoint', async () => {
  const ipc = await import('../src/core/dashboard-ipc-server.js');
  const workers = await import('../src/core/worker-pool.js');
  const store = await import('../src/services/session-store.js');
  const session = ctx.session as Session;
  const app = ctx.bot.larkAppId;
  const capability = 'a12b'.repeat(16);
  const ds = { larkAppId: app, session, managedTurnOrigin: { capability, turnId: 'om_reply', dispatchAttempt: 1 } } as DaemonSession;
  vi.spyOn(workers, 'findActiveBySessionId').mockImplementation(sid => sid === session.sessionId ? ds : undefined);
  vi.spyOn(store, 'getSessionFresh').mockReturnValue(session);
  await setup();
  const home = join(dir, 'home');
  const secret = 'test-only-dashboard-secret'.repeat(2);
  mkdirSync(join(home, '.botmux'), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, '.botmux', '.dashboard-secret'), secret, { mode: 0o600 });
  seedPersistedSessionRows(dir, app, { [session.sessionId]: session });
  ipc.setIpcAuthSecret(secret);
  ipc.setLarkAppId(app);
  const handle = await ipc.startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
  try {
    const url = 'http://127.0.0.1:' + handle.port + '/api/sessions/' + session.sessionId + '/oncall-trace';
    const post = (token: string) => fetch(url, { method: 'POST', body: JSON.stringify({ operation: 'origin',
      originCapability: token, originTurnId: 'om_reply', originDispatchAttempt: 1 }) });
    expect((await post('bad')).status).toBe(403);
    expect(await (await post(capability)).json()).toMatchObject({ ok: true, origin: [trigger, alert] });
    const run = (args: string[]) => new Promise<string>((resolve, reject) => {
      const child = spawnTsScript('src/cli.ts', ['oncall', ...args], {
        env: { ...process.env, HOME: home, SESSION_DATA_DIR: dir, BOTMUX_LARK_APP_ID: app, BOTMUX_CHAT_ID: session.chatId,
          BOTMUX_SESSION_ID: session.sessionId, BOTMUX_DAEMON_IPC_PORT: String(handle.port),
          BOTMUX_SEND_RELAY: undefined, BOTMUX_ORIGIN_CHANNEL_ID: undefined },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '', err = '';
      child.stdout!.on('data', chunk => { out += chunk; });
      child.stderr!.on('data', chunk => { err += chunk; });
      child.once('error', reject);
      child.once('close', code => code === 0 ? resolve(out) : reject(new Error(err.slice(-600))));
    });
    const source = JSON.parse(await run(['origin']));
    expect(source.origin).toMatchObject([trigger, alert]);
    const originFile = join(path, 'origin.json');
    const original = readFileSync(originFile);
    const update = async (...flags: string[]) => {
      const current = await origin();
      await run(['report', '--revision', current!.revision!, ...flags]);
      return (await origin())?.summary;
    };
    expect(await update('--signal', report.signal)).toEqual({ signal: report.signal });

    expect(await update('--finding', '西区网关连接池排队', '--quote', report.quote))
      .toEqual({ signal: report.signal, finding: '西区网关连接池排队', quote: report.quote });

    expect(await update('--finding', report.finding))
      .toEqual({ signal: report.signal, finding: report.finding, quote: report.quote });

    expect(await update('--notes', report.notes)).toEqual(report);

    const problem = '旧客户端保存的调查结论';
    expect(await update('--problem', problem)).toEqual({ ...report, problem });

    expect(await update('--clear-finding')).toEqual({ signal: report.signal, quote: report.quote, notes: report.notes, problem });
    expect(JSON.parse(await run(['origin']))).toMatchObject({ origin: [trigger, alert] });
    expect(readFileSync(originFile)).toEqual(original);
  } finally {
    await handle.close();
    ipc.setIpcAuthSecret(null);
    ipc.setLarkAppId('');
  }
}, 90_000);

it('discards mismatched provider IDs', async () => {
  await recordTraceOrigin(ctx, [trigger, { kind: 'root', messageId: 'om_missing' }], async () => alert);
  expect((await origin())?.origin?.[1].text).toBeUndefined();
});

it('refuses stale enrichment after an external update', async () => {
  const file = join(path, 'origin.json');
  await recordTraceOrigin(ctx, [trigger, { kind: 'root', messageId: alert.messageId }], async () => {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    data.value[0].text = 'changed during lookup';
    writeFileSync(file, JSON.stringify(data));
    return alert;
  });
  expect((await origin())?.origin?.[0].text).toBe('changed during lookup');
});

it('rejects hard-linked reports and rechecks protection before returning list data', async () => {
  const row = ctx.session as Session;
  await traceReportRequest(ctx, { operation: 'report', revision: await setup(), report });
  const revision = (await origin())?.revision;
  const scan = readOncallTraces(ctx.bot, [row, { ...row, sessionId: 'another' }], ctx.protection);
  ctx.bot.protectedResults = true;
  expect(await scan).toMatchObject({ rows: [{ restricted: true }] });
  expect(await readOncallTraces(ctx.bot, [row], ctx.protection, row.sessionId)).toBeUndefined();
  ctx.bot.protectedResults = false;
  linkSync(join(path, 'summary.json'), join(dir, 'outside'));
  await expect(traceReportRequest(ctx, { operation: 'report', revision, report })).rejects.toThrow();
});

it('does not remove a replaced event file on expiry', async () => {
  const closed = new Date('2026-11-03');
  await recordOncallTraceClosed({ ...ctx, reason: 'closed', now: closed });
  const row = { ...ctx.session, status: 'closed', closedAt: closed.toISOString() } as Session;
  ctx.bot.defaultOncall!.traceRetentionDays = 7;
  const events = join(path, 'events.jsonl');
  writeFileSync(events, 'unrelated');
  await expireOncallTraces(ctx.bot, [row], () => row, closed.getTime() + 9 * 86400000);
  expect(readFileSync(events, 'utf8')).toBe('unrelated');
});

it('applies bot-specific prompts across dispatch, follow-ups and CLI guidance, survives reload and resets without changing the archive', async () => {
  const store = await import('../src/services/oncall-store.js');
  const app = ctx.bot.larkAppId;
  const before = store.getOncallTracePrompts(app);
  const settings = { ...ctx.bot.defaultOncall };
  const revision = await setup();
  const custom = { initial: '先读这次输入', followUp: '发现新证据后核对', guidance: '保留有用的请求标识' };
  const changed = await store.setOncallTracePrompts(app, custom, before.revision, () => true);
  expect(oncallReportHint(ctx.bot, 'oc_trace', 'group').trim()).toBe(custom.initial);
  expect(oncallReportHint(ctx.bot, 'oc_trace', 'group', true).trim()).toBe(custom.followUp);
  expect(oncallReportHint(ctx.bot, 'oc_other', 'group')).toBe('');
  expect(oncallReportHint({ ...ctx.bot, protectedResults: true }, 'oc_trace', 'group')).toBe('');
  expect(oncallReportHint({ ...ctx.bot, promptInjection: 'none' }, 'oc_trace', 'group')).toBe('');
  expect((await origin())?.guidance).toContain(custom.guidance);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  await oncallReportCommand(['origin'], async () => Response.json(await origin()));
  expect(JSON.parse(log.mock.calls[0][0]).guidance).toContain(custom.guidance);
  expect(loadBotConfigs()[0].oncallTracePrompts).toEqual(custom);
  expect(ctx.bot.defaultOncall).toEqual(settings);
  await expect(store.setOncallTracePrompts(app, before.prompts, before.revision, () => true)).rejects.toThrow('configuration_changed');
  expect(store.getOncallTracePrompts(app).prompts).toEqual(custom);
  const reset = await store.setOncallTracePrompts(app, changed.defaults, changed.revision, () => true);
  expect(reset.prompts).toEqual(before.prompts);
  expect(loadBotConfigs()[0].oncallTracePrompts).toBeUndefined();
  expect((await origin())?.revision).toBe(revision);
  expect((await origin())?.guidance).not.toContain(custom.guidance);
});

it('does not commit invalid prompts or a write that loses its owner before commit', async () => {
  const store = await import('../src/services/oncall-store.js');
  const app = ctx.bot.larkAppId;
  const { prompts, revision } = store.getOncallTracePrompts(app);
  const save = (values: unknown, current = () => true) => store.setOncallTracePrompts(app, values, revision, current);
  for (const bad of [null, {}, { ...prompts, initial: ' ' }, { ...prompts, guidance: 'x'.repeat(3000) }, { ...prompts, followUp: 123 }])
    await expect(save(bad)).rejects.toThrow('invalid_trace_prompts');
  let check = 0;
  await expect(save({ ...prompts, initial: 'never publish' }, () => ++check === 1)).rejects.toThrow('owner_required');
  expect(loadBotConfigs()[0].oncallTracePrompts).toBeUndefined();
  expect(ctx.bot.oncallTracePrompts).toBeUndefined();
});

it('limits review background to admitted archived signals and findings, excluding protected results', async () => {
  await traceReportRequest(ctx, { operation: 'report', revision: await setup(), report });
  const session = ctx.session as Session;
  const closed = new Date('2026-11-03');
  const to = closed.getTime();
  const collect = async (protectedResult = false, include = true) => {
    const result = await collectImprovementEvidence({
      appId: ctx.bot.larkAppId, groups: [session.chatId], sessions: [session], owner: 'ou_fixture',
      from: to - 1000, to, traceBot: include ? ctx.bot : undefined, signal: new AbortController().signal,
      protection: { sessionHasProtection: () => protectedResult, redactMessage: vi.fn() },
      read: async () => ({ code: 0, data: { items: [], has_more: false } }),
      conversation: () => ({ status: 'ok', sessionId: session.sessionId, cliId: 'codex', offset: 0, limit: 100, total: 1,
        messages: [{ id: 'turn', role: 'user', turnAtMs: to, turnIndex: 0, text: 'Investigate' }], hasMore: false }),
    });
    return result.evidence.filter(item => item.context).map(item => JSON.parse(item.text));
  };
  expect(await collect()).toEqual([]);
  await recordOncallTraceClosed({ ...ctx, reason: 'closed', now: closed });
  expect(await collect()).toEqual([{ signal: report.signal, finding: report.finding }]);
  expect(await collect(true)).toEqual([]);
  expect(await collect(false, false)).toEqual([]);
  session.larkAppId = 'cli_other';
  expect(await collect()).toEqual([]);
});

it('omits an archived summary when group anchors displace all its session evidence', async () => {
  await traceReportRequest(ctx, { operation: 'report', revision: await setup(), report });
  const session = ctx.session as Session;
  const closed = new Date('2026-11-03');
  const to = closed.getTime();
  await recordOncallTraceClosed({ ...ctx, reason: 'closed', now: closed });

  const anchor = 'a'.repeat(1_200);
  const filler = 'f'.repeat(1_200);
  const charge = (source: 'oncall' | 'session', text: string) =>
    Buffer.byteLength(improvementEvidenceJson({ id: 'x'.repeat(24), source, text, at: to })) + 1;
  const budget = IMPROVEMENT_ANALYZER_INPUT_LIMIT - REVIEW_ENVELOPE_BYTES + 1;
  // After the anchor and filler, a short summary fits in 400 bytes but
  // the 1,000-character turn from its session does not.
  const fillerBudget = budget - charge('oncall', anchor) - 400;
  const count = Math.ceil(fillerBudget / charge('session', filler));
  const fillerBytes = fillerBudget - count * charge('session', '');
  const fillerText = Array.from({ length: count }, (_, index) => 'f'.repeat(Math.floor((fillerBytes + index) / count)));
  const fillSessions = Array.from({ length: Math.ceil(count / 100) }, (_, index) => ({
    ...session, sessionId: `fill-${index}`, lastMessageAt: closed.toISOString(), oncallTraceDir: undefined, scope: 'chat' as const,
  }));
  const { evidence, coverage } = await collectImprovementEvidence({
    appId: ctx.bot.larkAppId, groups: [session.chatId], sessions: [...fillSessions, session], owner: 'ou_fixture',
    from: to - 1000, to, traceBot: ctx.bot, signal: new AbortController().signal,
    protection: { sessionHasProtection: () => false, redactMessage: item => item },
    read: async resource => ({ code: 0, data: { items: resource === 'messages' ? [{
      message_id: 'om_feedback', msg_type: 'text', create_time: String(to - 500), body: { content: JSON.stringify({ text: anchor }) },
    }] : [], has_more: false } }),
    conversation: current => {
      const index = fillSessions.indexOf(current);
      const texts = index === -1 ? ['s'.repeat(1_000)] : fillerText.slice(index * 100, (index + 1) * 100);
      return { status: 'ok', sessionId: current.sessionId, cliId: 'codex', offset: 0, limit: 100, total: texts.length, hasMore: false,
        messages: texts.map((text, index) => ({ id: `turn-${index}`, role: 'user', turnAtMs: to - 100, turnIndex: index, text })) };
    },
  });

  expect(coverage.truncated).toBe(true);
  expect(evidence).toContainEqual(expect.objectContaining({ chatId: session.chatId, text: anchor }));
  expect(evidence.filter(item => item.sessionId === session.sessionId)).toEqual([]);
});
