import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { executeSubstituteSessionReadTool, type SubstituteSessionReadDeps } from '../src/core/substitute-session-read.js';
import { substituteReadOnlyAttachmentsRoot } from '../src/core/substitute-read-only-files.js';
import { HOST_CHAT_INFO_TOOL, HOST_HISTORY_TOOL, HOST_QUOTED_TOOL } from '../src/core/plugins/mcp/session-read-tools.js';
import type { RemoteRunnerSessionToolResult } from '../src/adapters/backend/remote-runner-protocol.js';

const context = { sessionId: 'session-current', chatId: 'oc_current', larkAppId: 'cli_current', dataDir: '/unused' };
const completed = (value: unknown, attachments?: any[]): RemoteRunnerSessionToolResult => ({
  outcome: 'completed', exitCode: 0, stdout: JSON.stringify(value), stderr: '', ...(attachments ? { attachments } : {}),
});
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function deps(runSessionTool = vi.fn(async () => completed({}))): SubstituteSessionReadDeps {
  return { assertCurrent: vi.fn(), runSessionTool };
}

describe('substitute host session reads', () => {
  it.each(['sessionId', 'session_id', 'chatId', 'chat_id'])('rejects a model-supplied %s before any host read', async selector => {
    const d = deps();
    const result = await executeSubstituteSessionReadTool({ tool: HOST_HISTORY_TOOL, arguments: { [selector]: 'other' }, context, deps: d });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.text).error.code).toBe('session_context_forbidden');
    expect(d.runSessionTool).not.toHaveBeenCalled();
  });

  it('clamps history, preserves filters, and removes Dashboard-private rows again at release', async () => {
    const d = deps(vi.fn(async () => completed({
      sessionId: context.sessionId,
      chatId: context.chatId,
      messages: [
        { messageId: 'om_public', source: 'feishu', content: 'public' },
        { turnId: 'private-turn', source: 'dashboard', visibility: 'private', content: 'PRIVATE' },
      ],
      total: 2,
      dashboardError: 'not for substitutes',
      hint: 'botmux quoted <id>',
    })));
    const result = await executeSubstituteSessionReadTool({
      tool: HOST_HISTORY_TOOL,
      arguments: { scope: 'chat', view: 'full', limit: 500, query: 'public', type: 'text,interactive', since: '2026-01-01', until: '2026-02-01', withCardJson: true },
      context,
      deps: d,
    });
    expect(d.runSessionTool).toHaveBeenCalledWith({
      tool: 'history', scope: 'chat', limit: 100, view: 'full', query: 'public', types: ['text', 'interactive'],
      since: '2026-01-01', until: '2026-02-01', withCardJson: true,
    });
    const value = JSON.parse(result.text);
    expect(value.messages).toEqual([{ messageId: 'om_public', source: 'feishu', content: 'public' }]);
    expect(value.total).toBe(1);
    expect(value).not.toHaveProperty('dashboardError');
    expect(result.text).not.toContain('PRIVATE');
    expect(value.hint).not.toContain('botmux quoted');
  });

  it('refuses a host history result that crosses the frozen session or chat', async () => {
    const d = deps(vi.fn(async () => completed({ sessionId: 'session-other', chatId: 'oc_other', messages: [] })));
    const result = await executeSubstituteSessionReadTool({ tool: HOST_HISTORY_TOOL, arguments: {}, context, deps: d });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('frozen session/chat boundary');
  });

  it('preserves partial-read gap metadata from host history while still stripping private dashboard rows', async () => {
    const d = deps(vi.fn(async () => completed({
      sessionId: 'session-current',
      chatId: 'oc_current',
      incomplete: true,
      partialReadHint: 'older page failed; retry later',
      retrieval: {
        olderMessagesMayBeMissing: true,
        partialRead: { failedPage: 2, pagesFetched: 1, retainedCount: 1, reason: '503', retryable: true },
      },
      messages: [
        { source: 'feishu', messageId: 'om_recent', content: 'recent reply' },
        { source: 'dashboard', visibility: 'private', content: 'PRIVATE_NOTE' },
      ],
      total: 2,
    })));
    const result = await executeSubstituteSessionReadTool({ tool: HOST_HISTORY_TOOL, arguments: { limit: 80 }, context, deps: d });
    expect(result.isError).not.toBe(true);
    const value = JSON.parse(result.text);
    expect(value.incomplete).toBe(true);
    expect(value.total).toBe(1);
    expect(value.messages).toEqual([{ source: 'feishu', messageId: 'om_recent', content: 'recent reply' }]);
    expect(value.retrieval.partialRead).toMatchObject({ failedPage: 2, retryable: true });
    expect(value.retrieval.olderMessagesMayBeMissing).toBe(true);
    expect(value.partialReadHint).toContain('retry');
    expect(result.text).not.toContain('PRIVATE_NOTE');
  });

  it('requires one to four valid quoted ids and defaults to no attachment download', async () => {
    const d = deps(vi.fn(async () => completed({ messageId: 'om_same', chatId: 'oc_current', content: 'ok', resources: [] })));
    const result = await executeSubstituteSessionReadTool({ tool: HOST_QUOTED_TOOL, arguments: { messageIds: 'om_same' }, context, deps: d });
    expect(d.runSessionTool).toHaveBeenCalledWith({ tool: 'quoted', messageId: 'om_same', download: false }, undefined);
    expect(JSON.parse(result.text).content).toBe('ok');
    const invalid = await executeSubstituteSessionReadTool({ tool: HOST_QUOTED_TOOL, arguments: { messageIds: ['om_a', 'om_b', 'om_c', 'om_d', 'om_e'] }, context, deps: d });
    expect(invalid.isError).toBe(true);
    expect(d.runSessionTool).toHaveBeenCalledTimes(1);
  });

  it('returns per-id failures without releasing a different-chat message', async () => {
    const d = deps(vi.fn(async request => request.tool === 'quoted' && request.messageId === 'om_other'
      ? { outcome: 'completed', exitCode: 2, stdout: '', stderr: 'message is outside the current session chat' }
      : completed({ messageId: 'om_same', chatId: 'oc_current', content: 'same chat', resources: [] })));
    const result = await executeSubstituteSessionReadTool({ tool: HOST_QUOTED_TOOL, arguments: { messageIds: ['om_same', 'om_other'] }, context, deps: d });
    const value = JSON.parse(result.text);
    expect(result.isError).toBe(true);
    expect(value.messages).toHaveLength(1);
    expect(value.errors).toEqual([{ messageId: 'om_other', error: { code: 'quoted_read_failed', message: 'message is outside the current session chat' } }]);
    expect(result.text).not.toContain('other-chat-content');
  });

  it('projects only validated files below the per-session root and reports missing user authorization', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-substitute-read-'));
    roots.push(root);
    const scoped = { ...context, dataDir: root };
    const attachmentRoot = substituteReadOnlyAttachmentsRoot(root, context.sessionId);
    const relative = 'cli_current/om_same/chart.png';
    const path = join(attachmentRoot, 'cli_current', 'om_same');
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'chart.png'), 'image');
    const placeholder = 'botmux-session-tool://attachment/0';
    const d = deps(vi.fn(async () => completed({
      messageId: 'om_same', chatId: 'oc_current', needLogin: true,
      attachments: [{ path: placeholder, name: 'chart.png', type: 'image' }],
    }, [{ placeholder, name: 'chart.png', type: 'image', hostFile: { path: relative, sizeBytes: 5, sha256: 'a'.repeat(64) } }])));
    const result = await executeSubstituteSessionReadTool({ tool: HOST_QUOTED_TOOL, arguments: { messageIds: 'om_same', download: true }, context: scoped, deps: d });
    expect(d.runSessionTool).toHaveBeenCalledWith({ tool: 'quoted', messageId: 'om_same', download: true }, 'host_file');
    const value = JSON.parse(result.text);
    expect(value.attachments[0].path).toBe(join(path, 'chart.png'));
    expect(value.attachments[0].sha256).toBe('a'.repeat(64));
    expect(value.attachmentError.code).toBe('user_authorization_required');
    expect(result.text).not.toContain(placeholder);
  });

  it('fails closed instead of releasing an attachment outside the session root', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-substitute-read-escape-'));
    roots.push(root);
    const scoped = { ...context, dataDir: root };
    const attachmentRoot = substituteReadOnlyAttachmentsRoot(root, context.sessionId);
    mkdirSync(attachmentRoot, { recursive: true });
    const placeholder = 'botmux-session-tool://attachment/0';
    const d = deps(vi.fn(async () => completed({ messageId: 'om_same', attachments: [{ path: placeholder }] }, [
      { placeholder, name: 'secret', type: 'file', hostFile: { path: '../other-bot/queue.json', sizeBytes: 1, sha256: 'b'.repeat(64) } },
    ])));
    const result = await executeSubstituteSessionReadTool({ tool: HOST_QUOTED_TOOL, arguments: { messageIds: 'om_same', download: true }, context: scoped, deps: d });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('escaped the session download root');
    expect(result.text).not.toContain(placeholder);
  });

  it('locks chat info and its cursor to the host app/chat with no write path', async () => {
    const readChatInfo = vi.fn(async () => ({ chatId: 'oc_current', name: 'Current', external: true, members: [] }));
    const d = { ...deps(), readChatInfo };
    const result = await executeSubstituteSessionReadTool({ tool: HOST_CHAT_INFO_TOOL, arguments: { memberLimit: 500, pageToken: 'bm1.cursor' }, context, deps: d });
    expect(readChatInfo).toHaveBeenCalledWith('cli_current', 'oc_current', { memberLimit: 100, pageToken: 'bm1.cursor' });
    expect(JSON.parse(result.text)).toMatchObject({ sessionId: 'session-current', chatId: 'oc_current', external: true });
    const rejected = await executeSubstituteSessionReadTool({ tool: HOST_CHAT_INFO_TOOL, arguments: { chatId: 'oc_other' }, context, deps: d });
    expect(rejected.isError).toBe(true);
    expect(readChatInfo).toHaveBeenCalledTimes(1);
  });
});
