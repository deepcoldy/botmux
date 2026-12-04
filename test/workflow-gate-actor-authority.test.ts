import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { artifactRef, makeSavedDefinitionRunEnvelope, publishRunEnvelopeOnce } from '../src/workflows/v3/run-envelope.js';
import { driveV3Run } from '../src/workflows/v3/daemon-run.js';
import { readJournal } from '../src/workflows/v3/journal.js';
import { persistV3StartIntent } from '../src/workflows/v3/start-intent.js';
import { authorizeWorkflowGateActor, workflowGateApproval } from '../src/workflows/v3/human-gate-policy.js';
import { readScheduledTaskFromAuthority } from '../src/core/scheduled-turn-provenance.js';
import { ScheduleAuthorityStore } from '../src/services/schedule-authority-store.js';
import { getBot, registerBot } from '../src/bot-registry.js';
import { canOperate } from '../src/im/lark/event-dispatcher.js';
import { authorizeV3SessionRunMutationRequest } from '../src/workflows/v3/session-relay.js';
import * as scheduler from '../src/core/scheduler.js';
import * as scheduleStore from '../src/services/schedule-store.js';
import { config } from '../src/config.js';
import type { ScheduledTask } from '../src/types.js';

const appId = 'cli_gate_actor_authority';
const chatId = 'oc_gate_actor';
const ownerOpenId = 'ou_gate_owner';
const sessionId = 'sess-gate-owner';
const taskId = 'aabbccdd';
const turnId = `schedule:${taskId}:12345678-1234-1234-1234-123456789abc`;
const capability = 'c'.repeat(64);
const binding = { larkAppId: appId, chatId, rootMessageId: 'om_root', ownerOpenId, sessionId };
const bot = { larkAppId: appId, larkAppSecret: 'fixture', cliId: 'claude-code' as const, workflowAutoApproveHumanGates: true };
const origin = { kind: 'scheduled' as const, taskId, turnId, ownerOpenId, larkAppId: appId, chatId, sessionId };

let root: string;
let base: string;
let dataDir: string;
let authority: ScheduleAuthorityStore;
let previousDataDir: string;
let workerCalls: number;
let cards: number;

function seedRun(runId: string): string {
  const runDir = join(base, runId);
  mkdirSync(runDir, { recursive: true });
  const dag = { runId, nodes: [{ id: 'deploy', type: 'goal', goal: 'do gated work', depends: [], inputs: [], humanGate: { prompt: 'approve?' } }] };
  writeFileSync(join(runDir, 'dag.json'), JSON.stringify(dag));
  writeFileSync(join(runDir, 'spec.json'), JSON.stringify({
    schemaVersion: 1, runId, title: 'saved', requirement: 'r',
    nodes: [{ sketchId: 'deploy', goal: 'g', input_needs: [], expected_outputs: ['result'], acceptance: 'done', risk_gate: true, unknowns: [] }],
  }));
  writeFileSync(join(runDir, 'bots.snapshot.json'), JSON.stringify({
    '': { larkAppId: appId, cliId: 'claude-code', workingDir: root },
  }));
  writeFileSync(join(runDir, 'params.resolved.json'), JSON.stringify({ params: {}, context: {} }));
  writeFileSync(join(runDir, 'definition.snapshot.json'), JSON.stringify({
    schemaVersion: 1, workflowId: 'wf_0123456789abcdef0123456789abcdef', revisionId: `rev_${'a'.repeat(64)}`, humanVersion: 1,
  }));
  publishRunEnvelopeOnce(runDir, makeSavedDefinitionRunEnvelope({
    runId, workflowId: 'wf_0123456789abcdef0123456789abcdef', revisionId: `rev_${'a'.repeat(64)}`, humanVersion: 1,
    createdAt: '2026-11-01T00:00:00.000Z', authorizedAt: '2026-11-01T00:00:00.000Z', chatBinding: binding,
    artifacts: {
      dag: artifactRef(runDir, 'dag.json'), spec: artifactRef(runDir, 'spec.json'),
      botSnapshots: artifactRef(runDir, 'bots.snapshot.json'), resolvedParams: artifactRef(runDir, 'params.resolved.json'),
      definitionSnapshot: artifactRef(runDir, 'definition.snapshot.json'),
    },
  }));
  return runDir;
}

function stamp(runId: string, runDir: string) {
  const approval = workflowGateApproval(bot, origin, binding);
  expect(approval).toBeDefined();
  persistV3StartIntent(runId, runDir, approval);
}

function drive(runId: string) {
  return driveV3Run(runId, {
    baseDir: base,
    loadBots: () => [bot],
    isWorkflowGateActorAllowed: approval => authorizeWorkflowGateActor(approval, {
      canOperate,
      loadScheduledTask: (app, id) => readScheduledTaskFromAuthority(authority, app, id),
    }),
    makeRunNode: () => async req => {
      workerCalls++;
      return { status: 'ok' as const, manifestPath: join(req.outputDir, 'manifest.json') };
    },
    validateManifest: async () => ({ ok: true as const, manifest: { schemaVersion: 1 as const, status: 'ok' as const, summary: '', files: [] } }),
    postGateCard: async () => { cards++; },
  });
}

async function waitForLastStatus(status: string) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const current = authority.getRecord(appId, taskId)?.task;
    if (current?.lastStatus === status) return current;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for schedule status ${status}`);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'workflow-gate-actor-authority-'));
  base = join(root, 'runs');
  dataDir = join(root, 'data');
  previousDataDir = config.session.dataDir;
  config.session.dataDir = dataDir;
  authority = ScheduleAuthorityStore.open(dataDir);
  scheduleStore.setScheduleScope(appId);
  scheduler.setScheduleAuthorityStore(authority);
  scheduler.setOwnerFilter(appId, true);
  const state = registerBot({ ...bot, allowedUsers: [ownerOpenId] });
  state.resolvedAllowedUsers = [ownerOpenId];
  state.resolvedBlockedUsers = [];
  workerCalls = 0;
  cards = 0;
});

afterEach(() => {
  scheduler.stopScheduler();
  scheduler.setScheduleAuthorityStore(null);
  authority.close();
  config.session.dataDir = previousDataDir;
  rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('production workflow gate actor authority', () => {
  it('open-Bot blocklist revocation leaves the next scheduled gate manual', async () => {
    authority.initializeApp(appId, [{
      id: taskId, name: 'periodic', larkAppId: appId, chatId, ownerOpenId, enabled: true,
      prompt: 'p', parsed: { kind: 'interval', minutes: 5, display: 'every 5m' },
    } as ScheduledTask]);
    const runDir = seedRun('blocked-owner');
    stamp('blocked-owner', runDir);
    const state = getBot(appId);
    state.config.allowedUsers = [];
    state.resolvedAllowedUsers = [];
    expect(canOperate(appId, chatId, ownerOpenId)).toBe(true);

    state.config.blockedUsers = [ownerOpenId];
    state.resolvedBlockedUsers = [ownerOpenId];
    expect(canOperate(appId, chatId, ownerOpenId)).toBe(false);
    const outcome = await drive('blocked-owner');
    expect(outcome.reason).toBe('awaitingGate');
    expect(workerCalls).toBe(0);
    expect(cards).toBe(1);
    expect(readJournal(join(runDir, 'journal.ndjson')).filter(event => event.type === 'gateResolved')).toEqual([]);
  });

  it('paused manual authorization cannot approve after real scheduler settlement', async () => {
    authority.initializeApp(appId, []);
    scheduler.addTask({
      id: taskId, name: 'paused', schedule: 'every 5m', prompt: 'p', workingDir: root,
      chatId, larkAppId: appId, owner: { kind: 'human', openId: ownerOpenId },
    });
    expect(scheduler.setEnabled(taskId, false).ok).toBe(true);
    const runDir = seedRun('paused-manual');
    let turnLive = false;
    scheduler.setExecuteCallback(async (_task, context) => {
      assert.equal(scheduler.admitManualRunTurn(taskId, context.runId, turnId, appId), true);
      turnLive = true;
      const decision = authorizeV3SessionRunMutationRequest({
        runId: 'paused-manual', mutation: 'start', trustedHost: false, baseDir: base, selfLarkAppId: appId,
        raw: { sessionId, originCapability: capability },
        session: { receiver: false, chatId, larkAppId: appId, liveOrigin: { capability, turnId } },
        loadScheduledTask: (app, id) => readScheduledTaskFromAuthority(authority, app, id),
        isScheduleOwnerAllowed: (app, owner) => canOperate(app, chatId, owner),
        isScheduledTurnLive: candidate => turnLive && candidate === turnId,
      });
      assert.ok(decision.ok && 'workflowGateOrigin' in decision && decision.workflowGateOrigin);
      const approval = workflowGateApproval(bot, decision.workflowGateOrigin, binding);
      assert.ok(approval);
      persistV3StartIntent('paused-manual', runDir, approval);
      turnLive = false;
    });
    expect(scheduler.runNow(taskId).ok).toBe(true);
    const settled = await waitForLastStatus('ok');
    expect(settled).toMatchObject({ enabled: false, disabledReason: 'manual' });
    expect(settled?.manualRunAuthorization?.turnIds).toContain(turnId);
    expect(turnLive).toBe(false);

    const outcome = await drive('paused-manual');
    expect(outcome.reason).toBe('awaitingGate');
    expect(workerCalls).toBe(0);
    expect(cards).toBe(1);
    expect(readJournal(join(runDir, 'journal.ndjson')).filter(event => event.type === 'gateResolved')).toEqual([]);
  });

  it('auto-completed one-shot keeps the intentional run-lifetime approval', async () => {
    authority.initializeApp(appId, [{
      id: taskId, name: 'once', larkAppId: appId, chatId, ownerOpenId, enabled: false,
      disabledReason: 'once_completed', prompt: 'p',
      parsed: { kind: 'once', runAt: '2026-11-01T00:00:00.000Z', display: 'once' },
    } as ScheduledTask]);
    const runDir = seedRun('completed-once');
    stamp('completed-once', runDir);
    const outcome = await drive('completed-once');
    expect(outcome).toMatchObject({ reason: 'terminal', runStatus: 'succeeded' });
    expect(workerCalls).toBe(1);
    expect(cards).toBe(0);
    expect(readJournal(join(runDir, 'journal.ndjson')).filter(event => event.type === 'gateResolved'))
      .toMatchObject([{ resolution: 'approved', automaticApproval: origin }]);
  });
});
