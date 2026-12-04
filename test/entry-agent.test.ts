import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseEntryAgent } from '../src/core/entry-agent.js';
import { resolveEntryAgent } from '../src/core/resolve-entry-agent.js';
import { resolveSessionLaunchModel } from '../src/core/session-model.js';

describe('entry Agent routing', () => {
  it('preserves the wrapper variant and keeps a direct selection on CLI defaults', () => {
    expect(parseEntryAgent(null)).toBeUndefined();
    expect(() => parseEntryAgent({ kind: 'cli', selectionKey: 'not-a-cli' })).toThrow();
    const agent = parseEntryAgent({ kind: 'cli', selectionKey: 'forge-x-traex' })!;
    const snapshot = resolveEntryAgent(agent);
    expect(snapshot).toMatchObject({ cliId: 'traex', entryId: 'forge-x-traex', cliLaunchMode: 'forge-traex', model: null });
    expect(resolveSessionLaunchModel({ session: { cliId: 'traex', cliLaunchSnapshot: snapshot } },
      { cliId: 'traex', model: 'bot-only' })).toBeUndefined();
  });

  it('reads each new session’s template and keeps older snapshots usable after edit and deletion', () => {
    const dir = mkdtempSync(join(tmpdir(), 'entry-agent-'));
    try {
      const path = join(dir, 'agents.json');
      const agent = parseEntryAgent({ kind: 'template', agentId: 'ag_entrytest' })!;
      const write = (model: string) => writeFileSync(path, JSON.stringify({ version: 1,
        agents: [{ id: 'ag_entrytest', name: 'Entry template', exec: { cliId: 'claude-code', model, configDir: '~/profile' } }],
      }));
      write('first-model');
      const snapshot = resolveEntryAgent(agent, path);
      expect(snapshot).toMatchObject({ model: 'first-model', cliConfigDir: '~/profile' });
      write('second-model');
      expect(resolveEntryAgent(agent, path).model).toBe('second-model');
      writeFileSync(path, JSON.stringify({ version: 1, agents: [] }));
      expect(() => resolveEntryAgent(agent, path)).toThrow(/ag_entrytest/);
      expect(resolveSessionLaunchModel({ session: { cliId: 'claude-code', cliLaunchSnapshot: snapshot } },
        { cliId: 'claude-code', model: 'other-model' })).toBe('first-model');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
