import './helpers/require-fenced-data-dir.js';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const faultState = vi.hoisted(() => ({
  failStateRenameWithEio: false,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    renameSync: (oldPath: Parameters<typeof actual.renameSync>[0], newPath: Parameters<typeof actual.renameSync>[1]) => {
      if (
        faultState.failStateRenameWithEio
        && typeof newPath === 'string'
        && /bot-memory-state-[a-f0-9]+\.json$/.test(newPath)
      ) {
        const err = Object.assign(new Error('EIO: simulated state rename failure'), { code: 'EIO' });
        throw err;
      }
      return actual.renameSync(oldPath, newPath);
    },
  };
});

import { __testOnly_resetBotRegistry, loadBotConfigs, registerBot } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import {
  __botMemoryCompilerBridge,
  addBotMemoryNote,
  approveBotMemoryProposal,
  compileBotMemory,
  enableBotMemory,
  getBotMemoryProposal,
  registerBotMemoryProposalHooks,
  rejectBotMemoryProposal,
  type BotMemoryOptions,
} from '../src/services/bot-memory.js';

describe('bot-memory proposal/state two-file settlement recovery (EIO fault injection)', () => {
  const APP_ID = 'cli_mem_eio_recovery';
  let sandbox = '';
  let homeDir = '';
  let dataDir = '';
  let stateDir = '';
  let prevBotsConfigEnv: string | undefined;
  let prevBots: typeof config.bots;

  const makeOpts = (extra: Partial<BotMemoryOptions> = {}): BotMemoryOptions => ({
    homeDir,
    dataDir,
    stateDir,
    ...extra,
  });

  beforeEach(() => {
    faultState.failStateRenameWithEio = false;
    sandbox = mkdtempSync(join(tmpdir(), 'bot-memory-eio-'));
    homeDir = join(sandbox, 'home');
    dataDir = join(sandbox, 'data');
    stateDir = join(sandbox, 'state');
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const botsConfigPath = join(sandbox, 'bots.json');
    const botList = [
      {
        name: 'eio-bot',
        cliId: 'codex',
        larkAppId: APP_ID,
        larkAppSecret: 'secret',
      },
    ];
    writeFileSync(botsConfigPath, JSON.stringify(botList), 'utf8');
    prevBotsConfigEnv = process.env.BOTS_CONFIG;
    process.env.BOTS_CONFIG = botsConfigPath;
    prevBots = config.bots;
    config.bots = botList;
    __testOnly_resetBotRegistry();
    registerBotMemoryProposalHooks(null);
    for (const bot of loadBotConfigs()) {
      registerBot(bot);
    }
  });

  afterEach(() => {
    faultState.failStateRenameWithEio = false;
    if (prevBotsConfigEnv === undefined) {
      delete process.env.BOTS_CONFIG;
    } else {
      process.env.BOTS_CONFIG = prevBotsConfigEnv;
    }
    config.bots = prevBots;
    __testOnly_resetBotRegistry();
    registerBotMemoryProposalHooks(null);
    rmSync(sandbox, { recursive: true, force: true });
  });

  it('reconciles approve settlement into state when state.json rename fails with EIO after proposal.json succeeds', async () => {
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const wikiRoot = enabled.root!;
    const note = await addBotMemoryNote(APP_ID, { title: 'EIO 审批便签', body: '用于测试 approve 状态分裂自愈。' }, makeOpts());
    const compiled = await compileBotMemory(APP_ID, makeOpts({
      analyzerFactory: () => ({
        async analyze() {
          return JSON.stringify({
            operations: [{
              action: 'create',
              category: 'decision',
              title: 'Approve EIO Recovery',
              body: '落盘后 state rename 失败必须自愈。',
              sources: [`inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`],
            }],
            consumedInbox: [note.path],
            consumedTraces: [],
            skippedTraces: [],
          });
        },
      }),
    }));
    const proposal = compiled.overview.pendingProposal!;
    const inboxKey = proposal.processedInboxKeys![0]!;

    // Inject EIO on state.json rename while letting proposal.json rename succeed.
    faultState.failStateRenameWithEio = true;
    await expect(
      approveBotMemoryProposal(APP_ID, proposal.id, makeOpts({ resolvedBy: 'dashboard' })),
    ).rejects.toThrow();
    faultState.failStateRenameWithEio = false;

    // Proposal store recorded applied + pendingSettlement; wiki & archive already mutated.
    expect(getBotMemoryProposal(APP_ID, proposal.id, makeOpts())?.status).toBe('applied');
    expect(existsSync(join(wikiRoot, proposal.changes[0]!.path))).toBe(true);
    expect(readdirSync(join(wikiRoot, 'inbox', 'archive')).some((n) => n.endsWith('.md'))).toBe(true);

    // Even before any new write, readBotMemoryState reconciles processedInbox from pendingSettlement.
    const reconciled = __botMemoryCompilerBridge.readBotMemoryState(stateDir, APP_ID);
    expect(reconciled.processedInbox).toContain(inboxKey);
    expect(reconciled.lastCompiledAt).toBeTruthy();

    // Next state update persists reconciled ledger to state.json and clears pendingSettlement.
    await __botMemoryCompilerBridge.updateBotMemoryStateLocked(stateDir, APP_ID, 1_000, () => undefined);
    const hash = createHash('sha256').update(APP_ID).digest('hex').slice(0, 16);
    const rawState = JSON.parse(readFileSync(join(stateDir, `bot-memory-state-${hash}.json`), 'utf8'));
    const rawProposalStore = JSON.parse(readFileSync(join(stateDir, `bot-memory-proposal-${hash}.json`), 'utf8'));
    expect(rawState.processedInbox).toContain(inboxKey);
    expect(rawState.lastSettledProposalId).toBe(proposal.id);
    expect(rawProposalStore.pendingSettlement ?? null).toBeNull();
  });

  it('reconciles reject settlement into state so skippedInbox suppression survives state.json EIO', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    const note = await addBotMemoryNote(APP_ID, { title: 'EIO 拒绝便签', body: '拒绝后即使 state 写入失败也不能重复弹提案。' }, makeOpts());
    let analyzeCalls = 0;
    const analyzerFactory = () => ({
      async analyze() {
        analyzeCalls += 1;
        return JSON.stringify({
          operations: [{
            action: 'create',
            category: 'topic',
            title: 'Reject EIO Recovery',
            body: '拒绝后应抑制重复提炼。',
            sources: [`inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`],
          }],
          consumedInbox: [note.path],
          consumedTraces: [],
          skippedTraces: [],
        });
      },
    });

    const compiled = await compileBotMemory(APP_ID, makeOpts({ analyzerFactory }));
    expect(analyzeCalls).toBe(1);
    const proposal = compiled.overview.pendingProposal!;
    const inboxKey = proposal.processedInboxKeys![0]!;

    // Inject EIO on state.json rename during reject.
    faultState.failStateRenameWithEio = true;
    await expect(
      rejectBotMemoryProposal(APP_ID, proposal.id, makeOpts({ resolvedBy: 'dashboard' })),
    ).rejects.toThrow();
    faultState.failStateRenameWithEio = false;

    expect(getBotMemoryProposal(APP_ID, proposal.id, makeOpts())?.status).toBe('rejected');

    // Re-running compile without modifying the note MUST honor skippedInbox and NOT create a new proposal.
    const nextCompile = await compileBotMemory(APP_ID, makeOpts({ analyzerFactory }));
    expect(analyzeCalls).toBe(1);
    expect(nextCompile.overview.pendingProposal).toBeNull();

    // State file is now reconciled on disk and pendingSettlement is cleared.
    const hash = createHash('sha256').update(APP_ID).digest('hex').slice(0, 16);
    const rawState = JSON.parse(readFileSync(join(stateDir, `bot-memory-state-${hash}.json`), 'utf8'));
    const rawProposalStore = JSON.parse(readFileSync(join(stateDir, `bot-memory-proposal-${hash}.json`), 'utf8'));
    expect(rawState.skippedInbox).toContain(inboxKey);
    expect(rawState.lastSettledProposalId).toBe(proposal.id);
    expect(rawProposalStore.pendingSettlement ?? null).toBeNull();
  });
});
