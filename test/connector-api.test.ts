import { createServer, type Server } from 'node:http';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendTriggerLog } from '../src/services/trigger-log-store.js';

let server: Server | null = null;
let baseUrl = '';
let dataDir = '';
let prevDataDir: string | undefined;

async function startConnectorApi(): Promise<void> {
  const { handleConnectorApi } = await import('../src/dashboard/connector-api.js');
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    if (await handleConnectorApi(req, res, url)) return;
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('bad test server address');
  baseUrl = `http://127.0.0.1:${addr.port}`;
}

async function json(res: Response): Promise<any> {
  return res.json();
}

async function seedLegacyWorkflowConnector(): Promise<any> {
  const { createWebhookSecret } = await import('../src/services/webhook-key.js');
  const { upsertConnector } = await import('../src/services/connector-store.js');
  const secret = createWebhookSecret('legacy-workflow-secret');
  return upsertConnector({
    id: 'conn_legacy_workflow',
    name: 'Legacy report',
    enabled: true,
    verify: {
      type: 'token',
      secretRef: secret.ref,
      signatureHeader: 'x-botmux-signature',
      timestampHeader: 'x-botmux-timestamp',
      nonceHeader: 'x-botmux-nonce',
      toleranceSeconds: 300,
    },
    target: {
      mode: 'fixed',
      kind: 'workflow',
      botId: 'app1',
      chatId: 'oc_legacy',
      workflowId: 'weekly-report',
    },
    promptEnvelope: {
      sourceName: 'legacy-report',
      headerAllowlist: [],
      includeRawText: false,
      maxBodyBytes: 1024,
    },
    loggingPolicy: { storePayload: false, storeHeaders: false, retentionDays: 14 },
    lifecycleExtractors: null,
    createdAt: '2026-07-01T00:00:00.000Z',
    updatedAt: '2026-07-01T00:00:00.000Z',
  });
}

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-connector-api-'));
  prevDataDir = process.env.SESSION_DATA_DIR;
  process.env.SESSION_DATA_DIR = dataDir;
  await startConnectorApi();
});

afterEach(async () => {
  if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
  server = null;
  if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
  else process.env.SESSION_DATA_DIR = prevDataDir;
  vi.restoreAllMocks();
});

describe('connector-api write routes', () => {
  it('rejects reserved connector id "plugin" case-insensitively without persisting secret', async () => {
    for (const badId of ['plugin', 'PLUGIN', ' Plugin ']) {
      const res = await fetch(`${baseUrl}/api/connectors`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: badId,
          name: 'Reserved collision test',
          target: { mode: 'fixed', kind: 'turn', botId: 'app1', chatId: 'oc_1' },
        }),
      });
      expect(res.status).toBe(400);
      expect(await json(res)).toMatchObject({ ok: false, error: 'reserved_connector_id' });
    }
    expect((await json(await fetch(`${baseUrl}/api/connectors`))).connectors).toEqual([]);
    expect((await json(await fetch(`${baseUrl}/api/webhook-secrets`))).secrets).toEqual([]);

    const okRes = await fetch(`${baseUrl}/api/connectors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'plugin-demo',
        name: 'Non-reserved id',
        target: { mode: 'fixed', kind: 'turn', botId: 'app1', chatId: 'oc_1' },
      }),
    });
    expect(okRes.status).toBe(201);
  });

  it('allows PUT maintenance and secret rotation on a persisted reserved-id connector while still blocking creates', async () => {
    const { createWebhookSecret } = await import('../src/services/webhook-key.js');
    const { upsertConnector, getConnector } = await import('../src/services/connector-store.js');
    const secret = createWebhookSecret('legacy-plugin-secret');
    // Simulate a connector persisted before the id reservation shipped.
    upsertConnector({
      id: 'plugin',
      name: 'Before',
      enabled: true,
      verify: {
        type: 'token',
        secretRef: secret.ref,
        signatureHeader: 'x-botmux-signature',
        timestampHeader: 'x-botmux-timestamp',
        nonceHeader: 'x-botmux-nonce',
        toleranceSeconds: 300,
      },
      target: { mode: 'fixed', kind: 'turn', botId: 'app1', chatId: 'oc_legacy' },
      promptEnvelope: { sourceName: 'legacy', headerAllowlist: [], includeRawText: false, maxBodyBytes: 1024 },
      loggingPolicy: { storePayload: false, storeHeaders: false, retentionDays: 14 },
      lifecycleExtractors: null,
      createdAt: '2026-07-01T00:00:00.000Z',
      updatedAt: '2026-07-01T00:00:00.000Z',
    });

    const renameRes = await fetch(`${baseUrl}/api/connectors/plugin`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'After' }),
    });
    expect(renameRes.status, await renameRes.clone().text()).toBe(200);
    expect(getConnector('plugin')?.name).toBe('After');
    expect(getConnector('plugin')?.id).toBe('plugin');

    const rotateRes = await fetch(`${baseUrl}/api/connectors/plugin`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rotateSecret: true }),
    });
    expect(rotateRes.status, await rotateRes.clone().text()).toBe(200);
    const rotatedBody = await json(rotateRes);
    expect(rotatedBody.secret).toBeTruthy();
    expect(rotatedBody.webhookUrl).toContain('/webhook/plugin/');

    // Uppercase persisted id is maintained under its exact id as well.
    upsertConnector({
      ...(getConnector('plugin') as any),
      id: 'PLUGIN',
      name: 'Upper Before',
    });
    const upperPut = await fetch(`${baseUrl}/api/connectors/PLUGIN`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Upper After' }),
    });
    expect(upperPut.status, await upperPut.clone().text()).toBe(200);
    expect(getConnector('PLUGIN')?.name).toBe('Upper After');

    // Creates/renames onto the reserved id remain blocked.
    const createRes = await fetch(`${baseUrl}/api/connectors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'plugin',
        name: 'New attempt',
        target: { mode: 'fixed', kind: 'turn', botId: 'app1', chatId: 'oc_1' },
      }),
    });
    expect(createRes.status).toBe(400);
    expect(await json(createRes)).toMatchObject({ ok: false, error: 'reserved_connector_id' });
  });

  it('rejects new workflow connectors without retaining a connector or generated secret', async () => {
    const res = await fetch(`${baseUrl}/api/connectors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Retired workflow target',
        target: {
          mode: 'fixed',
          kind: 'workflow',
          botId: 'app1',
          chatId: 'oc_1',
          workflowId: 'weekly-report',
        },
      }),
    });

    expect(res.status).toBe(400);
    expect(await json(res)).toMatchObject({
      ok: false,
      error: 'legacy_workflow_connector_creation_disabled',
    });
    expect((await json(await fetch(`${baseUrl}/api/connectors`))).connectors).toEqual([]);
    expect((await json(await fetch(`${baseUrl}/api/webhook-secrets`))).secrets).toEqual([]);
  });

  it('stores, preserves and clears the entry agent for one connector', async () => {
    const agent = { kind: 'cli', selectionKey: 'traex' };
    const save = (url: string, method: string, body: unknown) => fetch(url, {
      method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const created = await json(await save(`${baseUrl}/api/connectors`, 'POST', {
      name: 'Deploy', target: { kind: 'turn', mode: 'dynamic', botId: 'app1', agent: { kind: 'cli', selectionKey: ' traecli ' } },
    }));
    expect(created.connector.target.agent).toEqual(agent);
    const url = `${baseUrl}/api/connectors/${created.connector.id}`;
    expect((await json(await save(url, 'PUT', { name: 'Deployments' }))).connector.target.agent).toEqual(agent);
    const invalid = await save(url, 'PUT', { target: { agent: { kind: 'cli', selectionKey: 'unknown-cli' } } });
    expect(invalid.status).toBe(400);
    expect((await json(await fetch(url))).connector.target.agent).toEqual(agent);
    const weighted = { kind: 'weighted', candidates: [{ agent, weight: 2 }], groups: [
      { chatId: 'oc_ops', candidates: [{ agent: { kind: 'cli', selectionKey: 'codex' }, weight: 3 }] },
    ] };
    expect((await json(await save(url, 'PUT', { target: { agent: weighted } }))).connector.target.agent).toEqual(weighted);
    const badGroup = { chatId: 'oc_ops', candidates: [{ agent: { kind: 'template', agentId: 'ag_deleted' }, weight: 1 }] };
    expect((await save(url, 'PUT', { target: { agent: { ...weighted, groups: [badGroup] } } })).status).toBe(400);
    expect((await json(await save(url, 'PUT', { enabled: false }))).connector.target.agent).toEqual(weighted);
    expect((await json(await save(url, 'PUT', { target: { agent: null } }))).connector.target.agent).toBeUndefined();
  });

  it('stores, preserves and clears the working directory root of a turn connector', async () => {
    const root = mkdtempSync(join(tmpdir(), 'connector-wd-root-'));
    const save = (url: string, method: string, body: unknown) => fetch(url, {
      method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const fixedTarget = { kind: 'turn', mode: 'fixed', botId: 'app1', chatId: 'oc_patrol' };
    const created = await json(await save(`${baseUrl}/api/connectors`, 'POST', { name: 'Patrol', target: fixedTarget }));
    expect(created.connector.target.workingDirRoot).toBeUndefined();
    const url = `${baseUrl}/api/connectors/${created.connector.id}`;
    expect((await json(await save(url, 'PUT', { target: { workingDirRoot: root } }))).connector.target)
      .toEqual({ ...fixedTarget, workingDirRoot: root });
    expect((await json(await save(url, 'PUT', { name: 'Patrol dispatch' }))).connector.target.workingDirRoot).toBe(root);
    expect((await json(await save(url, 'PUT', { target: fixedTarget }))).connector.target.workingDirRoot).toBe(root);
    // `src` exists relative to the test cwd, so this case specifically proves
    // the absolute-path contract rather than rejection by realpath failure.
    for (const invalid of ['relative/dir', 'src', join(root, 'missing'), 7]) {
      const res = await save(url, 'PUT', { target: { workingDirRoot: invalid } });
      expect(res.status).toBe(400);
      expect((await json(res)).error).toBe('working_dir_root_invalid');
    }
    expect((await json(await fetch(url))).connector.target.workingDirRoot).toBe(root);
    expect((await json(await save(url, 'PUT', { target: { workingDirRoot: null } }))).connector.target.workingDirRoot).toBeUndefined();

    const legacy = await seedLegacyWorkflowConnector();
    const workflowRoot = await save(`${baseUrl}/api/connectors/${legacy.id}`, 'PUT', { target: { workingDirRoot: root } });
    expect(workflowRoot.status).toBe(400);
    expect((await json(workflowRoot)).error).toBe('working_dir_root_requires_turn_target');
  });

  it('does not allow an existing turn connector to become a workflow connector', async () => {
    const created = await json(await fetch(`${baseUrl}/api/connectors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Turn target',
        target: { mode: 'fixed', kind: 'turn', botId: 'app1', chatId: 'oc_1' },
      }),
    }));

    const update = await fetch(`${baseUrl}/api/connectors/${encodeURIComponent(created.connector.id)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target: { kind: 'workflow', workflowId: 'weekly-report' } }),
    });
    expect(update.status).toBe(400);
    expect(await json(update)).toMatchObject({
      ok: false,
      error: 'legacy_workflow_connector_creation_disabled',
    });
    const stored = await json(await fetch(`${baseUrl}/api/connectors/${encodeURIComponent(created.connector.id)}`));
    expect(stored.connector.target.kind).toBe('turn');
  });

  it('allows non-target maintenance on legacy workflow connectors but keeps their target immutable', async () => {
    const legacy = await seedLegacyWorkflowConnector();
    const maintained = await fetch(`${baseUrl}/api/connectors/${encodeURIComponent(legacy.id)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Legacy report (maintained)',
        rotateSecret: true,
        promptEnvelope: { sourceName: 'legacy-report', instruction: 'Keep this alive during migration.' },
      }),
    });
    expect(maintained.status).toBe(200);
    expect(await json(maintained)).toMatchObject({
      ok: true,
      connector: {
        name: 'Legacy report (maintained)',
        target: legacy.target,
      },
    });

    const targetChange = await fetch(`${baseUrl}/api/connectors/${encodeURIComponent(legacy.id)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target: { mode: 'fixed', chatId: 'oc_other' } }),
    });
    expect(targetChange.status).toBe(400);
    expect(await json(targetChange)).toMatchObject({
      ok: false,
      error: 'legacy_workflow_connector_target_immutable',
    });

    const toggled = await json(await fetch(`${baseUrl}/api/connectors/${encodeURIComponent(legacy.id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    }));
    expect(toggled.connector.enabled).toBe(false);
    expect(toggled.connector.target).toEqual(legacy.target);
  });

  it('rejects hiding thinking on a legacy workflow connector without changing its definition', async () => {
    const legacy = await seedLegacyWorkflowConnector();
    const path = `${baseUrl}/api/connectors/${encodeURIComponent(legacy.id)}`;
    const rejected = await fetch(path, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hideThinking: true, name: 'Should not be persisted' }),
    });
    expect(rejected.status).toBe(400);
    expect(await json(rejected)).toMatchObject({ ok: false, error: 'hide_thinking_requires_turn_target' });
    const { connectors } = await json(await fetch(`${baseUrl}/api/connectors`));
    const persisted = connectors.find((connector: { id: string }) => connector.id === legacy.id);
    expect(persisted).toMatchObject({ name: legacy.name, target: legacy.target });
    expect(persisted.hideThinking).toBeUndefined();
  });

  it('preserves server-side logging fields omitted by a connector editor', async () => {
    const loggingPolicy = { storePayload: false, storeHeaders: false, retentionDays: 3 };
    const send = (method: string, route: string, body: unknown) => fetch(`${baseUrl}${route}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const creation = await send('POST', '/api/connectors', {
      name: 'Release reports',
      target: { mode: 'dynamic', kind: 'turn', botId: 'app1' },
      loggingPolicy,
    });
    expect(creation.status).toBe(201);
    const { connector } = await json(creation);
    const path = `/api/connectors/${encodeURIComponent(connector.id)}`;
    const renamed = await send('PUT', path, { name: 'Release alerts' });
    expect(await json(renamed)).toMatchObject({ ok: true, connector: { name: 'Release alerts', loggingPolicy } });
    const updated = await send('PUT', path, { loggingPolicy: { storePayload: true } });
    expect(await json(updated)).toMatchObject({ ok: true, connector: { loggingPolicy: { ...loggingPolicy, storePayload: true } } });
    const defaultCreation = await send('POST', '/api/connectors', {
      name: 'Body logging disabled',
      target: { mode: 'dynamic', kind: 'turn', botId: 'app1' },
      loggingPolicy: { storePayload: false },
    });
    expect(defaultCreation.status).toBe(201);
    const defaults = await json(defaultCreation);
    const inventory = await json(await fetch(`${baseUrl}/api/connectors`));
    expect(inventory.connectors.find((row: { id: string }) => row.id === defaults.connector.id)?.loggingPolicy)
      .toEqual({ storePayload: false, storeHeaders: true, retentionDays: 14 });
  });

  it('creates a connector with a generated one-time secret, then lists it without plaintext', async () => {
    const res = await fetch(`${baseUrl}/api/connectors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Generic alerts',
        target: { mode: 'dynamic', kind: 'turn', botId: 'app1', allowChats: ['oc_1'] },
        promptEnvelope: { sourceName: 'generic', headerAllowlist: ['x-event-id'] },
      }),
    });
    expect(res.status).toBe(201);
    const created = await json(res);
    expect(created.ok).toBe(true);
    expect(created.secret).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(created.connector.verify.secretRef).toMatch(/^whsec_/);
    expect(created.connector.verify.signatureHeader).toBe('x-botmux-signature');
    expect(created.connector.loggingPolicy).toMatchObject({ storePayload: true, storeHeaders: true, retentionDays: 14 });

    const list = await json(await fetch(`${baseUrl}/api/connectors`));
    expect(list.connectors).toHaveLength(1);
    expect(JSON.stringify(list)).not.toContain(created.secret);

    const raw = readFileSync(join(dataDir, 'connectors.json'), 'utf-8');
    expect(raw).not.toContain(created.secret);
    expect(raw).toContain(created.connector.verify.secretRef);
  });

  it('defaults to token mode and bakes the secret into the webhook URL path', async () => {
    const created = await json(await fetch(`${baseUrl}/api/connectors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Easy alerts',
        target: { mode: 'fixed', kind: 'turn', botId: 'app1', chatId: 'oc_1' },
      }),
    }));
    expect(created.connector.verify.type).toBe('token');
    expect(created.webhookUrl).toContain(`/webhook/${created.connector.id}/${created.secret}`);
  });

  it('round-trips a trusted promptEnvelope.instruction and clears it on empty', async () => {
    const created = await json(await fetch(`${baseUrl}/api/connectors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Alert handler',
        target: { mode: 'fixed', kind: 'turn', botId: 'app1', chatId: 'oc_1' },
        promptEnvelope: { sourceName: 'alerts', instruction: '  总结告警并 @ oncall  ' },
      }),
    }));
    expect(created.connector.promptEnvelope.instruction).toBe('总结告警并 @ oncall');

    const id = created.connector.id;
    const cleared = await json(await fetch(`${baseUrl}/api/connectors/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ promptEnvelope: { sourceName: 'alerts', instruction: '' } }),
    }));
    expect(cleared.connector.promptEnvelope.instruction).toBeUndefined();
  });

  describe('processing instruction length', () => {
    const atLimit = `${'a'.repeat(7997)}end`;
    const create = (instruction: string, secret?: string) => fetch(`${baseUrl}/api/connectors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Alert handler',
        target: { mode: 'fixed', kind: 'turn', botId: 'app1', chatId: 'oc_1' },
        promptEnvelope: { instruction },
        secret,
      }),
    });
    const update = (id: string, instruction: string, rotateSecret = false) => fetch(`${baseUrl}/api/connectors/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ promptEnvelope: { instruction }, rotateSecret }),
    });

    it('rejects an overlong instruction on POST without creating a connector or secret', async () => {
      const before = readdirSync(dataDir);
      const res = await create(` ${atLimit}! `);

      expect(res.status).toBe(400);
      expect(await json(res)).toMatchObject({ ok: false, error: 'instruction_too_long' });
      expect(readdirSync(dataDir)).toEqual(before);
      expect((await json(await fetch(`${baseUrl}/api/connectors`))).connectors).toEqual([]);
      expect((await json(await fetch(`${baseUrl}/api/webhook-secrets`))).secrets).toEqual([]);
    });

    it('rejects an overlong instruction on PUT without changing the stored instruction or rotating the secret', async () => {
      const { getWebhookSecret } = await import('../src/services/webhook-key.js');
      const original = 'Summarize the alert';
      const created = await create(original, 'test-original-secret');
      expect(created.status).toBe(201);
      const { connector } = await json(created);
      const ref = connector.verify.secretRef;
      expect(connector.promptEnvelope.instruction).toBe(original);
      expect(getWebhookSecret(ref) === 'test-original-secret').toBe(true);

      const res = await update(connector.id, `${atLimit}!`, true);

      expect(res.status).toBe(400);
      expect(await json(res)).toMatchObject({ ok: false, error: 'instruction_too_long' });
      const stored = await json(await fetch(`${baseUrl}/api/connectors/${encodeURIComponent(connector.id)}`));
      expect(stored.connector.promptEnvelope.instruction).toBe(original);
      expect(getWebhookSecret(ref) === 'test-original-secret').toBe(true);
    });

    it('stores exactly 8000 characters after trimming on POST and PUT', async () => {
      const created = await create(` ${atLimit} `);
      expect(created.status).toBe(201);
      const { connector } = await json(created);
      const url = `${baseUrl}/api/connectors/${encodeURIComponent(connector.id)}`;
      expect((await json(await fetch(url))).connector.promptEnvelope.instruction).toBe(atLimit);

      const newInstruction = `${atLimit.slice(0, -3)}new`;
      const updated = await update(connector.id, ` ${newInstruction} `);
      expect(updated.status).toBe(200);
      expect((await json(await fetch(url))).connector.promptEnvelope.instruction).toBe(newInstruction);
    });
  });

  it('supports default, custom, and disabled topic messages as a product setting', async () => {
    const created = await json(await fetch(`${baseUrl}/api/connectors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Deploy alerts',
        target: { mode: 'fixed', kind: 'turn', botId: 'app1', chatId: 'oc_1' },
        topicMessage: { mode: 'custom', text: '  发布异常：{source}  ' },
      }),
    }));
    expect(created.connector.topicMessage).toEqual({ mode: 'custom', text: '发布异常：{source}' });

    const disabled = await json(await fetch(`${baseUrl}/api/connectors/${encodeURIComponent(created.connector.id)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ topicMessage: { mode: 'none', text: 'must be discarded' } }),
    }));
    expect(disabled.connector.topicMessage).toEqual({ mode: 'none' });

    const defaulted = await json(await fetch(`${baseUrl}/api/connectors/${encodeURIComponent(created.connector.id)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ topicMessage: { mode: 'default' } }),
    }));
    expect(defaulted.connector.topicMessage).toEqual({ mode: 'default' });
  });

  it('edits native thinking visibility independently of other webhook settings', async () => {
    const headers = { 'content-type': 'application/json' };
    const created = await json(await fetch(`${baseUrl}/api/connectors`, {
      method: 'POST', headers, body: JSON.stringify({
        name: 'Heartbeat', target: { mode: 'fixed', kind: 'turn', botId: 'app1', chatId: 'oc_1' }, hideThinking: true,
      }),
    }));
    expect(created.connector.hideThinking).toBe(true);
    expect(created.connector.suppressFinalOutput).toBeUndefined();

    const path = `${baseUrl}/api/connectors/${encodeURIComponent(created.connector.id)}`;
    const updated = await json(await fetch(path, { method: 'PUT', headers, body: JSON.stringify({ name: 'Hourly heartbeat' }) }));
    expect(updated.connector.hideThinking).toBe(true);
    const invalid = await fetch(path, { method: 'PUT', headers, body: JSON.stringify({ hideThinking: 'false' }) });
    expect(invalid.status).toBe(400);
    const cleared = await json(await fetch(path, { method: 'PUT', headers, body: JSON.stringify({ hideThinking: false }) }));
    expect(cleared.connector.hideThinking).toBeUndefined();
  });

  it('round-trips a trusted topic template and its allowlisted field extractors', async () => {
    const topicMessage = {
      mode: 'template',
      text: 'Meego启动开发：{{title}} {{mention owners}}负责人 {{mention trigger}}触发人',
      extractors: {
        title: { path: '$.issue.title', kind: 'text' },
        owners: { path: '$.meego.owners', kind: 'mention', identityPath: '$.email', namePath: '$.name' },
        trigger: { path: '$.meego.trigger', kind: 'mention', identityPath: '$.email', namePath: '$.name' },
      },
    };

    const created = await json(await fetch(`${baseUrl}/api/connectors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Meego development',
        target: { mode: 'fixed', kind: 'turn', botId: 'app1', chatId: 'oc_1' },
        topicMessage,
      }),
    }));

    expect(created.connector.topicMessage).toEqual(topicMessage);
  });

  it('rejects unsafe or inconsistent trusted topic template definitions', async () => {
    const invalidTopicMessages = [
      {
        mode: 'template',
        text: '{{missing}}',
        extractors: { title: { path: '$.issue.title', kind: 'text' } },
      },
      {
        mode: 'template',
        text: '{{mention title}}',
        extractors: { title: { path: '$.issue.title', kind: 'text' } },
      },
      {
        mode: 'template',
        text: '{{title}}',
        extractors: { title: { path: '$.issue.*', kind: 'text' } },
      },
      {
        mode: 'template',
        text: '{{title}}',
        extractors: { title: { path: '$.issue.title', kind: 'script' } },
      },
    ];

    for (const topicMessage of invalidTopicMessages) {
      const res = await fetch(`${baseUrl}/api/connectors`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Invalid template',
          target: { mode: 'fixed', kind: 'turn', botId: 'app1', chatId: 'oc_1' },
          topicMessage,
        }),
      });
      expect(res.status).toBe(400);
      expect((await json(res)).error).toMatch(/^topic_message_template_/);
    }
  });

  it('round-trips the suppressFinalOutput toggle via POST and PUT', async () => {
    const created = await json(await fetch(`${baseUrl}/api/connectors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Quiet alerts',
        target: { mode: 'fixed', kind: 'turn', botId: 'app1', chatId: 'oc_1' },
        suppressFinalOutput: true,
      }),
    }));
    expect(created.connector.suppressFinalOutput).toBe(true);

    const id = created.connector.id;
    const cleared = await json(await fetch(`${baseUrl}/api/connectors/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ suppressFinalOutput: false }),
    }));
    expect(cleared.connector.suppressFinalOutput).toBeUndefined();
  });

  describe('promptEnvelope.trustPayload', () => {
    async function seedConnector(input: { verifyType?: string; secretPresent?: boolean; trustPayload?: boolean } = {}) {
      const { createWebhookSecret, deleteWebhookSecret } = await import('../src/services/webhook-key.js');
      const { upsertConnector } = await import('../src/services/connector-store.js');
      const secret = createWebhookSecret('seed-secret');
      if (input.secretPresent === false) deleteWebhookSecret(secret.ref);
      return upsertConnector({
        id: 'conn_seed',
        name: 'Seeded',
        enabled: true,
        verify: { type: (input.verifyType ?? 'token') as any, secretRef: secret.ref, signatureHeader: 'x-botmux-signature', timestampHeader: 'x-botmux-timestamp', nonceHeader: 'x-botmux-nonce', toleranceSeconds: 300 },
        target: { mode: 'fixed', kind: 'turn', botId: 'app1', chatId: 'oc_1' },
        promptEnvelope: {
          sourceName: 'seeded', headerAllowlist: [], includeRawText: false, maxBodyBytes: 1024,
          ...(input.trustPayload === undefined ? {} : { trustPayload: input.trustPayload }),
        },
        loggingPolicy: { storePayload: false, storeHeaders: false, retentionDays: 14 },
        lifecycleExtractors: null,
        createdAt: '2026-07-01T00:00:00.000Z',
        updatedAt: '2026-07-01T00:00:00.000Z',
      });
    }
    const put = (id: string, body: unknown) => fetch(`${baseUrl}/api/connectors/${encodeURIComponent(id)}`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });

    it('defaults to off and is not written to the store unless enabled', async () => {
      const created = await json(await fetch(`${baseUrl}/api/connectors`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Plain', target: { mode: 'fixed', kind: 'turn', botId: 'app1', chatId: 'oc_1' } }),
      }));
      expect(created.ok).toBe(true);
      expect('trustPayload' in created.connector.promptEnvelope).toBe(false);
      const stored = JSON.parse(readFileSync(join(dataDir, 'connectors.json'), 'utf-8'));
      expect('trustPayload' in stored.connectors[0].promptEnvelope).toBe(false);
    });

    it('enables on a token and an HMAC connector, survives unrelated edits, and clears on false', async () => {
      for (const type of ['token', 'hmac-sha256'] as const) {
        const created = await json(await fetch(`${baseUrl}/api/connectors`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            name: `Agent ${type}`,
            verify: { type },
            target: { mode: 'fixed', kind: 'turn', botId: 'app1', chatId: 'oc_1' },
            promptEnvelope: { sourceName: 'agent', trustPayload: true },
          }),
        }));
        expect(created.ok).toBe(true);
        expect(created.connector.promptEnvelope.trustPayload).toBe(true);
        const id = created.connector.id;
        // Dashboard edits resend promptEnvelope without the flag only from old
        // clients; the log-retention toggle omits promptEnvelope entirely.
        const renamed = await json(await put(id, { name: 'Renamed' }));
        expect(renamed.connector.promptEnvelope.trustPayload).toBe(true);
        const instructionOnly = await json(await put(id, { promptEnvelope: { sourceName: 'agent', instruction: 'x' } }));
        expect(instructionOnly.connector.promptEnvelope.trustPayload).toBe(true);
        const cleared = await json(await put(id, { promptEnvelope: { sourceName: 'agent', trustPayload: false } }));
        expect(cleared.ok).toBe(true);
        expect('trustPayload' in cleared.connector.promptEnvelope).toBe(false);
      }
    });

    it('rejects enabling on a connector without usable verification and explains why', async () => {
      for (const seed of [{ verifyType: 'none' }, { secretPresent: false }]) {
        const { deleteConnector } = await import('../src/services/connector-store.js');
        deleteConnector('conn_seed');
        await seedConnector(seed);
        const res = await put('conn_seed', { promptEnvelope: { sourceName: 'seeded', trustPayload: true } });
        expect(res.status).toBe(400);
        const body = await json(res);
        expect(body.error).toBe('trust_payload_requires_verification');
        expect(typeof body.message).toBe('string');
        const { getConnector } = await import('../src/services/connector-store.js');
        expect(getConnector('conn_seed')?.promptEnvelope.trustPayload).toBeUndefined();
      }
    });

    it('lets a trusted connector whose secret went missing be repaired by setting or rotating the secret', async () => {
      for (const body of [{ secret: 'fresh-secret' }, { rotateSecret: true }]) {
        const { deleteConnector } = await import('../src/services/connector-store.js');
        deleteConnector('conn_seed');
        await seedConnector({ trustPayload: true, secretPresent: false });
        const blocked = await put('conn_seed', { name: 'Edited' });
        expect(blocked.status).toBe(400);
        const repaired = await put('conn_seed', body);
        expect(repaired.status).toBe(200);
        expect((await json(repaired)).connector.promptEnvelope.trustPayload).toBe(true);
      }
    });

    it('rejects trustPayload on a legacy workflow connector', async () => {
      await seedLegacyWorkflowConnector();
      const res = await put('conn_legacy_workflow', { promptEnvelope: { sourceName: 'legacy-report', trustPayload: true } });
      expect(res.status).toBe(400);
      expect((await json(res)).error).toBe('trust_payload_requires_turn_target');
    });

    it('keeps an older connector (no field) off across edits, byte-identical promptEnvelope', async () => {
      const seeded = await seedConnector();
      const res = await json(await put('conn_seed', { name: 'Edited' }));
      expect(res.ok).toBe(true);
      expect(res.connector.promptEnvelope).toEqual(seeded.promptEnvelope);
    });
  });

  it('rejects empty and overlong custom topic messages', async () => {
    for (const text of ['   ', 'x'.repeat(201)]) {
      const res = await fetch(`${baseUrl}/api/connectors`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Invalid notice',
          target: { mode: 'fixed', kind: 'turn', botId: 'app1', chatId: 'oc_1' },
          topicMessage: { mode: 'custom', text },
        }),
      });
      expect(res.status).toBe(400);
      expect((await json(res)).error).toMatch(/^topic_message_(required|too_long)$/);
    }
  });

  it('keeps HMAC mode when explicitly requested and omits the token from the URL', async () => {
    const created = await json(await fetch(`${baseUrl}/api/connectors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Signed alerts',
        verify: { type: 'hmac-sha256' },
        target: { mode: 'fixed', kind: 'turn', botId: 'app1', chatId: 'oc_1' },
      }),
    }));
    expect(created.connector.verify.type).toBe('hmac-sha256');
    expect(created.webhookUrl).toMatch(new RegExp(`/webhook/${created.connector.id}$`));
    expect(created.webhookUrl).not.toContain(created.secret);
  });

  it('updates enabled state and rotates an existing connector secret', async () => {
    const created = await json(await fetch(`${baseUrl}/api/connectors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Fixed alerts',
        secret: 'provided-secret',
        target: { mode: 'fixed', kind: 'turn', botId: 'app1', chatId: 'oc_1' },
      }),
    }));
    expect(created.secret).toBeUndefined();
    const id = created.connector.id;
    const ref = created.connector.verify.secretRef;

    const patch = await json(await fetch(`${baseUrl}/api/connectors/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    }));
    expect(patch.connector.enabled).toBe(false);

    const rotated = await json(await fetch(`${baseUrl}/api/connectors/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Fixed alerts v2', rotateSecret: true }),
    }));
    expect(rotated.connector.name).toBe('Fixed alerts v2');
    expect(rotated.secretRef).toBe(ref);
    expect(rotated.secret).toBeTruthy();
    expect(JSON.stringify(await json(await fetch(`${baseUrl}/api/connectors/${encodeURIComponent(id)}`)))).not.toContain(rotated.secret);
  });

  it('allows a new-group connector with NO dedup (every event → fresh group) and preserves botIds', async () => {
    const created = await json(await fetch(`${baseUrl}/api/connectors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Per-event rooms',
        target: { mode: 'new-group', kind: 'turn', botId: 'app1', botIds: ['app2'] },
      }),
    }));
    expect(created.connector.target.botIds).toEqual(['app1', 'app2']);
    expect(created.connector.lifecycleExtractors).toBeNull();
  });

  it('round-trips new-group lifecycle group names and drops them outside new-group mode', async () => {
    const created = await json(await fetch(`${baseUrl}/api/connectors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Per-event rooms',
        target: { mode: 'new-group', kind: 'turn', botId: 'app1' },
        lifecycleGroupName: { mode: 'fixed', text: '  固定处理群  ' },
      }),
    }));
    expect(created.connector.lifecycleGroupName).toEqual({ mode: 'fixed', text: '固定处理群' });

    const templated = await json(await fetch(`${baseUrl}/api/connectors/${encodeURIComponent(created.connector.id)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        lifecycleGroupName: { mode: 'template', text: '告警 {{alert.name}} {{dedupKey}}' },
      }),
    }));
    expect(templated.connector.lifecycleGroupName).toEqual({
      mode: 'template',
      text: '告警 {{alert.name}} {{dedupKey}}',
    });

    const fixedTarget = await json(await fetch(`${baseUrl}/api/connectors/${encodeURIComponent(created.connector.id)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        target: { mode: 'fixed', kind: 'turn', botId: 'app1', chatId: 'oc_1' },
      }),
    }));
    expect(fixedTarget.connector.lifecycleGroupName).toBeUndefined();
  });

  it('rejects invalid lifecycle group name templates', async () => {
    const res = await fetch(`${baseUrl}/api/connectors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Bad rooms',
        target: { mode: 'new-group', kind: 'turn', botId: 'app1' },
        lifecycleGroupName: { mode: 'template', text: '告警 {{alert.*}}' },
      }),
    });
    expect(res.status).toBe(400);
    expect(await json(res)).toMatchObject({
      ok: false,
      error: 'lifecycle_group_name_template_invalid',
    });
  });

  it('stores a dedup-only lifecycleExtractors (status dropped) for new-group', async () => {
    const created = await json(await fetch(`${baseUrl}/api/connectors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Auto war-room',
        target: { mode: 'new-group', kind: 'turn', botId: 'app1' },
        lifecycleExtractors: { dedupKey: '$.alert.id', status: '$.alert.state' },
      }),
    }));
    expect(created.connector.lifecycleExtractors).toEqual({ dedupKey: '$.alert.id' });
  });

  it('updates the complete webhook configuration and drops fields that do not belong to the new mode', async () => {
    const created = await json(await fetch(`${baseUrl}/api/connectors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Fixed turn',
        target: { mode: 'fixed', kind: 'turn', botId: 'app1', chatId: 'oc_old' },
        lifecycleExtractors: { dedupKey: '$.alert.id' },
      }),
    }));

    const updated = await json(await fetch(`${baseUrl}/api/connectors/${encodeURIComponent(created.connector.id)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Dynamic turn',
        target: { mode: 'dynamic', kind: 'turn', botId: 'app2', allowChats: ['oc_a', 'oc_b'] },
        promptEnvelope: { sourceName: 'Dynamic turn', instruction: 'summarize' },
        verify: { type: 'hmac-sha256' },
        loggingPolicy: { storePayload: false, storeHeaders: true, retentionDays: 14 },
        lifecycleExtractors: null,
      }),
    }));

    expect(updated.connector).toMatchObject({
      name: 'Dynamic turn',
      target: { mode: 'dynamic', kind: 'turn', botId: 'app2', allowChats: ['oc_a', 'oc_b'] },
      promptEnvelope: { sourceName: 'Dynamic turn', instruction: 'summarize' },
      verify: { type: 'hmac-sha256' },
      loggingPolicy: { storePayload: false },
      lifecycleExtractors: null,
    });
    expect(updated.connector.target.chatId).toBeUndefined();
    expect(updated.connector.target.workflowId).toBeUndefined();
  });

  it('manages standalone webhook secrets as metadata-only reads', async () => {
    const created = await json(await fetch(`${baseUrl}/api/webhook-secrets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    }));
    expect(created.secretRef).toMatch(/^whsec_/);
    expect(created.secret).toBeTruthy();

    const listed = await json(await fetch(`${baseUrl}/api/webhook-secrets`));
    expect(listed.secrets).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain(created.secret);

    const rotated = await json(await fetch(`${baseUrl}/api/webhook-secrets/${encodeURIComponent(created.secretRef)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret: 'manual-rotation' }),
    }));
    expect(rotated.secret).toBe('manual-rotation');

    const deleted = await json(await fetch(`${baseUrl}/api/webhook-secrets/${encodeURIComponent(created.secretRef)}`, { method: 'DELETE' }));
    expect(deleted.deleted).toBe(true);
  });

  it('serves trigger log filters, connector stats, and explicit prune', async () => {
    const created = await json(await fetch(`${baseUrl}/api/connectors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Logged connector',
        target: { mode: 'dynamic', kind: 'turn', botId: 'app1' },
      }),
    }));
    const id = created.connector.id;
    appendTriggerLog({ triggerId: 'old', connectorId: id, action: 'queued', status: 'ok', createdAt: '2026-05-20T00:00:00.000Z', response: { httpStatus: 200, durationMs: 10 } }, dataDir);
    appendTriggerLog({ triggerId: 'rate', connectorId: id, action: 'failed', status: 'error', errorCode: 'rate_limited', createdAt: '2026-05-24T00:01:00.000Z', response: { httpStatus: 429, durationMs: 30 } }, dataDir);
    appendTriggerLog({ triggerId: 'sig', connectorId: 'missing', action: 'failed', status: 'error', errorCode: 'invalid_signature', createdAt: '2026-05-24T00:02:00.000Z' }, dataDir);

    const filtered = await json(await fetch(`${baseUrl}/api/trigger-logs?status=error&errorCode=rate_limited`));
    expect(filtered.logs.map((x: any) => x.triggerId)).toEqual(['rate']);

    const stats = await json(await fetch(`${baseUrl}/api/connectors/stats`));
    expect(stats.stats.find((s: any) => s.connectorId === id)).toMatchObject({
      name: 'Logged connector',
      total: 2,
      ok: 1,
      error: 1,
      lastErrorCode: 'rate_limited',
    });
    expect(stats.stats.find((s: any) => s.connectorId === 'missing')).toMatchObject({ total: 1, error: 1 });

    const summary = await json(await fetch(`${baseUrl}/api/trigger-logs/summary?connectorId=${encodeURIComponent(id)}`));
    expect(summary.summary).toMatchObject({ total: 2, ok: 1, error: 1, successRate: 50, avgDurationMs: 20, p95DurationMs: 30 });
    const page = await json(await fetch(`${baseUrl}/api/trigger-logs?connectorId=${encodeURIComponent(id)}&limit=1&offset=1`));
    expect(page).toMatchObject({ total: 2, limit: 1, offset: 1, hasMore: false, logs: [{ triggerId: 'old' }] });

    const pruned = await json(await fetch(`${baseUrl}/api/trigger-logs/prune`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ maxEntries: 1 }),
    }));
    expect(pruned).toMatchObject({ ok: true, before: 3, after: 1, deleted: 2 });
    const remaining = await json(await fetch(`${baseUrl}/api/trigger-logs?limit=10`));
    expect(remaining.logs.map((x: any) => x.triggerId)).toEqual(['sig']);
  });
});
