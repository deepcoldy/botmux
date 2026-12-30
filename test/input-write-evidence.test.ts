import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHermesAdapter } from '../src/adapters/cli/hermes.js';
import { createPiAdapter } from '../src/adapters/cli/pi.js';
import { createDoubaoAdapter } from '../src/adapters/cli/doubao.js';
import { createCodebuddyAdapter } from '../src/adapters/cli/codebuddy.js';
import { createClaudeCodeAdapter } from '../src/adapters/cli/claude-code.js';
import { hasAcceptedFrozenWriteEvidence, trackAcceptedPtyWrites } from '../src/utils/input-write-evidence.js';
import { FrozenCliEscalationTracker } from '../src/utils/busy-ready-fallback.js';
import type { CliAdapter, PtyHandle, WriteInputContext } from '../src/adapters/cli/types.js';

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function recordingPty(): PtyHandle & { log: string[] } {
  const log: string[] = [];
  return {
    log,
    write(data: string) { log.push(`write:${data}`); return true; },
    pasteText(text: string) { log.push(`paste:${text}`); return true; },
    sendText(text: string) { log.push(`text:${text}`); return true; },
    sendBracketedPaste(text: string) { log.push(`paste:${text}`); return true; },
    sendSpecialKeys(...keys: string[]) { log.push(`keys:${keys.join(',')}`); return true; },
    captureViewportAsync: async () => ['─'.repeat(60), '❯ Ask Doubao to do anything', '─'.repeat(60)].join('\n'),
  };
}

async function settle(adapter: CliAdapter, pty: PtyHandle, content: string, context?: WriteInputContext) {
  let bytes = 0;
  const tracked = trackAcceptedPtyWrites(pty, accepted => { bytes += accepted; });
  const result = await adapter.writeInput(tracked, content, context);
  return { bytes, result };
}

function decisionAfter(bytes: number) {
  const tracker = new FrozenCliEscalationTracker(() => ({ cooldownMs: 120_000 }));
  tracker.recordForcedReady(1, 0);
  if (hasAcceptedFrozenWriteEvidence(false, bytes)) tracker.recordInputWrite(1, 0);
  return { decision: tracker.escalationDecision(1, 0), armed: tracker.hasArmedEpisode() };
}

describe('bracketed paste without native submit receipts', () => {
  const adapters = [
    createHermesAdapter('/bin/hermes'), createPiAdapter('/bin/pi'),
  ];
  for (const adapter of adapters) {
    describe.each(['keyed', 'raw'] as const)(adapter.id + ' %s', mode => {
      for (const rejected of ['paste', 'enter', 'neither'] as const) {
        it('handles backend acknowledgement for ' + rejected, async () => {
          vi.stubEnv('BOTMUX_TIME_SCALE', '0.01');
          const calls: string[] = [];
          const record = (step: 'paste' | 'enter') => {
            calls.push(step);
            return rejected !== step;
          };
          const pty: PtyHandle = mode === 'keyed'
            ? {
                write: () => { throw new Error('must not resend via raw PTY'); },
                pasteText: () => record('paste'),
                sendSpecialKeys: () => record('enter'),
              }
            : { write: data => record(data === '\r' ? 'enter' : 'paste') };
          const { result, bytes } = await settle(adapter, pty, 'line one\nline two');
          expect(calls).toEqual(rejected === 'paste' ? ['paste'] : ['paste', 'enter']);
          if (rejected === 'neither') expect(result).toBeUndefined();
          else expect(result).toEqual({ submitted: false });
          if (rejected === 'paste') expect(bytes).toBe(0);
          else expect(bytes).toBeGreaterThan(0);
        });
      }
    });
  }
});

describe('frozen escalation uses explicit accepted-write evidence', () => {
  it('does not count Doubao submit-guard refusal with a recheck closure', async () => {
    const adapter = createDoubaoAdapter('/bin/doubao');
    adapter.buildArgs({ sessionId: 's', resume: true, resumeSessionId: '38450922917357570' });
    const pty = recordingPty();
    const { bytes, result } = await settle(adapter, pty, 'guarded', { submitGuard: { current: () => false } });
    expect(result).toMatchObject({ submitted: false, recheck: expect.any(Function) });
    expect(pty.log).toHaveLength(0);
    expect(bytes).toBe(0);
    expect(decisionAfter(bytes)).toEqual({ decision: 'none', armed: true });
  });

  it('does not count CodeBuddy input sanitized to empty', async () => {
    const adapter = createCodebuddyAdapter('/bin/codebuddy');
    const pty = recordingPty();
    const { bytes, result } = await settle(adapter, pty, '\u001b');
    expect(result).toEqual({ submitted: false });
    expect(pty.log).toHaveLength(0);
    expect(bytes).toBe(0);
    expect(decisionAfter(bytes)).toEqual({ decision: 'none', armed: true });
  });

  it.each(['​', '﻿'])('does not count Claude input sanitized to empty before the paste frame (%s)', async input => {
    const adapter = createClaudeCodeAdapter('/bin/claude');
    const pty = recordingPty();
    const { bytes, result } = await settle(adapter, pty, input);
    expect(result).toEqual({ submitted: false });
    expect(pty.log).toHaveLength(0);
    expect(bytes).toBe(0);
    expect(decisionAfter(bytes)).toEqual({ decision: 'none', armed: true });
  });

  it('keeps Claude write-then-confirm evidence even when the final result is unconfirmed with recheck', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pr4722-claude-write-evidence-'));
    dirs.push(root);
    vi.stubEnv('HOME', root);
    vi.stubEnv('BOTMUX_TIME_SCALE', '0.01');
    const adapter = createClaudeCodeAdapter('/bin/claude');
    const pty = recordingPty();
    // Use Claude's real <data>/projects/<cwd>/<session>.jsonl layout. A flat
    // /tmp/<test>/missing.jsonl makes the cross-project fallback scan every
    // sibling in /tmp, which is both unrelated to this unit and unbounded.
    pty.claudeJsonlPath = join(root, '.claude', 'projects', 'test-cwd', 'missing-transcript.jsonl');
    const content = 'bytes left before transcript confirmation';
    const { bytes, result } = await settle(adapter, pty, content);
    expect(result).toMatchObject({ submitted: false, recheck: expect.any(Function) });
    // Real tmux supplies the bracketed-paste body without the old direct-PTY
    // write frame's trailing ESC[201~; the separate Enter is the submit write.
    expect(pty.log[0]).toBe(`paste:${content}`);
    expect(pty.log[1]).toBe('keys:Enter');
    expect(pty.log.every(entry => !entry.includes('\x1b[201~'))).toBe(true);
    expect(bytes).toBeGreaterThan(Buffer.byteLength(content, 'utf8'));
    expect(decisionAfter(bytes)).toEqual({ decision: 'escalate', armed: false });
  });
});
