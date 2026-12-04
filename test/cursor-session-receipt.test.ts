import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { cursorSessionJournalPath, cursorUsageJournalPath, parseCursorTurnUsage, prepareCursorSessionJournal, readCursorSessionChatId, runCursorUsageHook } from '../src/services/cursor-usage-hook.js';
import { spawnSyncTsScript } from './helpers/ts-runner.js';

const sessionId = 'managed-session';
const chatId = '11111111-1111-4111-8111-111111111111';
const otherChatId = '22222222-2222-4222-8222-222222222222';
const launchId = '33333333-3333-4333-8333-333333333333';
const oldLaunchId = '44444444-4444-4444-8444-444444444444';
let dataDir: string;
let journal: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'cursor-session-receipt-'));
  journal = cursorSessionJournalPath(dataDir, sessionId)!;
});
afterEach(() => { rmSync(dataDir, { recursive: true, force: true }); });

function payload(extra: Record<string, unknown> = {}) {
  return { hook_event_name: 'sessionStart', conversation_id: chatId, ...extra };
}

function env(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { SESSION_DATA_DIR: dataDir, BOTMUX_SESSION_ID: sessionId, BOTMUX_STATUSLINE_GEN: launchId, ...extra };
}

async function writeReceipt(extra: Record<string, unknown> = {}, environment = env()) {
  await runCursorUsageHook(Readable.from([JSON.stringify(payload(extra))]), environment);
}

function readReceipt(token = launchId, owner = sessionId) {
  return readCursorSessionChatId(dataDir, owner, token);
}

describe('Cursor native session receipts', () => {
  it('records the exact launch identity without persisting hook content or counting usage', async () => {
    await writeReceipt({ prompt: 'private-input', api_key: 'private-key', workspace_roots: ['/private-workspace'] });
    expect(readReceipt()).toBe(chatId);
    const saved = readFileSync(journal, 'utf8');
    expect(JSON.parse(saved)).toEqual({ v: 1, kind: 'session', launchId, conversationId: chatId });
    expect(saved).not.toContain('private');
    expect(parseCursorTurnUsage(JSON.parse(saved))).toBeNull();
  });

  it('uses stop as a compatibility receipt and retains usage accounting', async () => {
    await writeReceipt({ hook_event_name: 'stop', status: 'completed', generation_id: oldLaunchId,
      input_tokens: 100, output_tokens: 20, cache_read_tokens: 30, cache_write_tokens: 10, model: 'test-model' });
    expect(readReceipt()).toBe(chatId);
    const usages = readFileSync(cursorUsageJournalPath(dataDir, sessionId)!, 'utf8').trim().split('\n').map(line => parseCursorTurnUsage(JSON.parse(line)));
    expect(usages).toEqual([{ v: 1, conversationId: chatId, generationId: oldLaunchId,
      inputTokens: 60, outputTokens: 20, cacheReadTokens: 30, cacheCreateTokens: 10, model: 'test-model' }]);
  });

  it('accepts a stop identity even when token usage is unavailable', async () => {
    await writeReceipt({ hook_event_name: 'stop', status: 'aborted' });
    expect(readReceipt()).toBe(chatId);
  });

  it.each([
    { conversation_id: '../escape' }, { hook_event_name: 'subagentStop' }, { is_background_agent: true },
  ])('ignores unsupported or unowned payloads %j', async extra => {
    await writeReceipt(extra);
    expect(existsSync(journal)).toBe(false);
    expect(readReceipt()).toBeUndefined();
  });

  it.each([
    { BOTMUX_STATUSLINE_GEN: '' }, { BOTMUX_STATUSLINE_GEN: 'not-a-launch' },
    { BOTMUX_SESSION_ID: '../escape' }, { SESSION_DATA_DIR: 'relative' },
  ])('does not record an identity without a valid managed launch %j', async extra => {
    await writeReceipt({}, env(extra));
    expect(existsSync(journal)).toBe(false);
  });

  it('ignores other launches and other sessions, not their modification times', async () => {
    await writeReceipt({}, env({ BOTMUX_STATUSLINE_GEN: oldLaunchId }));
    await writeReceipt({}, env({ BOTMUX_SESSION_ID: 'sibling' }));
    expect(readReceipt()).toBeUndefined();
    await writeReceipt();
    await writeReceipt({ conversation_id: otherChatId }, env({ BOTMUX_STATUSLINE_GEN: oldLaunchId }));
    expect(readReceipt()).toBe(chatId);
    expect(readReceipt(launchId, 'unknown')).toBeUndefined();
  });

  it('fails closed when one launch reports more than one conversation', async () => {
    await writeReceipt();
    await writeReceipt();
    expect(readReceipt()).toBe(chatId);
    await writeReceipt({ conversation_id: otherChatId });
    expect(readReceipt()).toBeUndefined();
  });

  it('does not consume a partial receipt and recovers when the append completes', () => {
    prepareCursorSessionJournal(dataDir, sessionId);
    const content = JSON.stringify({ v: 1, kind: 'session', launchId, conversationId: chatId });
    writeFileSync(journal, content.slice(0, -1));
    expect(readReceipt()).toBeUndefined();
    appendFileSync(journal, '}');
    expect(readReceipt()).toBeUndefined();
    appendFileSync(journal, '\n');
    expect(readReceipt()).toBe(chatId);
  });

  it('reads a bounded tail without treating a cut historical line as a receipt', async () => {
    prepareCursorSessionJournal(dataDir, sessionId);
    writeFileSync(journal, JSON.stringify({ ignored: 'x'.repeat(128 * 1024) }) + '\n');
    await writeReceipt();
    expect(readReceipt()).toBe(chatId);
    appendFileSync(journal, 'bad-json\n');
    expect(readReceipt()).toBe(chatId);
  });

  it('never follows symlinks for either reading or appending', async () => {
    prepareCursorSessionJournal(dataDir, sessionId);
    const target = join(dataDir, 'unrelated');
    const content = JSON.stringify({ v: 1, kind: 'session', launchId, conversationId: chatId }) + '\n';
    writeFileSync(target, content);
    rmSync(journal);
    symlinkSync(target, journal);
    expect(readReceipt()).toBeUndefined();
    await writeReceipt({ conversation_id: otherChatId });
    expect(readFileSync(target, 'utf8')).toBe(content);
  });

  it('accepts sessionStart through the actual hidden CLI command', () => {
    const result = spawnSyncTsScript('src/cli.ts', ['__cursor-usage-v1'], {
      cwd: resolve('.'), env: { ...process.env, ...env() }, input: JSON.stringify(payload()),
      encoding: 'utf8', timeout: 30_000,
    });
    expect(result.status, String(result.stderr)).toBe(0);
    expect(result.stdout).toBe('');
    expect(readReceipt()).toBe(chatId);
  });

  it.each(['cursor-session', 'cursor-usage'])('keeps the other hook result when %s cannot be written', async blocked => {
    mkdirSync(join(dataDir, blocked, `${sessionId}.jsonl`), { recursive: true });
    await writeReceipt({ hook_event_name: 'stop', status: 'completed', generation_id: oldLaunchId,
      input_tokens: 100, output_tokens: 20, cache_read_tokens: 30, cache_write_tokens: 10 });
    if (blocked === 'cursor-session') {
      const usage = JSON.parse(readFileSync(cursorUsageJournalPath(dataDir, sessionId)!, 'utf8'));
      expect(parseCursorTurnUsage(usage)?.inputTokens).toBe(60);
    } else {
      expect(readReceipt()).toBe(chatId);
    }
  });
});
