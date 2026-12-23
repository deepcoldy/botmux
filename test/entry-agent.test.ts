import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseEntryAgent, selectEntryAgent, type EntryAgent, type EntryAgentChoice } from '../src/core/entry-agent.js';
import { resolveEntryAgent } from '../src/core/resolve-entry-agent.js';
import { resolveSessionLaunchModel } from '../src/core/session-model.js';

describe('entry Agent routing', () => {
  it('preserves the wrapper variant and keeps a direct selection on CLI defaults', () => {
    expect(parseEntryAgent(null)).toBeUndefined();
    expect(() => parseEntryAgent({ kind: 'cli', selectionKey: 'not-a-cli' })).toThrow();
    const agent = parseEntryAgent({ kind: 'cli', selectionKey: 'forge-x-traex' })!;
    const snapshot = resolveEntryAgent(selectEntryAgent(agent)!);
    expect(snapshot).toMatchObject({ cliId: 'traex', entryId: 'forge-x-traex', cliLaunchMode: 'forge-traex', model: null });
    expect(resolveSessionLaunchModel({ session: { cliId: 'traex', cliLaunchSnapshot: snapshot } },
      { cliId: 'traex', model: 'bot-only' })).toBeUndefined();
  });

  it('reads each new session’s template and keeps older snapshots usable after edit and deletion', () => {
    const dir = mkdtempSync(join(tmpdir(), 'entry-agent-'));
    try {
      const path = join(dir, 'agents.json');
      const agent = selectEntryAgent(parseEntryAgent({ kind: 'template', agentId: 'ag_entrytest' })!)!;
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

  it('validates template effort and config dir against the selected CLI, with a valid pair as positive control', () => {
    const dir = mkdtempSync(join(tmpdir(), 'entry-agent-validate-'));
    try {
      const path = join(dir, 'agents.json');
      const ref = { kind: 'template', agentId: 'ag_validate' } as const;
      const writeExec = (exec: Record<string, string>) => writeFileSync(path, JSON.stringify({
        version: 1,
        agents: [{ id: 'ag_validate', name: 'Validate template', exec }],
      }));

      // Positive control: a level the CLI/model table accepts and a supported
      // config dir are frozen onto the snapshot.
      writeExec({ cliId: 'claude-code', model: 'claude-sonnet-4', reasoningEffort: 'high', configDir: '~/profile' });
      expect(resolveEntryAgent(ref, path)).toMatchObject({
        cliId: 'claude-code', reasoningEffort: 'high', cliConfigDir: '~/profile',
      });

      // An effort outside the fixed level set is rejected at new-session resolution.
      writeExec({ cliId: 'claude-code', model: 'claude-sonnet-4', reasoningEffort: 'bogus-level', configDir: '' });
      expect(() => resolveEntryAgent(ref, path)).toThrow(/Invalid reasoning effort for entry Agent claude-code: bogus-level/);

      // A real level the model's capability table does not support is rejected too.
      writeExec({ cliId: 'claude-code', model: 'claude-haiku-4-5', reasoningEffort: 'xhigh', configDir: '' });
      expect(() => resolveEntryAgent(ref, path)).toThrow(/Invalid reasoning effort for entry Agent/);

      // configDir is only honored by claude-code.
      writeExec({ cliId: 'traex', model: '', reasoningEffort: '', configDir: '/tmp/entry-profile' });
      expect(() => resolveEntryAgent(ref, path)).toThrow(/Unsupported CLI config directory for traex/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('weighted entry Agent routing', () => {
  const codex = { kind: 'cli', selectionKey: 'codex' } as const;
  const agy = { kind: 'cli', selectionKey: 'antigravity' } as const;
  const traex = { kind: 'cli', selectionKey: 'traex' } as const;
  const candidate = (agent: EntryAgentChoice, weight: number) => ({ agent, weight });
  const pool = [candidate(codex, 5), candidate(agy, 3), candidate(traex, 2)];
  const groups = [{ chatId: 'oc_team', candidates: [candidate(traex, 1)] }];
  const rule: EntryAgent = { kind: 'weighted', candidates: pool, groups };

  it('uses relative weights with disjoint intervals and replaces the pool for an exact group', () => {
    const draws = [0, .499, .5, .799, .8, .999];
    expect(draws.map(draw => selectEntryAgent(rule, 'oc_other', () => draw)))
      .toEqual([codex, codex, agy, agy, traex, traex]);
    expect(selectEntryAgent(rule, undefined, () => 0)).toEqual(codex);
    expect(selectEntryAgent(rule, 'oc_team', () => 0)).toEqual(traex);
  });

  it('inherits on unmatched groups when only overrides are configured and leaves old single rules deterministic', () => {
    const onlyGroup = parseEntryAgent({ kind: 'weighted', candidates: [], groups })!;
    const noDraw = () => { throw new Error('unexpected draw'); };
    expect(selectEntryAgent(onlyGroup, undefined, noDraw)).toBeUndefined();
    expect(selectEntryAgent(onlyGroup, 'oc_other', noDraw)).toBeUndefined();
    expect(selectEntryAgent(codex, 'oc_team', noDraw)).toEqual(codex);
  });

  it('normalizes aliases and group IDs, and rejects ambiguous or invalid distributions', () => {
    expect(parseEntryAgent({ kind: 'weighted', candidates: [], groups: [
      { chatId: ' oc_team ', candidates: [candidate({ kind: 'cli', selectionKey: ' traecli ' }, 1)] },
    ] })).toEqual({ kind: 'weighted', candidates: [], groups });
    for (const candidates of [
      [], null, [candidate(codex, 0)], [candidate(codex, -1)], [candidate(codex, 1.1)],
      [candidate(codex, Infinity)], [candidate(codex, Number.MAX_SAFE_INTEGER), candidate(traex, 1)],
      [candidate(traex, 1), candidate({ kind: 'cli', selectionKey: 'traecli' }, 1)],
      [{ agent: rule, weight: 1 }], [{ agent: null, weight: 1 }],
    ]) expect(() => parseEntryAgent({ kind: 'weighted', candidates })).toThrow();
    for (const overrides of [null, [null], [...groups, ...groups],
      [{ chatId: 'oc_team', candidates: [] }], [{ chatId: 'not-a-chat-id', candidates: pool }],
    ]) expect(() => parseEntryAgent({ ...rule, groups: overrides })).toThrow();
  });
});
