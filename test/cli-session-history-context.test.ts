import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { readProcessStartIdentity } from '../src/core/session-marker.js';
import { privateGuidance, type GuidanceIo } from '../src/services/private-guidance.js';
import type { Session } from '../src/types.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { spawnSyncTsScript } from './helpers/ts-runner.js';

const fixture = fileURLToPath(new URL('./fixtures/send-reply-card-capture.ts', import.meta.url));
const buildQuestion = '这次故障要重新构建吗？';
const operatorDecision = '先别重跑，用已有的 #103 产物。内部复盘代号仅在后台留档。';
const environmentUpdate = '测试环境已经恢复。';
const operatorFollowUp = '后台确认：先跑已有产物的冒烟测试。';
const groupFollowUp = '那下一步呢？';
const start = Date.parse('2026-11-22T10:00:00+08:00');

function feishuMessage(id: string, step: number, content: string) {
  return { message_id: `om_${id}`, root_id: 'om_original', chat_id: 'oc_main',
    create_time: String(start + step), msg_type: 'text', body: { content: JSON.stringify({ text: content }) },
    sender: { id: 'ou_group_member', sender_type: 'user' } };
}

/**
 * The fixture child must not inherit the reviewer's own botmux session / hosted
 * relay markers (e.g. BOTMUX_LARK_HOSTED=1 without a relay, BOTMUX_SEND_RELAY,
 * BOTMUX_HOST_RELAY_AUTHORIZED). Those reroute `history` before the behavior
 * under test and produce environment-dependent false reds. Keep the runtime base
 * env, strip every botmux identity/transport variable, then re-add only what the
 * test explicitly sets.
 */
function hermeticEnv(overrides: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key === 'BOTMUX' || key.startsWith('BOTMUX_') || key === 'SESSION_DATA_DIR') delete env[key];
  }
  return { ...env, ...overrides };
}

function historyChildEnv(root: string, dataDir: string, bots: string, sessionId: string, appId: string, containers: unknown) {
  return hermeticEnv({ HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: bots,
    BOTMUX_SESSION_ID: sessionId, BOTMUX_LARK_APP_ID: appId, BOTMUX_TEST_CAPTURE_HTTP: '1',
    BOTMUX_TEST_THREAD_ID: 'omt_original', BOTMUX_TEST_HISTORY_CONTAINERS: JSON.stringify(containers) });
}

it.each(['chat', 'thread'] as const)('recovers alternating Feishu and Dashboard turns on demand in %s scope', async (scope) => {
  const root = mkdtempSync(join(tmpdir(), 'botmux-session-history-'));
  const dataDir = join(root, 'data');
  const markerDir = join(dataDir, '.botmux-cli-pids');
  const markerPath = join(markerDir, String(process.pid));
  const bots = join(root, 'bots.json');
  const appId = 'cli_test';
  const sessionId = 'history_context';
  const session = { sessionId, larkAppId: appId, status: 'active', cliId: 'codex-app', scope, chatType: 'group',
    chatId: 'oc_main', rootMessageId: 'om_original', workingDir: root, dutyPrivateTranscript: true } as Session;
  const other = { ...session, sessionId: 'other_session', scope: 'chat' as const, chatId: 'oc_other' };
  const turnId = 'om_follow_up';
  const fakeNow = vi.spyOn(Date, 'now');
  async function append(target: Session, step: number, text: string, answer?: string, attachments?: unknown[]) {
    fakeNow.mockReturnValue(start + step);
    const io: GuidanceIo = {
      context: async () => ({ question: buildQuestion }), conversation: async () => [],
      generate: async () => {
        if (answer === undefined) throw new Error('not dispatched');
        return { answer, draft: '未发布的草稿' };
      },
      publish: async () => { throw new Error('history must not invoke publication'); },
    };
    const state = await privateGuidance(dataDir, target, { op: 'open' }, io);
    await privateGuidance(dataDir, target, { op: 'append', text, revision: state.revision, attachments }, io);
    await vi.waitFor(async () => {
      expect((await privateGuidance(dataDir, target, { op: 'open' }, io)).busy).toBe(false);
    });
  }

  try {
    mkdirSync(markerDir, { recursive: true });
    writeFileSync(bots, JSON.stringify([{ larkAppId: appId, larkAppSecret: 'fixture', cliId: session.cliId }]));
    seedPersistedSessionRows(dataDir, appId, { [sessionId]: session, [other.sessionId]: other });
    await append(session, 10, operatorDecision, '已记录使用现有产物 #103。', [
      { name: 'sample.log', mimeType: 'text/plain', dataBase64: Buffer.from('fixture log bytes').toString('base64') },
    ]);
    await append(session, 30, operatorFollowUp, '已记录先跑冒烟测试。');
    await append(session, 35, '这个后台输入派发失败');
    await append(other, 15, '另一个会话的后台补充', '另一个会话的后台答复');
    fakeNow.mockRestore();

    const rows = [feishuMessage('follow_up', 40, groupFollowUp), feishuMessage('updated', 20, environmentUpdate),
      feishuMessage('original', 0, buildQuestion)];
    const containers = {
      'chat:oc_main': rows,
      'thread:omt_original': rows,
      'chat:oc_other': [feishuMessage('other', 0, '另一个群的飞书消息')],
    };
    const procStart = readProcessStartIdentity(process.pid);
    expect(procStart).toBeTruthy();
    writeFileSync(markerPath, JSON.stringify({ sessionId, turnId, procStart }));

    function history(...args: string[]) {
      const result = spawnSyncTsScript(fixture, ['history', ...args], {
        cwd: process.cwd(), encoding: 'utf8', timeout: 15_000,
        env: historyChildEnv(root, dataDir, bots, sessionId, appId, containers),
      });
      expect(result.status, result.stderr).toBe(0);
      const output = String(result.stdout);
      const calls = output.split('\n').filter(line => line.startsWith('CAPTURE_HTTP='))
        .map(line => JSON.parse(line.slice('CAPTURE_HTTP='.length)));
      expect(calls.filter(call => call.type === 'message').map(call => call.method)).not.toContain('POST');
      expect(output).not.toContain('CAPTURE_REPLY=');
      return JSON.parse(output.split('\n').filter(line => !line.startsWith('CAPTURE_HTTP=')).join('\n'));
    }

    const combined = history();
    expect(combined.scope).toBe(scope);
    expect(combined.messages.map(({ source, content }: { source: string; content: string }) => [source, content])).toEqual([
      ['feishu', buildQuestion], ['dashboard', operatorDecision], ['dashboard', '已记录使用现有产物 #103。'],
      ['feishu', environmentUpdate], ['dashboard', operatorFollowUp], ['dashboard', '已记录先跑冒烟测试。'],
      ['feishu', groupFollowUp],
    ]);
    expect(combined.messages[1]).toMatchObject({ role: 'user', visibility: 'private', attachments: [{ name: 'sample.log' }] });
    expect(JSON.stringify(combined)).not.toContain('未发布的草稿');
    expect(JSON.stringify(combined)).not.toContain('fixture log bytes');
    expect(history('--limit', '2').messages.map(({ content }: { content: string }) => content)).toEqual([
      '已记录先跑冒烟测试。', groupFollowUp,
    ]);
    const indexed = history('--view', 'index', '--query', 'sample.log');
    expect(indexed.messages).toEqual([
      expect.objectContaining({ source: 'dashboard', preview: operatorDecision, resourceCount: 1 }),
    ]);
    // P3: pin the source distinction to the Dashboard clause itself, not the
    // whole hint (a wrong hint could still mention quoted for Feishu). Split on
    // Chinese sentence separators and isolate the clause naming Dashboard+turnId:
    // it must route to --view full and must NOT advertise `botmux quoted`.
    const hint = String(indexed.hint);
    const dashboardHint = hint.split(/[。；]/).find(part => part.includes('Dashboard') && part.includes('turnId'));
    expect(dashboardHint).toBeDefined();
    expect(dashboardHint).toContain('--view full');
    expect(dashboardHint).not.toContain('botmux quoted');
    // The Feishu clause still keeps the om_* `quoted <messageId>` contract.
    expect(hint).toContain('botmux quoted <messageId>');
    // A pure-Feishu index call keeps the original quoted guidance.
    const feishuIndex = history('--scope', scope, '--view', 'index');
    expect(String(feishuIndex.hint)).toContain('botmux quoted');
    const onlyFeishu = history('--scope', scope);
    expect(onlyFeishu.messages.map(({ content }: { content: string }) => content)).toEqual([buildQuestion, environmentUpdate, groupFollowUp]);
    expect(history('--session-id', other.sessionId).messages).toEqual([
      expect.objectContaining({ content: '另一个群的飞书消息' }),
    ]);
    rmSync(markerPath);
    expect(history('--session-id', sessionId).messages).toEqual(onlyFeishu.messages);
  } finally {
    fakeNow.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
}, 35_000);

it('degrades to Feishu-only with a non-private dashboardError when the duty record is corrupt', () => {
  const root = mkdtempSync(join(tmpdir(), 'botmux-history-corrupt-'));
  const dataDir = join(root, 'data');
  const markerDir = join(dataDir, '.botmux-cli-pids');
  mkdirSync(markerDir, { recursive: true });
  const bots = join(root, 'bots.json');
  const appId = 'cli_test';
  const sessionId = 'corrupt_history';
  const session = { sessionId, larkAppId: appId, status: 'active', cliId: 'codex-app', scope: 'thread', chatType: 'group',
    chatId: 'oc_main', rootMessageId: 'om_original', workingDir: root, dutyPrivateTranscript: true } as Session;
  writeFileSync(bots, JSON.stringify([{ larkAppId: appId, larkAppSecret: 'fixture', cliId: session.cliId }]));
  seedPersistedSessionRows(dataDir, appId, { [sessionId]: session });

  const dutyDir = join(dataDir, 'duty-sessions');
  mkdirSync(dutyDir, { recursive: true });
  const hash = createHash('sha256').update(JSON.stringify([appId, sessionId])).digest('hex');
  const dutyFile = join(dutyDir, `${hash}.json`);
  const secretAnswer = '后台私密答复-损坏探针';
  writeFileSync(dutyFile, JSON.stringify({
    turns: [{ id: 't1', input: '后台私密问题', answer: secretAnswer, draft: '草稿', state: 'guided', askedAt: start + 10, answeredAt: start + 20 }],
    revision: 'r1',
  }));

  const procStart = readProcessStartIdentity(process.pid);
  expect(procStart).toBeTruthy();
  writeFileSync(join(markerDir, String(process.pid)), JSON.stringify({ sessionId, turnId: 'om_follow_up', procStart }));

  const rows = [feishuMessage('ok', 40, groupFollowUp)];
  const containers = { 'thread:omt_original': rows, 'chat:oc_main': rows };
  function runHistory() {
    const result = spawnSyncTsScript(fixture, ['history'], {
      cwd: process.cwd(), encoding: 'utf8', timeout: 15_000,
      env: historyChildEnv(root, dataDir, bots, sessionId, appId, containers),
    });
    const stdout = String(result.stdout);
    let json: any = null;
    try {
      json = JSON.parse(stdout.split('\n').filter(line => !line.startsWith('CAPTURE_HTTP=')).join('\n'));
    } catch { json = null; }
    return { status: result.status, stderr: String(result.stderr), stdout, json };
  }

  try {
    // Positive control: the healthy record is visible before corruption.
    const healthy = runHistory();
    expect(healthy.status, healthy.stderr).toBe(0);
    expect(healthy.json.messages.some((m: any) => m.content === secretAnswer)).toBe(true);

    // Truncate the record mid-write shape; the optional dashboard read must not
    // take down the already-fetched Feishu history.
    writeFileSync(dutyFile, '{ "turns": [ { "askedAt": ');
    const corrupt = runHistory();
    expect(corrupt.status, corrupt.stderr).toBe(0);
    expect(corrupt.json.messages.map((m: any) => m.content)).toContain(groupFollowUp);
    expect(JSON.stringify(corrupt.json)).not.toContain(secretAnswer);
    expect(typeof corrupt.json.dashboardError).toBe('string');
    expect(corrupt.json.dashboardError).not.toMatch(/[{}"]|JSON|at /i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 35_000);

it('tolerates parseable duty records whose fields have wrong types across full/index/query', () => {
  const root = mkdtempSync(join(tmpdir(), 'botmux-history-badtypes-'));
  const dataDir = join(root, 'data');
  const markerDir = join(dataDir, '.botmux-cli-pids');
  mkdirSync(markerDir, { recursive: true });
  const bots = join(root, 'bots.json');
  const appId = 'cli_test';
  const sessionId = 'bad_types_history';
  const session = { sessionId, larkAppId: appId, status: 'active', cliId: 'codex-app', scope: 'thread', chatType: 'group',
    chatId: 'oc_main', rootMessageId: 'om_original', workingDir: root, dutyPrivateTranscript: true } as Session;
  writeFileSync(bots, JSON.stringify([{ larkAppId: appId, larkAppSecret: 'fixture', cliId: session.cliId }]));
  seedPersistedSessionRows(dataDir, appId, { [sessionId]: session });

  const dutyDir = join(dataDir, 'duty-sessions');
  mkdirSync(dutyDir, { recursive: true });
  const hash = createHash('sha256').update(JSON.stringify([appId, sessionId])).digest('hex');
  // Valid JSON, wrong field types (Kimi R2 P2 reproduction): input is a number,
  // answer a number, attachments mix a numeric name / null / junk entry.
  writeFileSync(join(dutyDir, `${hash}.json`), JSON.stringify({
    turns: [{
      id: 'bad-type', input: 42, answer: 7, draft: '', state: 'guided', askedAt: start + 10, answeredAt: start + 20,
      attachments: [{ name: 99, mimeType: 'text/plain' }, null, 'junk', { name: 'ok.log' }],
    }],
    revision: 'r2',
  }));

  const procStart = readProcessStartIdentity(process.pid);
  expect(procStart).toBeTruthy();
  writeFileSync(join(markerDir, String(process.pid)), JSON.stringify({ sessionId, turnId: 'om_follow_up', procStart }));

  const rows = [feishuMessage('ok', 40, groupFollowUp)];
  const containers = { 'thread:omt_original': rows, 'chat:oc_main': rows };
  function history(...args: string[]) {
    const result = spawnSyncTsScript(fixture, ['history', ...args], {
      cwd: process.cwd(), encoding: 'utf8', timeout: 15_000,
      env: historyChildEnv(root, dataDir, bots, sessionId, appId, containers),
    });
    expect(result.status, result.stderr).toBe(0);
    const stdout = String(result.stdout);
    return JSON.parse(stdout.split('\n').filter(line => !line.startsWith('CAPTURE_HTTP=')).join('\n'));
  }

  try {
    const full = history();
    expect(full.messages.map((m: any) => m.content)).toContain(groupFollowUp);
    expect(full.messages.some((m: any) => m.source === 'dashboard' && m.content === '42')).toBe(true);

    // Index rendering used to throw "content.replace is not a function".
    const index = history('--view', 'index');
    expect(index.messages.map((m: any) => m.content ?? m.preview)).toContain('42');
    const badRow = index.messages.find((m: any) => m.turnId === 'bad-type');
    expect(badRow).toMatchObject({ preview: '42', resourceCount: 2 });

    const queried = history('--query', '42');
    expect(queried.messages.some((m: any) => m.turnId === 'bad-type')).toBe(true);
    const byName = history('--query', 'ok.log');
    expect(byName.messages.some((m: any) => m.turnId === 'bad-type')).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 35_000);
