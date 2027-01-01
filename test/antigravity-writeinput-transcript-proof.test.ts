import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { PtyHandle } from '../src/adapters/cli/types.js';

const home = mkdtempSync(join(tmpdir(), 'agy-inband-proof-home-'));
const previousHome = process.env.HOME;
const previousScale = process.env.BOTMUX_TIME_SCALE;
process.env.HOME = home;
process.env.BOTMUX_TIME_SCALE = '0.05';

const { createAntigravityAdapter } = await import('../src/adapters/cli/antigravity.js');

const CLI_HOME = join(home, '.gemini', 'antigravity-cli');
const APP_DATA_REL = 'antigravity-cli/botmux-terminal/test-pane-inband';
const PANE_HOME = join(home, '.gemini', APP_DATA_REL);
const PANE_HISTORY = join(PANE_HOME, 'history.jsonl');

afterAll(() => {
  if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
  if (previousScale === undefined) delete process.env.BOTMUX_TIME_SCALE; else process.env.BOTMUX_TIME_SCALE = previousScale;
  rmSync(home, { recursive: true, force: true });
});

function transcriptPath(cid: string): string {
  return join(PANE_HOME, 'brain', cid, '.system_generated', 'logs', 'transcript_full.jsonl');
}

function userInput(cid: string, payload: string): void {
  const path = transcriptPath(cid);
  mkdirSync(join(path, '..'), { recursive: true });
  appendFileSync(path, JSON.stringify({
    type: 'USER_INPUT',
    source: 'USER_EXPLICIT',
    status: 'DONE',
    content: `<USER_REQUEST>\n${payload}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is now.\n</ADDITIONAL_METADATA>`,
  }) + '\n');
}

function makePty(onEnter: () => void): PtyHandle {
  return {
    write: () => true,
    sendText: () => true,
    sendSpecialKeys: (...keys: string[]) => {
      if (keys[0] === 'Enter') onEnter();
      return true;
    },
  } as unknown as PtyHandle;
}

beforeEach(() => {
  rmSync(CLI_HOME, { recursive: true, force: true });
  mkdirSync(CLI_HOME, { recursive: true });
});

describe('Antigravity writeInput in-band transcript ownership confirmation', () => {
  it('confirms immediately in-band from pane-private transcript USER_INPUT even when history.jsonl lags behind', async () => {
    const cid = randomUUID();
    mkdirSync(PANE_HOME, { recursive: true });
    writeFileSync(PANE_HISTORY, '');

    const adapter = createAntigravityAdapter('/usr/local/bin/agy');
    const args = adapter.buildArgs({
      sessionId: 'test-pane-inband',
      resume: true,
      resumeSessionId: cid,
      reattach: false,
      antigravityStateDir: PANE_HOME,
      antigravityStateName: APP_DATA_REL,
    } as any);
    const logPath = args[args.indexOf('--log-file') + 1]!;
    writeFileSync(logPath, `I1127 10:00:00.000000 1 x.go:1] Streaming conversation ${cid}\n`);

    const payload = '<botmux_reminder>confirm</botmux_reminder>\n<user_message>check transcript proof</user_message>';
    const pty = makePty(() => {
      // Simulate agy writing transcript_full.jsonl before history.jsonl flushes.
      userInput(cid, payload);
    });

    const result = await adapter.writeInput(pty, payload);
    expect(result).toMatchObject({
      submitted: true,
      cliSessionId: cid,
      ownershipProven: true,
    });
  });

  it('still returns submitted: false when neither history.jsonl nor transcript_full.jsonl records the submit', async () => {
    const cid = randomUUID();
    mkdirSync(PANE_HOME, { recursive: true });
    writeFileSync(PANE_HISTORY, '');

    const adapter = createAntigravityAdapter('/usr/local/bin/agy');
    const args = adapter.buildArgs({
      sessionId: 'test-pane-inband',
      resume: true,
      resumeSessionId: cid,
      reattach: false,
      antigravityStateDir: PANE_HOME,
      antigravityStateName: APP_DATA_REL,
    } as any);
    const logPath = args[args.indexOf('--log-file') + 1]!;
    writeFileSync(logPath, `I1127 10:00:00.000000 1 x.go:1] Streaming conversation ${cid}\n`);

    const payload = '<user_message>dropped enter</user_message>';
    const pty = makePty(() => {
      // Neither history.jsonl nor transcript_full.jsonl receives the input.
    });

    const result = await adapter.writeInput(pty, payload);
    expect(result).toMatchObject({ submitted: false });
    expect(typeof (result as { recheck?: unknown }).recheck).toBe('function');
  });
});
