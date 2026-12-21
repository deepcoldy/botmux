import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hasProgressBridgeReplyMarker } from '../src/services/bridge-reply-marker.js';

let dataDir: string;
let sessionDir: string;
const sessionId = 'session-1';
const turnId = 'om_turn_progress';

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-progress-marker-'));
  sessionDir = join(dataDir, 'turn-sends');
  mkdirSync(sessionDir, { recursive: true });
});

afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

function writeMarkers(markers: unknown[]): void {
  writeFileSync(join(sessionDir, `${sessionId}.jsonl`), `${markers.map(marker => JSON.stringify(marker)).join('\n')}\n`);
}

describe('hasProgressBridgeReplyMarker', () => {
  it('accepts an exact-turn progress send', () => {
    writeMarkers([
      { sentAtMs: 1, turnId, responseKind: 'progress', messageId: 'om_progress' },
    ]);
    expect(hasProgressBridgeReplyMarker({ dataDir, sessionId, turnId })).toBe(true);
  });

  it('accepts unified-card progress evidence and ignores finals/auxiliary', () => {
    writeMarkers([
      { sentAtMs: 1, turnId, responseKind: 'final', messageId: 'om_final' },
      { sentAtMs: 2, turnId, responseKind: 'auxiliary', messageId: 'om_aux' },
      { sentAtMs: 3, turnId, replyCardResponseKind: 'progress', messageId: 'om_card' },
    ]);
    expect(hasProgressBridgeReplyMarker({ dataDir, sessionId, turnId })).toBe(true);
  });

  it('does not borrow progress from another turn or dispatch attempt', () => {
    writeMarkers([
      { sentAtMs: 1, turnId: 'om_other', responseKind: 'progress' },
      { sentAtMs: 2, turnId, dispatchAttempt: 1, responseKind: 'progress' },
    ]);
    expect(hasProgressBridgeReplyMarker({ dataDir, sessionId, turnId, dispatchAttempt: 2 })).toBe(false);
  });

  it('does not borrow an unattempted initial progress marker for a retry', () => {
    writeMarkers([{ sentAtMs: 1, turnId, responseKind: 'progress' }]);
    expect(hasProgressBridgeReplyMarker({ dataDir, sessionId, turnId, dispatchAttempt: 2 })).toBe(false);
  });

  it('does not borrow a numbered retry progress marker for the unattempted initial turn', () => {
    writeMarkers([{ sentAtMs: 1, turnId, dispatchAttempt: 1, responseKind: 'progress' }]);
    expect(hasProgressBridgeReplyMarker({ dataDir, sessionId, turnId })).toBe(false);
  });

  it('returns false when the journal is absent or malformed', () => {
    expect(hasProgressBridgeReplyMarker({ dataDir, sessionId: 'missing', turnId })).toBe(false);
    writeFileSync(join(sessionDir, `${sessionId}.jsonl`), '{not json}\n');
    expect(hasProgressBridgeReplyMarker({ dataDir, sessionId, turnId })).toBe(false);
  });
});
