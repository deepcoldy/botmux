import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  directDispatchOpeningInput, readDirectDispatchContext, registerDirectDispatch, settleDirectDispatchFailure,
} from '../src/core/dispatch-direct-registration.js';
import {
  canonicalizeDispatchLaunchKickoff, type DispatchLaunchOperationV1,
} from '../src/core/dispatch-launch-contract.js';
import { dispatchReportBindingSecretPath, readDispatchReportBindingSecret } from '../src/core/dispatch-report-binding.js';
import {
  deliverWithDispatchTurnProtocol, dispatchTurnProtocolStorePath, readDispatchReportKickoff,
  resolveDispatchTurnProtocol,
} from '../src/core/dispatch-turn-protocol.js';

const root = 'om_direct';
const sha = `sha256:${'a'.repeat(64)}`;
const operation: DispatchLaunchOperationV1 = {
  schemaVersion: 1, directProtocol: 'v1', dispatchId: `dl_${'a'.repeat(32)}`, owner: 'source',
  sourceLarkAppId: 'cli_parent', targetLarkAppId: 'cli_child', sourceSessionId: 'parent-session',
  sourceTurnId: 'om_parent_turn', chatId: 'oc_child', state: 'root_reserved', rootMessageId: root,
  createdAt: '2026-09-03T10:00:00.000Z', updatedAt: '2026-09-03T10:01:00.000Z', expiresAt: '2026-09-03T11:00:00.000Z',
  requestedOverride: { model: 'model' }, effectiveOverride: { model: 'model' },
  kickoff: canonicalizeDispatchLaunchKickoff({
    title: 'Child task', brief: 'Implement it', sourceDisplay: 'Parent', targetLarkAppId: 'cli_child',
  }),
  launchIdentity: { cliId: 'codex', executable: 'codex', backendType: 'tmux', cliRuntimeDigest: sha,
    existingAppServer: false, codexRpcInput: false, botConfigDigest: sha, policyDigest: sha },
};

describe('authenticated direct dispatch registration', () => {
  let home: string;
  let dataDir: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'direct-dispatch-'));
    dataDir = join(home, 'data');
    mkdirSync(dataDir);
    vi.stubEnv('BOTMUX_DISPATCH_TASK_TREE_CARD_ENABLED', 'false');
  });
  afterEach(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

  const register = (assertSourceTurn = () => {}) => registerDirectDispatch({
    dataDir, operation, parent: { chatId: 'oc_parent', scope: 'thread', rootMessageId: 'om_parent' },
    targetOpenId: 'ou_child', sameTopicSendEnabled: false, assertSourceTurn,
  });
  const registry = () => JSON.parse(readFileSync(join(dataDir, 'orchestrate-dispatch.json'), 'utf8'));
  const protocols = () => JSON.parse(readFileSync(dispatchTurnProtocolStorePath(dataDir), 'utf8'));

  it('binds the parent chat and session, with first kickoff R restricted to the direct opening', async () => {
    expect(readDirectDispatchContext(dataDir, operation, root)).toBeUndefined();
    expect(existsSync(dispatchReportBindingSecretPath(dataDir))).toBe(false);
    await register();
    expect(registry()[root]).toMatchObject({
      orchAppId: 'cli_parent', orchSessionId: 'parent-session', orchChatId: 'oc_parent', targetChatId: 'oc_child',
      targetAppIds: ['cli_child'], bots: ['ou_child'], status: 'dispatched', acceptanceState: 'requested',
      reportBinding: { payload: { targetLarkAppId: 'cli_parent', targetSessionId: 'parent-session',
        targetChatId: 'oc_parent', targetScope: 'thread' } },
    });
    expect(registry()[root]).not.toHaveProperty('attemptAt');
    expect(protocols()[root].payload).toMatchObject({ messageId: root, rootId: root, dispatchRoot: root, reportEpoch: 1 });
    expect(readDirectDispatchContext(dataDir, operation, root)).toContain('--dispatch-root om_direct --dispatch-kickoff om_direct');
    expect(await resolveDispatchTurnProtocol({ dataDir, secret: readDispatchReportBindingSecret(dataDir)!,
      chatId: 'oc_child', appId: 'cli_child', rootId: root, messageId: root, waitMs: 0 })).toBeUndefined();
  });

  it('keeps the brief visible in both input channels and omits host instructions for a zero-injection target', async () => {
    await register();
    const prompt = '角色：backend\n\nReview this change';
    const opening = directDispatchOpeningInput(dataDir, operation, root, prompt, false);
    expect(opening.options.displayText).toBe(prompt);
    expect(opening.options.codexAppText).toBe(prompt);
    expect(opening.options.codexAppApplicationContext).toContain('[派单完成约定]');
    expect(opening.userMessage).toBe(opening.options.codexAppApplicationContext + prompt);
    const zero = directDispatchOpeningInput(dataDir, operation, root, prompt, true);
    expect(zero).toEqual({ userMessage: prompt, options: { displayText: prompt, codexAppText: prompt, codexAppApplicationContext: '' } });
    expect(() => directDispatchOpeningInput(dataDir, operation, 'om_other', prompt, true)).toThrow('registration');
  });

  it('resumes between the two writes without rebuilding binding, kickoff identity, or report history', async () => {
    vi.stubEnv('BOTMUX_DISPATCH_TASK_TREE_CARD_ENABLED', 'true');
    let checks = 0;
    await expect(register(() => { if (++checks === 3) throw new Error('rotated'); })).rejects.toThrow('rotated');
    const initial = registry();
    expect(initial[root].attemptAt).toBe(operation.createdAt);
    expect(existsSync(dispatchTurnProtocolStorePath(dataDir))).toBe(false);
    expect(readDirectDispatchContext(dataDir, operation, root)).toBeUndefined();
    initial[root].lastReport = { status: 'completed', content: 'early report' };
    writeFileSync(join(dataDir, 'orchestrate-dispatch.json'), JSON.stringify(initial));
    await register();
    const original = protocols();
    const secret = readDispatchReportBindingSecret(dataDir)!;
    await deliverWithDispatchTurnProtocol({ dataDir, secret, sourceAppId: 'cli_parent', chatId: 'oc_child',
      targetAppIds: ['cli_child'], rootId: root, protocol: { dispatchRoot: root, resultDelivery: 'relay', sameTopicSendEnabled: false },
      send: async () => 'om_later' });
    await register();
    expect(registry()).toEqual(initial);
    expect(protocols()[root]).toEqual(original[root]);
    expect(protocols().om_later.payload.reportEpoch).toBe(2);
    expect(readDispatchReportKickoff({ dataDir, secret, appId: 'cli_child', chatId: 'oc_child', rootId: root }))
      .toMatchObject({ kind: 'bound', messageId: 'om_later', requiresExact: true });
    expect(readDirectDispatchContext(dataDir, operation, root)).toBeUndefined();
  });

  it('refuses incompatible signed or mutable routing and corrupt records', async () => {
    await register();
    expect(readDirectDispatchContext(dataDir, { ...operation, sourceSessionId: 'other' }, root)).toBeUndefined();
    expect(readDirectDispatchContext(dataDir, { ...operation, chatId: 'oc_other' }, root)).toBeUndefined();
    const initial = registry();
    initial[root].reportBinding.payload.targetChatId = 'oc_child';
    writeFileSync(join(dataDir, 'orchestrate-dispatch.json'), JSON.stringify(initial));
    expect(readDirectDispatchContext(dataDir, operation, root)).toBeUndefined();
    await expect(register()).rejects.toThrow('registry conflict');
    writeFileSync(join(dataDir, 'orchestrate-dispatch.json'), '{');
    expect(readDirectDispatchContext(dataDir, operation, root)).toBeUndefined();
  });

  it('keeps the replacement lifecycle when --into assigns the root to another bot', async () => {
    await register();
    const secret = readDispatchReportBindingSecret(dataDir)!;
    let posted!: () => void;
    let release!: (messageId: string) => void;
    const pending = new Promise<void>(resolve => { posted = resolve; });
    const replacement = deliverWithDispatchTurnProtocol({
      dataDir, secret, sourceAppId: 'cli_parent', chatId: 'oc_child', targetAppIds: ['cli_next'], rootId: root,
      protocol: { dispatchRoot: root, resultDelivery: 'relay', sameTopicSendEnabled: false },
      send: () => new Promise<string>(resolve => { release = resolve; posted(); }),
    });
    const failed: DispatchLaunchOperationV1 = { ...operation, state: 'delivery_unknown', errorCode: 'DELIVERY_UNKNOWN' };
    const initial = registry();
    await pending;
    try {
      await settleDirectDispatchFailure(dataDir, failed);
      expect(registry()).toEqual(initial);
    } finally {
      release('om_next');
      await replacement;
    }
    await settleDirectDispatchFailure(dataDir, failed);
    expect(registry()).toEqual(initial);
    Object.assign(initial[root], { status: 'accepted', acceptanceState: 'accepted',
      lastReport: { status: 'completed', line: 'new task', at: new Date().toISOString() } });
    writeFileSync(join(dataDir, 'orchestrate-dispatch.json'), JSON.stringify(initial));
    await settleDirectDispatchFailure(dataDir, failed);
    expect(registry()).toEqual(initial);
  });

  it('settles a half-written registration only while there is no evidence of progress', async () => {
    let checks = 0;
    await expect(register(() => { if (++checks === 3) throw new Error('rotated'); })).rejects.toThrow('rotated');
    const failed: DispatchLaunchOperationV1 = { ...operation, state: 'failed', errorCode: 'OPERATION_EXPIRED' };
    const initial = registry();
    const reported = { ...initial[root], lastReport: { line: 'received', at: new Date().toISOString() } };
    writeFileSync(join(dataDir, 'orchestrate-dispatch.json'), JSON.stringify({ [root]: reported }));
    await settleDirectDispatchFailure(dataDir, failed);
    expect(registry()[root]).toEqual(reported);
    writeFileSync(join(dataDir, 'orchestrate-dispatch.json'), JSON.stringify(initial));
    await settleDirectDispatchFailure(dataDir, failed);
    expect(registry()[root]).toMatchObject({ status: 'failed', errorCode: 'OPERATION_EXPIRED' });
  });

  it.each([['failed', 'failed', 'failed'], ['delivery_unknown', 'timed_out', 'dispatched']] as const)(
    'settles %s without reporting acceptance', async (state, status, transportState) => {
      await register();
      const failed: DispatchLaunchOperationV1 = { ...operation, state, errorCode: state === 'failed' ? 'POLICY_DENIED' : 'DELIVERY_UNKNOWN' };
      await settleDirectDispatchFailure(dataDir, failed);
      const entry = registry()[root];
      expect(entry).toMatchObject({ status, acceptanceState: status, transportState, errorCode: failed.errorCode });
      await settleDirectDispatchFailure(dataDir, failed);
      expect(registry()[root]).toEqual(entry);
    },
  );
});
