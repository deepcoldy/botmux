import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { expect, it } from 'vitest';
import { canonicalizeDispatchLaunchKickoff, createDispatchLaunchId, type DispatchLaunchOperationV1 } from '../src/core/dispatch-launch-contract.js';
import { createDispatchLaunchOperationStore } from '../src/core/dispatch-launch-operation-store.js';
import { fetchDaemonIpc } from '../src/core/daemon-ipc-auth.js';
import { deliverWithDispatchTurnProtocol } from '../src/core/dispatch-turn-protocol.js';
import { readDispatchReportBindingSecret } from '../src/core/dispatch-report-binding.js';
import { readProjectGroup } from '../src/services/project-group-store.js';
import { REPORT_SESSION_RELAY_ROUTE } from '../src/core/report-session-relay.js';
import { spawnBunScript } from './helpers/ts-runner.js';

it.each([
  'cross-chat', 'project', 'repo-defaults',
  'project-capacity-failure', 'project-refusal-failure', 'project-delivery-unknown',
])('%s orchestrates through real source and target daemons', async scenario => {
  const projectScenario = scenario.startsWith('project');
  const failureScenario = scenario === 'project-capacity-failure' || scenario === 'project-refusal-failure'
    || scenario === 'project-delivery-unknown';
  const directoryDefaults = scenario === 'repo-defaults' || scenario === 'project-refusal-failure';
  const chatId = projectScenario ? 'oc_parent' : 'oc_child';
  const root = mkdtempSync(join(tmpdir(), 'botmux-direct-daemons-'));
  const dataDir = join(root, 'data');
  const secret = 'test-dashboard-secret';
  mkdirSync(join(root, '.botmux'), { mode: 0o700 });
  writeFileSync(join(root, '.botmux', '.dashboard-secret'), secret, { mode: 0o600 });
  mkdirSync(join(dataDir, 'dashboard-daemons'), { recursive: true });
  const bots = ['cli_source', 'cli_target'].map(app => ({
    name: app, larkAppId: app, larkAppSecret: 'test-' + app, cliId: 'codex', backendType: 'tmux',
    workingDir: root, defaultWorkingDir: root, allowedUsers: app === 'cli_target' && directoryDefaults
      ? ['ou_owner', 'ou_source'] : ['ou_owner'], model: 'default-model', codexRpcInput: false,
    ...(app === 'cli_target' && !directoryDefaults ? { dispatchLaunchPolicy: { schemaVersion: 1, enabled: true,
      allowedSourceAppIds: ['cli_source'], allowedModels: ['chosen-model'], allowedReasoningEfforts: ['high'] } } : {}),
  }));
  const cfg = join(root, 'bots.json');
  writeFileSync(cfg, JSON.stringify(bots));
  const env = { ...process.env, HOME: root, USERPROFILE: root, BOTS_CONFIG: cfg, SESSION_DATA_DIR: dataDir,
    BOTMUX_MULTI_TOPIC_ENABLED: 'true', BOTMUX_DISPATCH_TASK_TREE_CARD_ENABLED: 'false' };
  const nodes = bots.map(bot => {
    const child = spawnBunScript(join(__dirname, 'helpers/direct-dispatch-daemon.ts'), [bot.larkAppId, dataDir, scenario], {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env,
    });
    let output = '';
    child.stdout!.on('data', data => { output += data; });
    child.stderr!.on('data', data => { output += data; });
    const stopped = new Promise<void>(resolve => child.once('exit', () => resolve()));
    const ready = new Promise<{ port: number; sessionId: string; bots: string[] }>((resolve, reject) => {
      child.once('message', resolve);
      child.once('error', reject);
      child.once('exit', code => reject(new Error('fixture exit ' + code + ': ' + output)));
    });
    return { child, ready, stopped, output: () => output };
  });
  const lines = (key: string) => readFileSync(join(dataDir, key + '.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const post = (port: number, path: string, body: unknown) => fetchDaemonIpc(port, path,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, secret);
  try {
    const [source, target] = await Promise.all(nodes.map(n => n.ready));
    expect([source.bots, target.bots]).toEqual([['cli_source'], ['cli_target']]);
    const dispatchId = createDispatchLaunchId();
    const request = {
      schemaVersion: 1, protocol: 'v1', directProtocol: 'v1', dispatchId,
      source: { larkAppId: 'cli_source', sessionId: source.sessionId, turnId: 'om_parentturn' },
      targetLarkAppId: 'cli_target', chatId,
      kickoff: canonicalizeDispatchLaunchKickoff({ title: 'child', brief: 'run task',
        sourceDisplay: 'source', targetLarkAppId: 'cli_target', ...(directoryDefaults ? { workingDir: root } : {}) }),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      requestedOverride: directoryDefaults ? null : { model: 'chosen-model', reasoningEffort: 'high' },
    };
    const path = '/api/sessions/' + source.sessionId + '/dispatch-direct';
    const body = { sessionId: source.sessionId, request, targetOpenId: 'ou_target' };
    const untrusted = await fetch('http://127.0.0.1:' + source.port + path, { method: 'POST',
      body: JSON.stringify({ ...body, originCapability: 'b'.repeat(64), originTurnId: 'om_parentturn' }) });
    expect([401, 403]).toContain(untrusted.status);
    expect(existsSync(join(dataDir, 'seeds.jsonl'))).toBe(false);
    const stale = await post(source.port, path, { ...body, request: { ...request, source: { ...request.source, turnId: 'om_old' } } });
    expect(stale.status).toBe(403);
    const start = post(source.port, path, body).then(r => r.json());
    if (failureScenario) {
      const receipt = await start;
      const rootId = 'om_reserved';
      const state = scenario === 'project-delivery-unknown' ? 'delivery_unknown' : 'failed';
      if (scenario === 'project-refusal-failure') {
        expect(receipt).toMatchObject({ ok: false, errorCode: 'POLICY_DENIED', stage: 'start' });
      } else {
        expect(receipt).toMatchObject({ ok: true, operation: { state, rootMessageId: rootId } });
      }
      for (const ownerLarkAppId of ['cli_source', 'cli_target']) {
        expect(createDispatchLaunchOperationStore({ dataDir, ownerLarkAppId }).get(dispatchId)).toMatchObject({
          state, rootMessageId: rootId,
        });
      }
      const registry = JSON.parse(readFileSync(join(dataDir, 'orchestrate-dispatch.json'), 'utf8'))[rootId];
      expect(registry).toMatchObject({
        status: state === 'failed' ? 'failed' : 'timed_out',
        acceptanceState: state === 'failed' ? 'failed' : 'timed_out',
      });
      const project = readProjectGroup(dataDir, chatId)!;
      expect(project.workstreams).toMatchObject([{ dispatchRoot: rootId,
        status: state === 'failed' ? 'failed' : 'pending', progress: 0 }]);
      expect(project.card?.messageId).toBe(state === 'failed' ? 'om_project_card' : undefined);

      // Replaying either the 200 terminal operation or the definite 409 refusal
      // reconciles the same records without replacing the root or starting a worker.
      await expect(post(source.port, path, body).then(r => r.json())).resolves.toMatchObject({
        ok: true, operation: { state, rootMessageId: rootId },
      });
      expect(readProjectGroup(dataDir, chatId)!.workstreams).toMatchObject([{ dispatchRoot: rootId,
        status: state === 'failed' ? 'failed' : 'pending' }]);
      expect(lines('seeds')).toHaveLength(1);
      expect(existsSync(join(dataDir, 'forks.jsonl'))).toBe(scenario === 'project-delivery-unknown');
      return;
    }
    const held = once(nodes[1].child, 'message');
    const [op] = await Promise.race([
      held as Promise<[Extract<DispatchLaunchOperationV1, { state: 'awaiting_proof' }>]>,
      start.then(r => { throw new Error('start returned before report: ' + JSON.stringify(r)); }),
    ]);
    const rootId = op.rootMessageId;
    expect(op).toMatchObject({ state: 'awaiting_proof', kickoffTurnId: rootId, effectiveOverride: request.requestedOverride });
    const [opening] = lines('forks');
    expect(opening).toMatchObject({ committed: true, turnId: rootId, initialStartPending: true });
    if (scenario === 'repo-defaults') {
      expect(op).not.toHaveProperty('callerUnionId');
      expect(opening.session.workingDir).toBe(realpathSync(root));
      expect(opening.session.dispatchLaunchSpec).toBeUndefined();
    } else {
      expect(op.callerUnionId).toBe('on_parentuser');
      expect(opening.session).toMatchObject({ reasoningEffort: 'high',
        dispatchLaunchSpec: { rootMessageId: rootId, requested: request.requestedOverride, effective: request.requestedOverride } });
    }
    expect(opening.session.queuedPrompt).toBeUndefined();
    expect(opening.session.ownerOpenId).toBeUndefined();
    expect(opening.session.creatorOpenId).toBeUndefined();
    const registry = JSON.parse(readFileSync(join(dataDir, 'orchestrate-dispatch.json'), 'utf8'))[rootId];
    expect(registry).toMatchObject({ targetChatId: chatId, acceptanceState: 'requested', status: 'dispatched',
      targetAppIds: ['cli_target'], bots: ['ou_target'], reportBinding: { payload: {
        targetChatId: 'oc_parent', targetSessionId: source.sessionId, targetLarkAppId: 'cli_source', targetScope: projectScenario ? 'chat' : 'thread',
      } } });
    expect(registry.effectiveRuntime).toBeUndefined();

    const report = (content: string, fields: Record<string, unknown>) => post(target.port, REPORT_SESSION_RELAY_ROUTE,
      { sessionId: op.targetSessionId, dispatchRoot: rootId, content, relayFallback: 'publish', ...fields });
    const reportForms = [[], ['--dispatch-root', rootId], ['--dispatch-root', rootId, '--dispatch-kickoff', rootId]];
    for (const [index, flags] of reportForms.entries()) {
      const cli = spawnBunScript(join(__dirname, '../src/cli.ts'), ['report', ...flags,
        '--session-id', op.targetSessionId, '--status', 'completed', 'report ' + index], {
        env: { ...env, BOTMUX_SESSION_ID: op.targetSessionId, BOTMUX_LARK_APP_ID: 'cli_target',
          BOTMUX_TURN_ID: rootId, BOTMUX_ROOT_MESSAGE_ID: rootId, BOTMUX_CHAT_ID: chatId },
        stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000,
      });
      let stdout = '';
      let stderr = '';
      cli.stdout!.on('data', chunk => { stdout += chunk; });
      cli.stderr!.on('data', chunk => { stderr += chunk; });
      const exitCode = await new Promise(resolve => cli.once('close', resolve));
      expect(exitCode, stdout + stderr).toBe(0);
      const receipt = JSON.parse(stdout.trim().split('\n').at(-1)!);
      expect(receipt).toMatchObject({ success: true, delivery: 'orchestrator-session', viaRegistry: true,
        reportedTo: source.sessionId, recipient: { botAppId: 'cli_source', sessionId: source.sessionId } });
      if (projectScenario) expect(receipt.projectSynced, JSON.stringify(receipt)).toBe(true);
    }
    expect(lines('parent-inputs').map(entry => entry.sessionId)).toEqual(Array(3).fill(source.sessionId));
    nodes[1].child.send('release');
    expect(await start).toMatchObject({ ok: true, operation: { state: 'awaiting_proof', rootMessageId: rootId } });
    expect(await (await post(source.port, path, body)).json()).toMatchObject({ ok: true, operation: { rootMessageId: rootId } });
    if (projectScenario) {
      const projectSync = await post(source.port, '/api/sessions/' + source.sessionId + '/project', {
        action: 'dispatch', dispatchRoot: rootId, title: 'child', directPhase: 'start', status: 'in_progress',
      });
      expect(projectSync.ok, await projectSync.text()).toBe(true);
      expect(readProjectGroup(dataDir, chatId)!.workstreams).toMatchObject([
        { dispatchRoot: rootId, status: 'completed', lastReport: 'report 2' },
      ]);
    }
    expect(lines('seeds')).toHaveLength(1);
    expect(lines('forks')).toHaveLength(1);

    await deliverWithDispatchTurnProtocol({
      dataDir, secret: readDispatchReportBindingSecret(dataDir)!, sourceAppId: 'cli_source', chatId,
      rootId, targetAppIds: ['cli_target'], protocol: {
        dispatchRoot: rootId, resultDelivery: 'relay', sameTopicSendEnabled: false, reportRequiresExact: true,
      }, send: async () => 'om_next',
    });
    for (const flags of [{}, { explicitDispatchRoot: true }, { dispatchKickoffId: rootId }]) {
      expect(await (await report('stale', flags)).json()).toMatchObject({ ok: false, error: 'turn_provenance_stale' });
    }
    expect(lines('parent-inputs')).toHaveLength(3);
  } catch (error) {
    throw new Error(nodes.map(n => n.output().slice(-3500)).join('\n'), { cause: error });
  } finally {
    for (const node of nodes) node.child.kill();
    await Promise.all(nodes.map(n => n.stopped));
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
