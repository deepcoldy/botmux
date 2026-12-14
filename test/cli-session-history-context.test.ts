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
        env: { ...process.env, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: bots,
          BOTMUX_SESSION_ID: sessionId, BOTMUX_LARK_APP_ID: appId, BOTMUX_TEST_CAPTURE_HTTP: '1',
          BOTMUX_TEST_THREAD_ID: 'omt_original', BOTMUX_TEST_HISTORY_CONTAINERS: JSON.stringify(containers) },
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
    expect(history('--view', 'index', '--query', 'sample.log').messages).toEqual([
      expect.objectContaining({ source: 'dashboard', preview: operatorDecision, resourceCount: 1 }),
    ]);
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
