import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

let transcriptPath = '';
vi.mock('../src/services/transcript-resolver.js', () => ({
  resolveSessionTranscriptPath: vi.fn(() => transcriptPath ? { path: transcriptPath, kind: 'claude' } : null),
}));

import type { Session } from '../src/types.js';
import { collectImprovementEvidence } from '../src/services/oncall-improvement/collector.js';
import { readRecentSessionTurnRepliesPage, recordSessionTurnReplies, stageSessionTurnInbound } from '../src/services/session-turns.js';

let dir = '';

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = '';
  transcriptPath = '';
});

describe('oncall improvement evidence selection', () => {
  it('keeps turn narration when successful tool events would otherwise fill the turnAware budget', async () => {
    dir = mkdtempSync(join(tmpdir(), 'oncall-evidence-selection-'));
    transcriptPath = join(dir, 'claude.jsonl');
    const from = Date.parse('2026-06-17T00:00:00Z');
    let clock = 0;
    const stamp = () => new Date(from + (++clock) * 1000).toISOString();
    const lines: string[] = [];
    for (let turn = 0; turn < 100; turn++) {
      lines.push(JSON.stringify({
        type: 'user', timestamp: stamp(), message: { role: 'user', content: `PROMPT_${turn} investigate` },
      }));
      lines.push(JSON.stringify({
        type: 'assistant', timestamp: stamp(),
        message: { role: 'assistant', content: [{ type: 'text', text: `SAY_${turn} narration` }] },
      }));
      const id = `tool_${turn}`;
      lines.push(JSON.stringify({
        type: 'assistant', timestamp: stamp(),
        message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: `echo ${turn}` } }] },
      }));
      lines.push(JSON.stringify({
        type: 'user', timestamp: stamp(),
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: `RESULT_${turn}` }] },
      }));
    }
    writeFileSync(transcriptPath, lines.join('\n') + '\n');

    const sessions = [{
      sessionId: 'sess-evidence-selection', larkAppId: 'cli_fixture', cliId: 'claude-code',
      cliSessionId: 'native-evidence-selection', chatType: 'p2p', ownerOpenId: 'ou_owner',
      workingDir: dir, createdAt: new Date(from).toISOString(),
    }] as Session[];
    const { evidence } = await collectImprovementEvidence({
      appId: 'cli_fixture', owner: 'ou_owner', from, to: from + 10_000_000,
      groups: [], sessions, read: async () => ({ code: 0, data: { items: [], has_more: false } }),
      signal: new AbortController().signal,
      protection: { redactMessage: raw => raw, sessionHasProtection: () => false },
    });
    const texts = evidence.map(entry => entry.text);
    expect(texts).toContain('PROMPT_0 investigate');
    expect(texts).toContain('SAY_0 narration');
    expect(texts).toContain('SAY_99 narration');
  });

  it('does not let attachment-only prompts consume the turnAware narration budget', async () => {
    dir = mkdtempSync(join(tmpdir(), 'oncall-evidence-attachment-prompts-'));
    transcriptPath = join(dir, 'claude.jsonl');
    const from = Date.parse('2026-06-17T00:00:00Z');
    let clock = 0;
    const stamp = () => new Date(from + (++clock) * 1000).toISOString();
    const lines: string[] = [];
    for (let turn = 0; turn < 150; turn++) {
      lines.push(JSON.stringify({
        type: 'user', timestamp: stamp(),
        message: { role: 'user', content: `[image:${turn}]` },
      }));
      lines.push(JSON.stringify({
        type: 'assistant', timestamp: stamp(),
        message: { role: 'assistant', content: [{ type: 'text', text: `SAY_${turn}` }] },
      }));
    }
    writeFileSync(transcriptPath, lines.join('\n') + '\n');

    const sessions = [{
      sessionId: 'sess-attachment-prompts', larkAppId: 'cli_fixture', cliId: 'claude-code',
      cliSessionId: 'native-attachment-prompts', chatType: 'p2p', ownerOpenId: 'ou_owner',
      workingDir: dir, createdAt: new Date(from).toISOString(),
    }] as Session[];
    const { evidence } = await collectImprovementEvidence({
      appId: 'cli_fixture', owner: 'ou_owner', from, to: from + 10_000_000,
      groups: [], sessions, read: async () => ({ code: 0, data: { items: [], has_more: false } }),
      signal: new AbortController().signal,
      protection: { redactMessage: raw => raw, sessionHasProtection: () => false },
    });
    const texts = evidence.map(entry => entry.text);
    expect(texts).toContain('SAY_0');
    expect(texts).toContain('SAY_149');
    expect(texts.some(text => text.includes('[image:'))).toBe(false);
  });

  it('does not attribute a sparse newest turn reply to an older same-text narration', async () => {
    dir = mkdtempSync(join(tmpdir(), 'oncall-evidence-sparse-turn-'));
    transcriptPath = join(dir, 'claude.jsonl');
    const from = Date.parse('2026-06-17T00:00:00Z');
    const to = from + 10_000_000;
    const sessionId = 'sess-sparse-turn';
    let clock = 0;
    const stamp = () => from + (++clock) * 1000;
    const lines: string[] = [];
    const activity: number[] = [];
    for (let turn = 0; turn <= 100; turn++) {
      lines.push(JSON.stringify({
        type: 'user', timestamp: new Date(stamp()).toISOString(),
        message: { role: 'user', content: `PROMPT_${turn} investigate` },
      }));
      const sayAt = stamp();
      lines.push(JSON.stringify({
        type: 'assistant', timestamp: new Date(sayAt).toISOString(),
        message: { role: 'assistant', content: [{ type: 'text', text: turn >= 99 ? 'Done' : `SAY_${turn}` }] },
      }));
      let lastAssistantAt = sayAt;
      if (turn === 100) {
        const id = `tool_${turn}`;
        const toolAt = stamp();
        lines.push(JSON.stringify({
          type: 'assistant', timestamp: new Date(toolAt).toISOString(),
          message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'echo done' } }] },
        }));
        lines.push(JSON.stringify({
          type: 'user', timestamp: new Date(stamp()).toISOString(),
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'RESULT', is_error: true }] },
        }));
        lastAssistantAt = toolAt;
      }
      activity.push(lastAssistantAt);
    }
    writeFileSync(transcriptPath, lines.join('\n') + '\n');
    for (let turn = 0; turn <= 100; turn++) {
      const turnId = `turn_${turn}`;
      stageSessionTurnInbound(dir, sessionId, turnId, {
        messageId: turnId, text: `PROMPT_${turn}`, via: 'lark', placement: { kind: 'chat' },
      });
      recordSessionTurnReplies(dir, sessionId, turnId, [{
        messageId: `om_r${turn}`, responseKind: 'final', at: activity[turn]!, text: turn >= 99 ? 'Done' : `SAY_${turn}`,
      }]);
    }

    const sessions = [{
      sessionId, larkAppId: 'cli_fixture', cliId: 'claude-code',
      cliSessionId: 'native-sparse-turn', chatType: 'p2p', ownerOpenId: 'ou_owner',
      workingDir: dir, createdAt: new Date(from).toISOString(),
    }] as Session[];
    const { evidence } = await collectImprovementEvidence({
      appId: 'cli_fixture', owner: 'ou_owner', from, to,
      groups: [], sessions, read: async () => ({ code: 0, data: { items: [], has_more: false } }),
      signal: new AbortController().signal,
      protection: { redactMessage: raw => raw, sessionHasProtection: () => false },
      sessionReplies: (id, windowFrom, windowTo) => readRecentSessionTurnRepliesPage(dir, id, windowFrom, windowTo),
    });
    const byMessage = new Map(evidence.filter(entry => entry.messageId).map(entry => [entry.messageId!, entry]));
    expect(byMessage.get('om_r100')?.turnIndex).toBeUndefined();
    expect(byMessage.get('om_r99')?.turnIndex).toBe(99);
    expect(byMessage.get('om_r98')?.turnIndex).toBe(98);
    expect(evidence.filter(entry => entry.text === 'Done' && !entry.messageId)).toEqual([]);
  });
});
