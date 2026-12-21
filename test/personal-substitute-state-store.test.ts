import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isPersonalSubstituteChatPaused,
  notePersonalSubstituteOwnerSpoke,
  notePersonalSubstituteOwnerSpokeAliases,
  personalSubstituteOwnerSpokeAt,
  setPersonalSubstituteChatPaused,
  notePersonalSubstituteOwnerMessage,
  notePersonalSubstituteOwnerMessageAliases,
  isPersonalSubstituteOwnerMessage,
} from '../src/services/personal-substitute-state-store.js';
import { spawnSyncTsEvalWithRepoImports } from './helpers/ts-runner.js';
import { OutputDeliveryJournal } from '../src/services/output-delivery-journal.js';
import { outputSnapshot } from '../src/services/universal-output-handoff.js';

const NOW = Date.parse('2026-12-20T08:00:00.000Z');

describe('personal substitute per-chat state store', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-personal-substitute-state-'));
    vi.stubEnv('SESSION_DATA_DIR', dir);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('persists manual pause independently per Bot/chat until explicit resume', () => {
    setPersonalSubstituteChatPaused('cli_a', 'oc_1', true);
    expect(isPersonalSubstituteChatPaused('cli_a', 'oc_1')).toBe(true);
    expect(isPersonalSubstituteChatPaused('cli_a', 'oc_2')).toBe(false);
    expect(isPersonalSubstituteChatPaused('cli_b', 'oc_1')).toBe(false);
    setPersonalSubstituteChatPaused('cli_a', 'oc_1', false);
    expect(isPersonalSubstituteChatPaused('cli_a', 'oc_1')).toBe(false);
  });

  it('uses event time, never lets an old replay create a fresh presence window', () => {
    notePersonalSubstituteOwnerSpoke('cli_a', 'oc_1', NOW - 2 * 60 * 60_000, NOW);
    expect(personalSubstituteOwnerSpokeAt('cli_a', 'oc_1')).toBe(NOW - 2 * 60 * 60_000);
    notePersonalSubstituteOwnerSpoke('cli_a', 'oc_1', NOW + 60_000, NOW);
    expect(personalSubstituteOwnerSpokeAt('cli_a', 'oc_1')).toBe(NOW);
  });

  it('updates every owner-presence alias in one mutation', () => {
    notePersonalSubstituteOwnerSpokeAliases('cli_a', ['oc_1', '70001', 'oc_1'], NOW, NOW);
    expect(personalSubstituteOwnerSpokeAt('cli_a', 'oc_1')).toBe(NOW);
    expect(personalSubstituteOwnerSpokeAt('cli_a', '70001')).toBe(NOW);
  });

  it('does not expose the first alias when a later alias encounters a write fault', () => {
    const path = join(dir, 'personal-substitute-state.json');
    notePersonalSubstituteOwnerSpoke('cli_seed', 'oc_seed', NOW, NOW);
    // Controlled interleaving without module mocks: an atomic implementation
    // consumes this iterable before its only write. A per-alias loop performs
    // the first write before iteration resumes and therefore leaves half state.
    const faultAliases = {
      filter(predicate: (value: string) => boolean) {
        return [...faultAliases].filter(predicate);
      },
      *[Symbol.iterator]() {
        yield 'oc_first';
        rmSync(path, { force: true });
        mkdirSync(path);
        yield '70002';
      },
    } as unknown as readonly string[];
    expect(() => notePersonalSubstituteOwnerSpokeAliases('cli_fault', faultAliases, NOW, NOW)).toThrow();
    rmSync(path, { recursive: true });
    expect(personalSubstituteOwnerSpokeAt('cli_fault', 'oc_first')).toBeUndefined();
    expect(personalSubstituteOwnerSpokeAt('cli_fault', '70002')).toBeUndefined();
  });

  it('persists provider message IDs as signature-independent echo evidence', () => {
    notePersonalSubstituteOwnerMessage('cli_a', 'oc_1', 'om_owner_answer', NOW);
    expect(isPersonalSubstituteOwnerMessage('cli_a', 'oc_1', 'om_owner_answer')).toBe(true);
    expect(isPersonalSubstituteOwnerMessage('cli_a', 'oc_other', 'om_owner_answer')).toBe(false);
    expect(isPersonalSubstituteOwnerMessage('cli_b', 'oc_1', 'om_owner_answer')).toBe(false);
  });

  it('merges provider/open chat aliases for the same message without losing either echo key', () => {
    notePersonalSubstituteOwnerMessage('cli_a', 'oc_1', '80001', NOW);
    notePersonalSubstituteOwnerMessage('cli_a', '70001', '80001', NOW);
    expect(isPersonalSubstituteOwnerMessage('cli_a', 'oc_1', '80001')).toBe(true);
    expect(isPersonalSubstituteOwnerMessage('cli_a', '70001', '80001')).toBe(true);
    expect(isPersonalSubstituteOwnerMessage('cli_a', 'oc_other', '80001')).toBe(false);
    const persisted = JSON.parse(readFileSync(join(dir, 'personal-substitute-state.json'), 'utf-8'));
    expect(persisted.ownerMessages.cli_a['80001'].chatIds).toEqual(['70001', 'oc_1']);
  });

  it('keeps a volatile echo fence after write failure and heals storage on read', () => {
    const path = join(dir, 'personal-substitute-state.json');
    // A directory at the file path gives a real read/write failure without mocks.
    mkdirSync(path);
    expect(() => notePersonalSubstituteOwnerMessage('cli_a', 'oc_1', 'om_write_failed', NOW)).toThrow();
    expect(isPersonalSubstituteOwnerMessage('cli_a', 'oc_1', 'om_write_failed')).toBe(true);

    rmSync(path, { recursive: true });
    expect(isPersonalSubstituteOwnerMessage('cli_a', 'oc_1', 'om_write_failed')).toBe(true);
    const persisted = JSON.parse(readFileSync(path, 'utf-8'));
    expect(persisted.ownerMessages.cli_a.om_write_failed).toEqual({ chatId: 'oc_1', sentAt: NOW });
  });

  it('pre-fences every alias before a batch write and heals the complete set after failure', () => {
    const path = join(dir, 'personal-substitute-state.json');
    mkdirSync(path);
    expect(() => notePersonalSubstituteOwnerMessageAliases(
      'cli_a', ['oc_1', '70001'], ['80001', 'om_owner'], NOW,
    )).toThrow();
    for (const chatId of ['oc_1', '70001']) {
      for (const messageId of ['80001', 'om_owner']) {
        expect(isPersonalSubstituteOwnerMessage('cli_a', chatId, messageId)).toBe(true);
      }
    }
    rmSync(path, { recursive: true });
    for (const chatId of ['oc_1', '70001']) {
      for (const messageId of ['80001', 'om_owner']) {
        expect(isPersonalSubstituteOwnerMessage('cli_a', chatId, messageId)).toBe(true);
      }
    }
  });

  it('uses a delivered output-journal receipt as cold-restart echo evidence', async () => {
    const journal = new OutputDeliveryJournal(dir, 'cli_a');
    try {
      const output = {
        type: 'final_output' as const,
        sessionId: 'session_restart', turnId: 'turn_restart', lastUuid: 'uuid_restart', content: 'answer',
      };
      const record = journal.accept(outputSnapshot('cli_a', output), {
        kind: 'im', context: {} as any, chatId: 'oc_1', chatType: 'group',
      });
      expect(journal.claim(record.id, 'owner')).toBe(true);
      await journal.effect(record.id, 'owner', 'substitute-owner-final', async hooks => {
        hooks.beforeProviderEffect();
        hooks.providerRequestStarted();
        return { messageId: 'om_restart_echo', pluginId: 'bridge' };
      });
    } finally {
      journal.close();
    }

    // No personal-substitute-state.json and no volatile entry survive this read.
    expect(isPersonalSubstituteOwnerMessage('cli_a', 'oc_1', 'om_restart_echo')).toBe(true);
    expect(isPersonalSubstituteOwnerMessage('cli_a', 'oc_other', 'om_restart_echo')).toBe(false);
  });

  it('fails closed on a genuinely cold malformed-store read', () => {
    writeFileSync(join(dir, 'personal-substitute-state.json'), '{broken');
    const child = spawnSyncTsEvalWithRepoImports(`
      import { isPersonalSubstituteChatPaused } from './src/services/personal-substitute-state-store.js';
      try {
        const paused = isPersonalSubstituteChatPaused('cli_a', 'oc_1');
        console.log(JSON.stringify({ paused }));
      } catch (error) {
        console.log(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      }
    `, { cwd: process.cwd(), env: { ...process.env, SESSION_DATA_DIR: dir }, encoding: 'utf8' });
    expect(child.status).toBe(0);
    expect(JSON.parse(child.stdout.trim())).toEqual({ error: 'personal_substitute_state_unavailable' });
  });

  it('rejects a syntactically valid but shape-corrupt pause list on a cold read', () => {
    writeFileSync(join(dir, 'personal-substitute-state.json'), JSON.stringify({ paused: { cli_a: 'oc_1' } }));
    expect(() => isPersonalSubstituteChatPaused('cli_a', 'oc_1')).toThrow('personal_substitute_state_unavailable');
  });

  it('retains the last valid paused state if a later disk read is malformed', () => {
    setPersonalSubstituteChatPaused('cli_a', 'oc_1', true);
    writeFileSync(join(dir, 'personal-substitute-state.json'), '{broken');
    expect(isPersonalSubstituteChatPaused('cli_a', 'oc_1')).toBe(true);
  });
});
