import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { config } from '../src/config.js';
import { buildSessionMessagePreview } from '../src/core/session-message-preview.js';
import type { Session } from '../src/types.js';

let dataDir = '';
let previousDataDir: string | undefined;

function session(overrides: Partial<Session> = {}): Session {
  return {
    sessionId: 'session-1',
    chatId: 'oc_chat',
    rootMessageId: 'om_root',
    scope: 'thread',
    status: 'active',
    createdAt: new Date(1_000).toISOString(),
    ...overrides,
  };
}

function writeJsonl(relative: string, rows: unknown[]): void {
  const path = join(dataDir, relative);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
}

beforeEach(() => {
  previousDataDir = process.env.SESSION_DATA_DIR;
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-session-preview-'));
  config.session.dataDir = dataDir;
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
  if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
  else process.env.SESSION_DATA_DIR = previousDataDir;
});

describe('buildSessionMessagePreview', () => {
  it('accepts interactive other/fork sessions but ignores the same chat queue for dedicated consumers', () => {
    writeJsonl('queues/oc_chat.jsonl', [{ senderType: 'user', content: '查询本周成本', createTime: '1500' }]);
    const chat = session({ scope: 'chat', creationSource: 'other' });
    expect(buildSessionMessagePreview(chat).previewTaskTitle).toBe('查询本周成本');
    expect(buildSessionMessagePreview({ ...chat, creationSource: 'fork' }).previewTaskTitle).toBe('查询本周成本');
    const vcMeetingReceiver = { listenerAppId: 'app', meetingId: 'meet', memberId: 'user', memberEpoch: 1 };
    expect(buildSessionMessagePreview({ ...chat, vcMeetingReceiver }).previewTaskTitle).toBeNull();
    expect(buildSessionMessagePreview({ ...chat, chatId: 'doc:file', currentTurnTitle: '文档评论内容' }).previewTaskTitle).toBeNull();
  });

  it('does not promote requests from before a native session change, even on cached reads', () => {
    const prior = session({ currentTurnTitle: '过去的任务' });
    const next = { ...prior, dashboardTaskSinceMs: 2200 };
    expect(buildSessionMessagePreview(next).previewTaskTitle).toBeNull();
    const rows = [
      { senderType: 'user', content: '排查历史故障', createTime: '2200' },
      { senderType: 'user', content: '好的', createTime: '2300' },
    ];
    writeJsonl('queues/om_root.jsonl', rows);
    expect(buildSessionMessagePreview(prior).previewTaskTitle).toBe('排查历史故障');
    expect(buildSessionMessagePreview(next).previewTaskTitle).toBeNull();
    writeJsonl('queues/om_root.jsonl', [...rows, { senderType: 'user', content: '检查本周账单', createTime: '2500' }]);
    expect(buildSessionMessagePreview(next).previewTaskTitle).toBe('检查本周账单');
  });

  it('keeps the most recent meaningful request across acknowledgments and never reuses an earlier chat session', () => {
    const chat = session({ title: '@助手', scope: 'chat', chatType: 'group', creationSource: 'ordinary-feishu' });
    const rows = [
      { senderType: 'user', content: '之前会话的任务内容', createTime: '800' },
      { senderType: 'user', content: '@助手', createTime: '1200' },
    ];
    const append = (content: string, senderType = 'user') => {
      rows.push({ senderType, content, createTime: String(1500 + rows.length) });
      writeJsonl('queues/oc_chat.jsonl', rows);
      return buildSessionMessagePreview(chat);
    };
    expect(append('好的').previewTaskTitle).toBeFalsy();
    expect(append('@助手 排查 [测试网关](https://example.com/?token=secret) 超时').previewTaskTitle).toBe('排查 测试网关 超时');
    append('/status');
    append('机器人来了一条新通知', 'app');
    const next = append('继续');
    expect(next.previewUserText).toBe('继续');
    expect(next.previewTaskTitle).toBe('排查 测试网关 超时');
    expect(append('换个任务，查一下存储账单').previewTaskTitle).toContain('存储账单');
    expect(append('好的').previewTaskTitle).toContain('存储账单');
    expect(append('@助手\n你好！\n帮我定位渲染闪烁').previewTaskTitle).toBe('定位渲染闪烁');
    for (const followup of ['Sounds good!', '再看一下', '按这个来', '继续处理吧', '好的，继续', '进展怎么样了？']) {
      expect(append(followup).previewTaskTitle).toBe('定位渲染闪烁');
    }
    expect(buildSessionMessagePreview({ ...chat, status: 'closed' }).previewTaskTitle).toBeFalsy();
    expect(buildSessionMessagePreview({ ...chat, titleSource: 'user' }).previewTaskTitle).toBeFalsy();
    expect(buildSessionMessagePreview({ ...chat, creationSource: 'schedule' }).previewTaskTitle).toBeFalsy();
    expect(append('/clear').previewTaskTitle).toBeFalsy();
  });

  it('returns the latest user message and bot marker as a replied exchange', () => {
    writeJsonl('queues/om_root.jsonl', [
      { senderType: 'user', content: 'old question', createTime: '1500' },
      { senderType: 'app', content: 'ignored app queue row', createTime: '1600' },
      { senderType: 'user', content: 'latest user\nquestion', createTime: '2000' },
    ]);
    writeJsonl('turn-sends/session-1.jsonl', [
      { sentAtMs: 1_800, messageId: 'om_old', previewText: 'old answer' },
      { sentAtMs: 2_100, messageId: 'om_new', previewText: 'latest bot\nanswer' },
    ]);

    // Full text keeps the newline (overlay renders Markdown); the compact card
    // summary flattens it to a single line.
    expect(buildSessionMessagePreview(session())).toEqual({
      previewTaskTitle: 'latest user',
      previewUserText: 'latest user question',
      previewBotText: 'latest bot answer',
      previewUserFullText: 'latest user\nquestion',
      previewBotFullText: 'latest bot\nanswer',
      previewUserAt: 2_000,
      previewBotAt: 2_100,
      previewBotState: 'replied',
    });
  });

  it('preserves multi-line Markdown structure in full text while flattening the summary', () => {
    writeJsonl('queues/om_root.jsonl', [
      { senderType: 'user', content: 'please summarize', createTime: '3000' },
    ]);
    writeJsonl('turn-sends/session-1.jsonl', [
      {
        sentAtMs: 3_100,
        previewText: 'intro paragraph\n\n- point one\n- point two\n\n```bash\nls -la\n```\n\nwrap up',
      },
    ]);

    const preview = buildSessionMessagePreview(session());
    // Overlay full text keeps blank-line paragraph breaks, list rows and the
    // fenced code block so the dashboard can render real Markdown.
    expect(preview.previewBotFullText).toBe(
      'intro paragraph\n\n- point one\n- point two\n\n```bash\nls -la\n```\n\nwrap up',
    );
    // The 2-line card summary collapses everything onto a single line.
    expect(preview.previewBotText).not.toContain('\n');
    expect(preview.previewBotText).toContain('intro paragraph');
    expect(preview.previewBotState).toBe('replied');
  });

  it('marks a stale bot marker as waiting for the latest user message', () => {
    writeJsonl('queues/om_root.jsonl', [
      { senderType: 'user', content: 'follow-up', createTime: '3000' },
    ]);
    writeJsonl('turn-sends/session-1.jsonl', [
      { sentAtMs: 2_900, previewText: 'reply to the prior turn' },
    ]);

    expect(buildSessionMessagePreview(session())).toMatchObject({
      previewUserText: 'follow-up',
      previewBotText: 'reply to the prior turn',
      previewUserAt: 3_000,
      previewBotAt: 2_900,
      previewBotState: 'waiting',
    });
  });

  it('uses chatId for chat-scope queues and persisted prompt as active fallback', () => {
    writeJsonl('queues/oc_chat.jsonl', [
      { senderType: 'user', content: 'chat scope message', createTime: '4000' },
    ]);
    expect(buildSessionMessagePreview(session({ scope: 'chat' }))).toMatchObject({
      previewUserText: 'chat scope message',
      previewUserAt: 4_000,
      previewBotState: 'waiting',
    });

    rmSync(join(dataDir, 'queues'), { recursive: true, force: true });
    expect(buildSessionMessagePreview(session({
      lastUserPrompt: 'persisted prompt',
      lastMessageAt: new Date(5_000).toISOString(),
    }))).toMatchObject({
      previewUserText: 'persisted prompt',
      previewUserAt: 5_000,
      previewBotState: 'waiting',
    });
  });

  it('clears previews for a closed chat-scope session even when stale fields remain persisted', () => {
    writeJsonl('queues/oc_chat.jsonl', [
      { senderType: 'user', content: 'new session message', createTime: '8000' },
    ]);
    writeJsonl('turn-sends/session-1.jsonl', [
      { sentAtMs: 7_100, previewText: 'closed session answer' },
    ]);

    expect(buildSessionMessagePreview(session({
      scope: 'chat',
      status: 'closed',
      lastUserPrompt: 'closed session question',
      lastMessageAt: new Date(7_000).toISOString(),
      closedAt: new Date(7_500).toISOString(),
    }))).toEqual({
      previewTaskTitle: null,
      previewUserText: null,
      previewBotText: null,
      previewUserFullText: null,
      previewBotFullText: null,
      previewUserAt: null,
      previewBotAt: null,
      previewBotState: null,
    });
  });

  it('clears previews for a closed thread-scope session even when stale fields remain persisted', () => {
    writeJsonl('queues/om_root.jsonl', [
      { senderType: 'user', content: 'new thread session message', createTime: '8500' },
    ]);
    writeJsonl('turn-sends/session-1.jsonl', [
      { sentAtMs: 8_100, previewText: 'closed thread answer' },
    ]);

    expect(buildSessionMessagePreview(session({
      status: 'closed',
      lastUserPrompt: 'closed thread question',
      lastMessageAt: new Date(8_000).toISOString(),
      closedAt: new Date(8_300).toISOString(),
    }))).toEqual({
      previewTaskTitle: null,
      previewUserText: null,
      previewBotText: null,
      previewUserFullText: null,
      previewBotFullText: null,
      previewUserAt: null,
      previewBotAt: null,
      previewBotState: null,
    });
  });

  it('invalidates the bounded tail cache when an append changes the file', () => {
    writeJsonl('queues/om_root.jsonl', [
      { senderType: 'user', content: 'first question', createTime: '9000' },
    ]);
    expect(buildSessionMessagePreview(session())).toMatchObject({
      previewUserText: 'first question',
      previewBotState: 'waiting',
    });

    appendFileSync(
      join(dataDir, 'queues', 'om_root.jsonl'),
      JSON.stringify({ senderType: 'user', content: 'second question', createTime: '9100' }) + '\n',
    );
    expect(buildSessionMessagePreview(session())).toMatchObject({
      previewUserText: 'second question',
      previewUserAt: 9_100,
      previewBotState: 'waiting',
    });
  });

  it('skips malformed and legacy marker rows without breaking the session list', () => {
    writeJsonl('queues/om_root.jsonl', [
      { senderType: 'user', content: 'safe question', createTime: '6000' },
    ]);
    const markerPath = join(dataDir, 'turn-sends/session-1.jsonl');
    mkdirSync(join(dataDir, 'turn-sends'), { recursive: true });
    writeFileSync(markerPath, '{malformed\n');
    appendFileSync(markerPath, JSON.stringify({ sentAtMs: 6_100, contentLength: 12 }) + '\n');

    expect(buildSessionMessagePreview(session())).toMatchObject({
      previewUserText: 'safe question',
      previewBotText: undefined,
      previewBotState: 'waiting',
    });
  });

  it('rejects unsafe queue/session path segments instead of reading outside data dirs', () => {
    expect(buildSessionMessagePreview(session({
      sessionId: '../other',
      rootMessageId: '../other',
      lastUserPrompt: 'safe fallback',
      lastMessageAt: new Date(7_000).toISOString(),
    }))).toMatchObject({
      previewUserText: 'safe fallback',
      previewUserAt: 7_000,
      previewBotText: undefined,
      previewBotState: 'waiting',
    });
  });
});
