import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, statSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';
import { LarkDocumentDeliveryStore } from '../src/core/lark-document-delivery-store.js';
import * as atomicWrite from '../src/utils/atomic-write.js';
import { deliverLarkDocument, executeTrackedLarkDocument, finalizeLarkDocumentDelivery } from '../src/core/lark-document-delivery.js';
import { resolveLarkDocumentRecipient } from '../src/core/lark-document-recipient.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'lark-delivery-')); });
afterEach(() => { vi.useRealTimers(); rmSync(dir, { recursive: true, force: true }); });
const input = { requestId: 'req-one', command: 'docs +create', options: { content: '# Report', 'doc-format': 'markdown' } };
const context = () => ({ appId: 'cli_target', sessionId: 'session-one', identityTurnId: 'om_turn', isCurrent: () => true });
const recipient = { memberType: 'openid' as const, memberId: 'ou_requester', openId: 'ou_requester', source: 'requester' as const };
function setup() {
  const store = new LarkDocumentDeliveryStore(dir);
  let owner = 'cli_target', creates = 0, transfers = 0;
  const deps = {
    resolveRecipient: async () => recipient,
    execute: async () => { creates++; return { document: { document_id: 'doc_created', url: 'https://example/docx/doc_created', new_blocks: [{ whiteboard: { token: 'board_created' } }] } }; },
    verifyOwner: async () => owner === 'ou_requester',
    transfer: async () => { transfers++; owner = 'ou_requester'; },
  };
  return { store, deps, counts: () => ({ creates, transfers }), owner: (next: string) => { owner = next; } };
}
describe('host document delivery journal', () => {
  it('creates once, transfers owner retaining Bot edit, and survives a new store instance', async () => {
    const t = setup();
    const result = await deliverLarkDocument(input, context(), t.store, t.deps);
    expect(result).toMatchObject({ document: { document_id: 'doc_created' }, document_delivery: { status: 'verified', request_id: 'req-one' } });
    const again = await deliverLarkDocument(input, context(), new LarkDocumentDeliveryStore(dir), t.deps);
    expect(again).toEqual(result); expect(t.counts()).toEqual({ creates: 1, transfers: 1 });
    expect(t.store.findObject('cli_target', 'session-one', 'board_created')?.documentId).toBe('doc_created');
    expect(statSync(join(dir, 'lark-document-delivery-v1')).mode & 0o077).toBe(0);
  });
  it('does not create when the identified human cannot be verified', async () => {
    const t = setup(); t.deps.resolveRecipient = async () => { throw new Error('recipient_unverified'); };
    await expect(deliverLarkDocument(input, context(), t.store, t.deps)).rejects.toThrow('recipient_unverified');
    expect(t.counts().creates).toBe(0);
  });
  it('reuses a created document after transfer failed and verifies before resubmission', async () => {
    const t = setup(); let fail = true;
    t.deps.transfer = async () => { t.owner('ou_requester'); if (fail) { fail = false; throw new Error('lost transfer response'); } };
    const first = await deliverLarkDocument(input, context(), t.store, t.deps);
    expect(first).toMatchObject({ document: { document_id: 'doc_created' }, document_delivery: { status: 'transfer_pending' } });
    const second = await deliverLarkDocument(input, context(), new LarkDocumentDeliveryStore(dir), t.deps);
    expect(second).toMatchObject({ document_delivery: { status: 'verified' } }); expect(t.counts().creates).toBe(1);
  });
  it('keeps ambiguous create reserved across restart instead of recreating', async () => {
    const t = setup(); t.deps.execute = async () => { throw new Error('timeout after remote write'); };
    await expect(deliverLarkDocument(input, context(), t.store, t.deps)).rejects.toThrow('create_outcome_unknown');
    const fresh = new LarkDocumentDeliveryStore(dir);
    await expect(deliverLarkDocument(input, context(), fresh, setup().deps)).rejects.toThrow('create_outcome_unknown');
  });
  it('rejects changed content and recipient turn for an existing request', async () => {
    const t = setup(); await deliverLarkDocument(input, context(), t.store, t.deps);
    await expect(deliverLarkDocument({ ...input, options: { content: 'Different' } }, context(), t.store, t.deps)).rejects.toThrow('request_conflict');
    await expect(deliverLarkDocument(input, { ...context(), identityTurnId: 'om_other' }, t.store, t.deps)).rejects.toThrow('request_conflict');
  });
  it('records a host-created id even if paused while create awaited; resumes same recipient only', async () => {
    const t = setup(); let active = true;
    t.deps.execute = async () => { active = false; return { document: { document_id: 'doc_created' } }; };
    const ctx = { ...context(), isCurrent: () => active };
    const first = await deliverLarkDocument(input, ctx, t.store, t.deps);
    expect(first).toMatchObject({ document_delivery: { status: 'policy_changed' } });
    expect(t.counts().transfers).toBe(0); active = true;
    t.deps.resolveRecipient = async () => ({ ...recipient, memberId: 'ou_other', openId: 'ou_other' });
    const second = await deliverLarkDocument(input, ctx, t.store, t.deps);
    expect(second).toMatchObject({ document_delivery: { status: 'verified' } });
    expect(t.counts().creates).toBe(0);
  });
  it('fences overlapping retries during a long create', async () => {
    vi.useFakeTimers(); const t = setup();
    t.deps.execute = async () => { await new Promise(resolve => setTimeout(resolve, 1000)); return { document: { document_id: 'doc_created' } }; };
    const first = deliverLarkDocument(input, context(), t.store, t.deps);
    await vi.advanceTimersByTimeAsync(50);
    await expect(deliverLarkDocument(input, context(), new LarkDocumentDeliveryStore(dir), t.deps)).rejects.toThrow('request_in_progress');
    await vi.advanceTimersByTimeAsync(1000); await first;
  });
  it('allows only one host creator when independent processes resolve recipient concurrently', async () => {
    const source = `
      import { appendFileSync, writeFileSync, readdirSync } from 'node:fs';
      import { join } from 'node:path';
      import { LarkDocumentDeliveryStore } from './src/core/lark-document-delivery-store.js';
      import { deliverLarkDocument } from './src/core/lark-document-delivery.js';
      const dir = ${JSON.stringify(dir)}, store = new LarkDocumentDeliveryStore(dir);
      const ctx = ${JSON.stringify(context())}; ctx.isCurrent = () => true;
      const request = ${JSON.stringify(input)}, recipient = ${JSON.stringify(recipient)};
      try {
        await deliverLarkDocument(request, ctx, store, {
          resolveRecipient: async () => {
            writeFileSync(join(dir, process.pid + '.ready'), 'ready');
            const deadline = Date.now() + 5000;
            while(readdirSync(dir).filter(n => n.endsWith('.ready')).length < 2) {
              if(Date.now() > deadline) throw new Error('barrier_timeout');
              await new Promise(r => setTimeout(r, 10));
            }
            return recipient;
          },
          execute: async () => { appendFileSync(join(dir, 'creates'), 'created\\n'); await new Promise(r => setTimeout(r, 200)); return {document:{document_id:'doc_process'}}; },
          verifyOwner: async () => true, transfer: async () => {},
        });
      } catch(e) { if(!String(e).includes('request_in_progress')) throw e; }
    `;
    const run = () => new Promise<void>((done, reject) => {
      const child = spawnTsEvalWithRepoImports(source, { cwd: resolve('.'), stdio: ['ignore', 'pipe', 'pipe'] });
      let stderr = ''; child.stderr!.on('data', c => stderr += c); child.on('error', reject);
      child.on('close', code => code === 0 ? done() : reject(new Error(stderr)));
    });
    await Promise.all([run(), run()]);
    expect(readFileSync(join(dir, 'creates'), 'utf8').trim().split('\n')).toEqual(['created']);
  }, 20_000);
  it('does not send transfer after a live configuration edit during verification', async () => {
    const t = setup(); let current = true;
    t.deps.verifyOwner = async () => { current = false; return false; };
    const first = await deliverLarkDocument(input, { ...context(), isCurrent: () => current }, t.store, t.deps);
    expect(first).toMatchObject({ document_delivery: { status: 'policy_changed' } }); expect(t.counts().transfers).toBe(0);
  });
});
describe('tracked host document mutations', () => {
  it('journals append once and keeps the original document id on a retry', async () => {
    const t = setup(); await deliverLarkDocument(input, context(), t.store, t.deps);
    const record = t.store.findObject('cli_target', 'new-session', 'doc_created')!;
    let writes = 0;
    const append = { requestId: 'append-one', command: 'docs +update', options: { doc: 'doc_created', command: 'append', content: '<p>More</p>' } };
    const execute = async () => { writes++; return { data: { document: { document_id: 'doc_created', new_blocks: [{ block_type: 'whiteboard', block_token: 'board_next' }] } } }; };
    const first = await executeTrackedLarkDocument(append, context(), t.store, record, execute);
    const retry = await executeTrackedLarkDocument(append, context(), new LarkDocumentDeliveryStore(dir), record, execute);
    expect(retry).toEqual(first); expect(writes).toBe(1);
    expect(t.store.findObject('cli_target', 'new-session', 'board_next')?.documentId).toBe('doc_created');
  });
  it('does not repeat an append with an unknown remote outcome', async () => {
    const t = setup(); await deliverLarkDocument(input, context(), t.store, t.deps);
    const record = t.store.findObject('cli_target', 'session-one', 'doc_created')!;
    const append = { requestId: 'append-one', command: 'docs +update', options: { doc: 'doc_created', command: 'append', content: '<p>More</p>' } };
    await expect(executeTrackedLarkDocument(append, context(), t.store, record, async () => { throw new Error('lost response'); })).rejects.toThrow('write_outcome_unknown');
    await expect(executeTrackedLarkDocument(append, context(), new LarkDocumentDeliveryStore(dir), record, async () => ({}))).rejects.toThrow('write_outcome_unknown');
  });
  it('persists successful provider output after a pause without repeating the write', async () => {
    const t = setup(); await deliverLarkDocument(input, context(), t.store, t.deps);
    const record = t.store.findObject('cli_target', 'session-one', 'doc_created')!; let active = true, writes = 0;
    const append = { requestId: 'append-one', command: 'docs +update', options: { doc: 'doc_created', command: 'append', content: '<p>More</p>' } };
    const ctx = { ...context(), isCurrent: () => active };
    const result = await executeTrackedLarkDocument(append, ctx, t.store, record, async () => { writes++; active = false; return { data: { document: { document_id: 'doc_created' } } }; });
    expect(result).toMatchObject({ document_delivery: { status: 'policy_changed', document_id: 'doc_created' } }); active = true;
    await executeTrackedLarkDocument(append, ctx, t.store, record, async () => { writes++; return {}; }); expect(writes).toBe(1);
  });
});
describe('recipient identity boundaries', () => {
  it('keeps a verified current person in the target Bot app', async () => {
    const resolveHuman = vi.fn(async () => ({ openId: 'ou_person', type: 'user' as const }));
    const resolveMachine = vi.fn();
    const result = await resolveLarkDocumentRecipient({ appId: 'cli_target', brand: 'feishu', personOpenId: 'ou_person' }, { resolveHuman, resolveMachine });
    expect(result).toMatchObject({ memberType: 'openid', memberId: 'ou_person', source: 'requester' }); expect(resolveMachine).not.toHaveBeenCalled();
  });
  it('does not treat human lookup failure as a callerless run', async () => {
    const resolveMachine = vi.fn();
    await expect(resolveLarkDocumentRecipient({ appId: 'cli_target', brand: 'feishu', personOpenId: 'ou_person' }, { resolveHuman: async () => undefined, resolveMachine })).rejects.toThrow('recipient_unverified');
    expect(resolveMachine).not.toHaveBeenCalled();
  });
  it('verifies callerless machine source user_info and uses email across apps', async () => {
    const result = await resolveLarkDocumentRecipient({ appId: 'cli_target', brand: 'feishu' }, {
      resolveHuman: async () => undefined,
      resolveMachine: async () => ({ appId: 'cli_machine', brand: 'feishu' as const, credential: 'source-token', userOpenId: 'ou_source', userName: 'Machine' }),
      userInfo: async () => ({ open_id: 'ou_source', enterprise_email: 'machine@example.com' }),
      mapEmail: async () => 'ou_target_machine',
    });
    expect(result).toMatchObject({ memberType: 'email', memberId: 'machine@example.com', openId: 'ou_target_machine', source: 'machine' });
    expect(result.memberId).not.toBe('ou_source');
  });
  it('stops machine-recipient resolution before late user_info can start another lookup', async () => {
    vi.useFakeTimers(); const controller = new AbortController();
    const machine = { appId: 'cli_machine', brand: 'feishu' as const, credential: 'token', userOpenId: 'ou_machine', userName: 'Machine' };
    const resolveMachine = vi.fn(async () => machine), mapEmail = vi.fn(async () => 'ou_target');
    const operation = resolveLarkDocumentRecipient({ appId: 'cli_target', brand: 'feishu', signal: controller.signal }, {
      resolveHuman: async () => undefined, resolveMachine, mapEmail,
      userInfo: async () => { await new Promise(r => setTimeout(r, 200)); return { open_id: 'ou_machine', email: 'machine@example.com' }; },
    });
    // Observe rejection immediately without expect(pending).rejects: bun's
    // latter blocks the event loop, while a late handler is unhandled in vitest.
    const observed = operation.catch(caught => caught as unknown);
    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    const aborted = await observed;
    expect(aborted).toBeInstanceOf(Error);
    expect((aborted as Error).message).toContain('aborted');
    await vi.advanceTimersByTimeAsync(200);
    expect(resolveMachine).toHaveBeenCalledTimes(1); expect(mapEmail).not.toHaveBeenCalled();
  });
  it('rejects source token/login mismatch and cross-app machine without verified email', async () => {
    const deps = { resolveHuman: async () => undefined,
      resolveMachine: async () => ({ appId: 'cli_machine', brand: 'feishu' as const, credential: 'source-token', userOpenId: 'ou_source', userName: 'Machine' }),
      userInfo: async () => ({ open_id: 'ou_someone_else', email: 'machine@example.com' }), mapEmail: async () => 'ou_target_machine' };
    await expect(resolveLarkDocumentRecipient({ appId: 'cli_target', brand: 'feishu' }, deps)).rejects.toThrow('machine_identity_mismatch');
    deps.userInfo = async () => ({ open_id: 'ou_source' } as any);
    await expect(resolveLarkDocumentRecipient({ appId: 'cli_target', brand: 'feishu' }, deps)).rejects.toThrow('machine_email_unavailable');
  });
});

describe('delivery recovery after partial state writes', () => {
  it('keeps canonical creation usable when an earlier-sorted unknown mutation survives restart', async () => {
    vi.useFakeTimers(); const t = setup(); await deliverLarkDocument(input, context(), t.store, t.deps);
    const original = t.store.findObject('cli_target', 'session-one', 'doc_created')!;
    let requestId = '';
    for (let i = 0; i < 1000; i++) { const candidate = `append-${i}`; if (t.store.key(context(), candidate) < t.store.key(context(), input.requestId)) { requestId = candidate; break; } }
    expect(requestId).not.toBe('');
    const update = { requestId, command: 'docs +update', options: { doc: 'doc_created', command: 'append', content: '<p>partial</p>' } };
    const write = executeTrackedLarkDocument(update, context(), t.store, original, async () => { await new Promise(r => setTimeout(r, 1000)); throw new Error('response lost after write'); });
    // Attach a normal rejection observer before advancing time. Unlike bun's
    // expect(pending).rejects this does not block fake timers, and unlike a late
    // try/catch it cannot produce an unhandled rejection in vitest.
    const observed = write.catch(caught => caught as unknown);
    await vi.advanceTimersByTimeAsync(1000);
    const writeError = await observed;
    expect(writeError).toBeInstanceOf(Error);
    expect((writeError as Error).message).toContain('write_outcome_unknown');
    const restarted = new LarkDocumentDeliveryStore(dir), recovered = restarted.findObject('cli_target', 'later-session', 'doc_created')!;
    expect(recovered.requestId).toBe(input.requestId);
    await expect(finalizeLarkDocumentDelivery(recovered, { ...context(), sessionId: 'later-session', identityTurnId: 'om_later' }, restarted, t.deps)).resolves.toMatchObject({ document_delivery: { status: 'verified' } });
    expect(restarted.findObject('cli_target', 'later-session', 'board_created')?.requestId).toBe(input.requestId);
    const next = await executeTrackedLarkDocument({ ...update, requestId: 'another-append' }, context(), restarted, recovered, async () => ({ document: { document_id: 'doc_created' } }));
    expect(next).toMatchObject({ document: { document_id: 'doc_created' } });
    await expect(executeTrackedLarkDocument(update, context(), restarted, recovered, async () => ({}))).rejects.toThrow('write_outcome_unknown');
  });
  it('returns known creation output after journal failure and uses only host receipt to recover', async () => {
    // Inject the write failure at the atomic-write seam: chmod(0500) does not
    // prevent root from writing, so permission bits cannot exercise this path
    // reliably in root-run development and CI containers.
    // Real timers: the fake-timer + single-microtask drain in the bun shim leaves
    // the post-create journal chain unsettled, while the scenario needs no clock
    // control. The short delay only keeps execute genuinely asynchronous.
    const t = setup(); let creates = 0, journalUnavailable = false;
    const actualWrite = atomicWrite.atomicWriteFileSync;
    const writeSpy = vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((...args: Parameters<typeof atomicWrite.atomicWriteFileSync>) => {
      const candidate = JSON.parse(String(args[1])) as { kind?: string; status?: string };
      if (journalUnavailable && candidate.kind === 'creation' && candidate.status === 'created') {
        throw new Error('injected creation journal outage');
      }
      return actualWrite(...args);
    });
    t.deps.execute = async () => {
      creates++;
      await new Promise(r => setTimeout(r, 20));
      journalUnavailable = true;
      return { data: { document: { document_id: 'doc_persist_failed' } } };
    };
    let result: any;
    try {
      result = await deliverLarkDocument(input, context(), t.store, t.deps);
      const stillUnavailable = await deliverLarkDocument(input, context(), new LarkDocumentDeliveryStore(dir), t.deps);
      expect(stillUnavailable).toMatchObject({ data: { document: { document_id: 'doc_persist_failed' } }, document_delivery: { status: 'journal_persist_failed' } });
      expect(creates).toBe(1);
    } finally {
      journalUnavailable = false;
      writeSpy.mockRestore();
    }
    expect(result).toMatchObject({ data: { document: { document_id: 'doc_persist_failed' } }, document_delivery: { status: 'journal_persist_failed' } });
    expect(t.counts().transfers).toBe(0);
    const restarted = new LarkDocumentDeliveryStore(dir);
    expect(restarted.get(context(), input.requestId)?.status).toBe('creating');
    const retry = await deliverLarkDocument(input, context(), restarted, t.deps);
    expect(retry).toMatchObject({ data: { document: { document_id: 'doc_persist_failed' } }, document_delivery: { status: 'verified' } });
    expect(creates).toBe(1);
  });  it('does not recreate after a new daemon process loses an unpersisted host receipt', async () => {
    const t = setup(); let journalUnavailable = false;
    const actualWrite = atomicWrite.atomicWriteFileSync;
    const writeSpy = vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((...args: Parameters<typeof atomicWrite.atomicWriteFileSync>) => {
      const candidate = JSON.parse(String(args[1])) as { kind?: string; status?: string };
      if (journalUnavailable && candidate.kind === 'creation' && candidate.status === 'created') {
        throw new Error('injected creation journal outage');
      }
      return actualWrite(...args);
    });
    t.deps.execute = async () => {
      journalUnavailable = true;
      return { data: { document: { document_id: 'doc_unpersisted' } } };
    };
    let result: any;
    try {
      result = await deliverLarkDocument(input, context(), t.store, t.deps);
    } finally {
      journalUnavailable = false;
      writeSpy.mockRestore();
    }
    expect(result.document_delivery.status).toBe('journal_persist_failed');
    const source = `
      import { LarkDocumentDeliveryStore } from './src/core/lark-document-delivery-store.js';
      import { deliverLarkDocument } from './src/core/lark-document-delivery.js';
      const ctx = ${JSON.stringify(context())}; ctx.isCurrent = () => true;
      const store = new LarkDocumentDeliveryStore(${JSON.stringify(dir)});
      let creates = 0;
      try { await deliverLarkDocument(${JSON.stringify(input)}, ctx, store, {
        resolveRecipient: async () => (${JSON.stringify(recipient)}), execute: async () => { creates++; return {}; },
        verifyOwner: async () => true, transfer: async () => {},
      }); process.exitCode = 1; }
      catch(error) { if(!String(error).includes('create_outcome_unknown') || creates !== 0) throw error; }
    `;
    await new Promise<void>((done, reject) => {
      const child = spawnTsEvalWithRepoImports(source, { cwd: resolve('.'), stdio: ['ignore', 'pipe', 'pipe'] });
      let stderr = ''; child.stderr!.on('data', c => stderr += c); child.on('error', reject);
      child.on('close', code => code === 0 ? done() : reject(new Error(stderr)));
    });
  });

});
