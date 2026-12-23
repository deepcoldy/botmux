import { afterEach, describe, expect, it } from 'vitest';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { drainCodexRollout, type CodexDrainState } from '../src/services/codex-transcript.js';
import {
  bridgeGateInputForTurn,
  bridgePostText,
  shouldSuppressStructuredFallback,
  structuredFallbackKind,
  type BridgeSendMarker,
} from '../src/services/bridge-fallback-gate.js';

const temporaryDirectories: string[] = [];
afterEach(() => {
  for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe('queued Codex result receipts', () => {
  // Redacted incident shape: seven distinct native executions each persisted
  // an empty final_answer followed by task_complete.last_agent_message=null.
  // This proves no silence signal existed; a previous delivered answer must
  // not make those new empty executions look successfully answered.
  it.each(['send', 'transcript'] as const)(
    'keeps native empty answers distinct from explicit silence (%s)', replyDelivery => {
      const directory = mkdtempSync(join(tmpdir(), 'codex-empty-receipts-'));
      temporaryDirectories.push(directory);

      const replay = (finalText: string) => {
        const path = join(directory, finalText ? 'silent.jsonl' : 'empty.jsonl');
        const base = Date.parse('2026-12-23T05:13:00Z');
        const queue = new CodexBridgeQueue(() => base);
        const markers: BridgeSendMarker[] = [{
          sessionId: 'managed-session', turnId: 'previous-request',
          messageId: 'already-delivered', responseKind: 'final',
          deliveryKind: 'current_session_send', sentAtMs: base - 1_000,
          targetChatId: 'chat', targetRootMessageId: 'thread',
        }];
        const outcomes: Array<{ turnId: string; notice: boolean; suppressed: boolean; visibleFinal: string }> = [];
        let offset = 0;
        let state: CodexDrainState | undefined;
        for (let index = 0; index < 7; index++) {
          queue.mark(`receipt-${index}`, `Result receipt ${index}`, base + index);
        }
        for (let index = 0; index < 7; index++) {
          const timestamp = (delta: number) => new Date(base + index * 10_000 + delta).toISOString();
          const nativeTurnId = `native-${index}`;
          appendFileSync(path, [
            { timestamp: timestamp(100), type: 'event_msg',
              payload: { type: 'task_started', turn_id: nativeTurnId } },
            { timestamp: timestamp(200), type: 'response_item',
              payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `Result receipt ${index}` }] } },
            { timestamp: timestamp(300), type: 'response_item',
              payload: { type: 'message', role: 'assistant', phase: 'final_answer',
                content: [{ type: 'output_text', text: finalText }] } },
          ].map(record => JSON.stringify(record) + '\n').join(''));
          const beforeTerminal = drainCodexRollout(path, offset, state);
          queue.ingest(beforeTerminal.events);
          expect(queue.drainEmittable()).toEqual([]);
          appendFileSync(path, JSON.stringify({ timestamp: timestamp(400), type: 'event_msg',
            payload: { type: 'task_complete', turn_id: nativeTurnId, last_agent_message: finalText || null } }) + '\n');
          const terminal = drainCodexRollout(path, beforeTerminal.newOffset, beforeTerminal.state);
          offset = terminal.newOffset;
          state = terminal.state;
          queue.ingest(terminal.events);
          const ready = queue.drainEmittable();
          expect(ready).toHaveLength(1);
          const turn = ready[0]!;
          const input = bridgeGateInputForTurn('managed-session', turn, {
            markTimeMs: turn.markTimeMs, isLocal: turn.isLocal,
            finalText: turn.finalText, terminalStatus: turn.terminalStatus,
          }, 'chat', 'thread');
          const kind = structuredFallbackKind(input, undefined, markers, false, true, replyDelivery);
          const suppressed = shouldSuppressStructuredFallback(kind, input, undefined, markers, false, replyDelivery);
          outcomes.push({
            turnId: turn.turnId,
            notice: kind === 'empty_completed' && !suppressed,
            suppressed,
            visibleFinal: kind === 'final' && !suppressed
              ? bridgePostText(turn.finalText!, false) : '',
          });
        }
        expect(queue.size()).toBe(0);
        expect(outcomes.map(outcome => outcome.turnId)).toEqual(
          Array.from({ length: 7 }, (_, index) => `receipt-${index}`),
        );
        return outcomes;
      };

      const empty = replay('');
      expect(empty.filter(outcome => outcome.notice)).toHaveLength(7);
      const silent = replay('BOTMUX_NOTHING_TO_SEND');
      expect(silent.filter(outcome => outcome.notice)).toEqual([]);
      expect(silent.filter(outcome => outcome.visibleFinal)).toEqual([]);
      expect(silent.every(outcome => outcome.suppressed)).toBe(true);
    },
  );
});
