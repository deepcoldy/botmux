import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PI_SESSION_STATE_FILE_ENV } from '../src/adapters/cli/pi-turn-boundary-extension.js';
import { readPiSessionStateFile } from '../src/services/pi-transcript.js';

const SID = '55555555-5555-4555-8555-555555555555';
let root: string;
let stateFile: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pi-runtime-state-extension-'));
  stateFile = join(root, 'pi-active-session.json');
  vi.stubEnv(PI_SESSION_STATE_FILE_ENV, stateFile);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('Pi extension native runtime state', () => {
  it('publishes the actual ctx.model selection on session start, model select, and tree navigation', async () => {
    const transcript = join(root, `2027-01-01T00-00-00-000Z_${SID}.jsonl`);
    writeFileSync(transcript, JSON.stringify({ type: 'session', version: 3, id: SID, cwd: root }) + '\n');
    const boundaryUrl = new URL('../src/adapters/cli/pi-turn-boundary-extension.mjs', import.meta.url);
    boundaryUrl.searchParams.set('runtime-state-probe', String(Date.now()));
    const boundary = await import(boundaryUrl.href);
    const handlers = new Map<string, Function>();
    const api = {
      on(name: string, fn: Function) { handlers.set(name, fn); },
      appendEntry() {},
    };
    boundary.default(api);
    const ctx: any = {
      model: { id: 'virtual-V', api: 'pi-virtual' },
      sessionManager: {
        getSessionId: () => SID,
        getSessionFile: () => transcript,
        getEntries: () => [],
        getBranch: () => [],
      },
    };

    handlers.get('session_start')!({ type: 'session_start', reason: 'startup' }, ctx);
    expect(readPiSessionStateFile(stateFile)).toMatchObject({
      sessionId: SID, sessionFile: transcript, runtimeModel: 'virtual-V', reason: 'startup',
    });

    ctx.model = { id: 'model-A', api: 'openai-responses' };
    handlers.get('model_select')!({ type: 'model_select', source: 'set', model: ctx.model }, ctx);
    expect(readPiSessionStateFile(stateFile)).toMatchObject({ runtimeModel: 'model-A', reason: 'model-select' });

    ctx.model = { id: 'virtual-V2', api: 'pi-virtual' };
    handlers.get('session_tree')!({ type: 'session_tree', newLeafId: 'a-a' }, ctx);
    expect(readPiSessionStateFile(stateFile)).toMatchObject({ runtimeModel: 'virtual-V2', reason: 'tree' });

    ctx.model = { id: 'physical-P', api: 'openai-responses' };
    handlers.get('model_select')!({ type: 'model_select', source: 'restore', model: ctx.model }, ctx);
    expect(readPiSessionStateFile(stateFile)).toMatchObject({ runtimeModel: 'physical-P', reason: 'model-restore' });
    expect(readPiSessionStateFile(stateFile)?.sessionFileOffset).toBeGreaterThan(0);
  });
});
