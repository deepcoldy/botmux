import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __testOnly_maskMounts } from '../src/adapters/backend/sandbox.js';
import { LarkDocumentDeliveryStore } from '../src/core/lark-document-delivery-store.js';
import { deliverLarkDocument } from '../src/core/lark-document-delivery.js';
import * as atomicWrite from '../src/utils/atomic-write.js';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, lstatSync: vi.fn(actual.lstatSync), fstatSync: vi.fn(actual.fstatSync), fchmodSync: vi.fn(actual.fchmodSync) };
});
const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
let dir: string, data: string, journal: string;
beforeEach(() => { vi.mocked(fs.lstatSync).mockReset().mockImplementation(actualFs.lstatSync); vi.mocked(fs.fstatSync).mockReset().mockImplementation(actualFs.fstatSync); vi.mocked(fs.fchmodSync).mockReset().mockImplementation(actualFs.fchmodSync); dir = fs.mkdtempSync(join(tmpdir(), 'lark-journal-bootstrap-')); data = join(dir, 'data'); fs.mkdirSync(data, { mode: 0o700 }); journal = join(data, 'lark-document-delivery-v1'); });
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });
const wideEmptyRoot = () => { fs.mkdirSync(journal, { mode: 0o755 }); fs.chmodSync(journal, 0o755); };
describe.skipIf(process.platform !== 'linux')('journal bootstrap after an ordinary sandbox mask', () => {
  it.each([0o022, 0o027])('tightens a real mask placeholder under umask %i and keeps evidence after cleanup', umask => {
    const masks: Parameters<typeof __testOnly_maskMounts.reclaimMaskEntries>[0] & any[] = [];
    const previous = process.umask(umask);
    try { __testOnly_maskMounts.createMaskMount(journal, 'dir', masks); } finally { process.umask(previous); }
    const before = fs.lstatSync(journal); expect(before.mode & 0o077).not.toBe(0);
    const store = new LarkDocumentDeliveryStore(data);
    expect(fs.lstatSync(journal).mode & 0o777).toBe(0o700);
    expect(fs.lstatSync(journal).ino).toBe(before.ino);
    const ctx = { appId: 'cli_target', sessionId: 'bootstrap-session', identityTurnId: 'om_turn', isCurrent: () => true };
    const request = { requestId: 'bootstrap-create', command: 'docs +create', options: { title: 'Report' } };
    store.reserve(ctx, request, { memberType: 'openid', memberId: 'ou_person', openId: 'ou_person', source: 'requester' });
    __testOnly_maskMounts.reclaimMaskEntries(masks);
    expect(new LarkDocumentDeliveryStore(data).get(ctx, request.requestId)?.status).toBe('creating');
  });
  it('does not tighten a nonempty directory', () => {
    wideEmptyRoot(); fs.writeFileSync(join(journal, 'existing'), 'host file');
    expect(() => new LarkDocumentDeliveryStore(data)).toThrow('untrusted_store');
    expect(fs.lstatSync(journal).mode & 0o777).toBe(0o755);
    expect(fs.readFileSync(join(journal, 'existing'), 'utf8')).toBe('host file');
  });
  it('does not follow a directory symlink or tighten its target', () => {
    const target = join(dir, 'target'); fs.mkdirSync(target, { mode: 0o755 }); fs.chmodSync(target, 0o755); fs.symlinkSync(target, journal, 'dir');
    expect(() => new LarkDocumentDeliveryStore(data)).toThrow('untrusted_store');
    expect(fs.lstatSync(journal).isSymbolicLink()).toBe(true); expect(fs.lstatSync(target).mode & 0o777).toBe(0o755);
  });
  it('rejects a directory whose UID changes as it is opened before tightening', () => {
    wideEmptyRoot(); const inode = actualFs.lstatSync(journal).ino; let opened = false;
    const wrongUid = (value: ReturnType<typeof actualFs.fstatSync>) => new Proxy(value, { get(target, key) { const member = Reflect.get(target, key); return key === 'uid' ? process.getuid!() + 1 : typeof member === 'function' ? member.bind(target) : member; } });
    vi.mocked(fs.lstatSync).mockImplementation(((path: fs.PathLike) => {
      const value = actualFs.lstatSync(path); return String(path) === journal && opened ? wrongUid(value) : value;
    }) as typeof fs.lstatSync);
    vi.mocked(fs.fstatSync).mockImplementation(((fd: number) => {
      const value = actualFs.fstatSync(fd); if (value.ino !== inode) return value; opened = true; return wrongUid(value);
    }) as typeof fs.fstatSync);
    expect(() => new LarkDocumentDeliveryStore(data)).toThrow('untrusted_store');
    expect(actualFs.lstatSync(journal).mode & 0o777).toBe(0o755);
  });
  it('rejects failed descriptor chmod and leaves the directory unchanged', () => {
    wideEmptyRoot(); vi.spyOn(fs, 'fchmodSync').mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); });
    expect(() => new LarkDocumentDeliveryStore(data)).toThrow('untrusted_store'); expect(fs.lstatSync(journal).mode & 0o777).toBe(0o755);
  });
  it.each(['symlink', 'directory', 'private-directory'] as const)('does not chmod a %s swapped into the path after the descriptor was opened', replacement => {
    wideEmptyRoot(); const moved = join(dir, 'moved'), target = join(dir, 'target');
    fs.mkdirSync(target, { mode: 0o755 }); fs.chmodSync(target, 0o755);
    const actualFchmod = actualFs.fchmodSync;
    vi.spyOn(fs, 'fchmodSync').mockImplementation((fd, mode) => {
      fs.renameSync(journal, moved);
      if (replacement === 'symlink') fs.symlinkSync(target, journal, 'dir'); else { const mode = replacement === 'private-directory' ? 0o700 : 0o755; fs.mkdirSync(journal, { mode }); fs.chmodSync(journal, mode); }
      actualFchmod(fd, mode);
    });
    expect(() => new LarkDocumentDeliveryStore(data)).toThrow('untrusted_store');
    expect(fs.lstatSync(moved).mode & 0o777).toBe(0o700);
    expect(fs.lstatSync(replacement === 'symlink' ? target : journal).mode & 0o777).toBe(replacement === 'private-directory' ? 0o700 : 0o755);
  });
});

describe('compact creation recovery', () => {
  it('re-proves durability when the full rename is visible but its directory fsync failed', async () => {
    const store = new LarkDocumentDeliveryStore(data);
    const request = { requestId: 'fsync-create', command: 'docs +create', options: { title: 'Report' } };
    const ctx = { appId: 'cli_target', sessionId: 'fsync-session', identityTurnId: 'om_fsync', isCurrent: () => true };
    const recipient = { memberType: 'openid' as const, memberId: 'ou_person', openId: 'ou_person', source: 'requester' as const };
    const reservation = store.reserve(ctx, request, recipient).record;
    const reservationPath = join(store.root, `${store.key(ctx, request.requestId)}.json`);
    const reservationText = actualFs.readFileSync(reservationPath, 'utf8');
    let directoryFsyncFailures = 0;
    let lastDirectoryFsync: 'failed' | 'succeeded' | undefined;
    const actualFsync = fs.fsyncSync;
    vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
      if (actualFs.fstatSync(fd).isDirectory()) {
        if (directoryFsyncFailures === 0) {
          directoryFsyncFailures++; lastDirectoryFsync = 'failed';
          throw Object.assign(new Error('injected directory fsync failure'), { code: 'EIO' });
        }
        lastDirectoryFsync = 'succeeded';
      }
      return actualFsync(fd);
    });
    const committed = store.commitCreatedResult({ ...reservation, status: 'created', documentId: 'doc_fsync',
      nativeResult: { data: { document: { document_id: 'doc_fsync' } } } });
    expect(committed.persisted).toBe(true);
    expect(directoryFsyncFailures).toBe(1);

    // Simulate a crash discarding exactly the rename whose directory entry was
    // not synced. A later successful compact write, when present, stays durable.
    if (lastDirectoryFsync === 'failed') actualFs.writeFileSync(reservationPath, reservationText, { encoding: 'utf8', mode: 0o600 });
    let creates = 0;
    const restarted = new LarkDocumentDeliveryStore(data);
    const recovered = await deliverLarkDocument(request, ctx, restarted, {
      resolveRecipient: async () => { throw new Error('recipient must come from the journal'); },
      execute: async () => { creates++; throw new Error('create must not repeat'); },
      verifyOwner: async () => true,
      transfer: async () => {},
    });
    expect(recovered).toMatchObject({ document_delivery: { status: 'verified', document_id: 'doc_fsync' } });
    expect(creates).toBe(0);
  });

  it.each(['transferring', 'verified'] as const)('re-proves a visible %s state without rolling it back', async laterStatus => {
    const store = new LarkDocumentDeliveryStore(data);
    const request = { requestId: `late-${laterStatus}`, command: 'docs +create', options: { title: 'Report' } };
    const ctx = { appId: 'cli_target', sessionId: 'late-session', identityTurnId: 'om_late', isCurrent: () => true };
    const recipient = { memberType: 'openid' as const, memberId: 'ou_person', openId: 'ou_person', source: 'requester' as const };
    const reservation = store.reserve(ctx, request, recipient).record;
    const reservationPath = join(store.root, `${store.key(ctx, request.requestId)}.json`);
    const reservationText = actualFs.readFileSync(reservationPath, 'utf8');
    let directoryFsyncFailures = 0;
    let lastDirectoryFsync: 'failed' | 'succeeded' | undefined;
    const actualFsync = fs.fsyncSync;
    vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
      if (actualFs.fstatSync(fd).isDirectory()) {
        if (directoryFsyncFailures === 0) {
          directoryFsyncFailures++; lastDirectoryFsync = 'failed';
          throw Object.assign(new Error('injected directory fsync failure'), { code: 'EIO' });
        }
        lastDirectoryFsync = 'succeeded';
      }
      return actualFsync(fd);
    });
    const created = { ...reservation, status: 'created' as const, documentId: 'doc_late', resources: [] as string[],
      nativeResult: { data: { document: { document_id: 'doc_late' } } } };
    const later = { ...created, status: laterStatus, resources: ['late_resource'] };
    expect(() => store.save(later)).toThrow('injected directory fsync failure');
    expect(store.get(ctx, request.requestId)?.status).toBe(laterStatus);

    const late = store.commitCreatedResult(created);
    expect(late.persisted).toBe(true);
    expect(late.record.status).toBe(laterStatus);
    expect(late.record.resources).toContain('late_resource');
    expect(directoryFsyncFailures).toBe(1);
    if (lastDirectoryFsync === 'failed') actualFs.writeFileSync(reservationPath, reservationText, { encoding: 'utf8', mode: 0o600 });

    let creates = 0;
    const recovered = await deliverLarkDocument(request, ctx, new LarkDocumentDeliveryStore(data), {
      resolveRecipient: async () => { throw new Error('recipient must come from the journal'); },
      execute: async () => { creates++; throw new Error('create must not repeat'); },
      verifyOwner: async () => true,
      transfer: async () => {},
    });
    expect(recovered).toMatchObject({ document_delivery: { status: 'verified', document_id: 'doc_late' } });
    expect(creates).toBe(0);
  });

  it('finishes delivery after restart without native output or an in-memory receipt', async () => {
    const store = new LarkDocumentDeliveryStore(data);
    const request = { requestId: 'compact-create', command: 'docs +create', options: { title: 'Report' } };
    const ctx = { appId: 'cli_target', sessionId: 'compact-session', identityTurnId: 'om_compact', isCurrent: () => active };
    const recipient = { memberType: 'openid' as const, memberId: 'ou_person', openId: 'ou_person', source: 'requester' as const };
    let active = true, transfers = 0, fullWriteFailures = 0;
    const actualWrite = atomicWrite.atomicWriteFileSync;
    vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((path, value, options) => {
      const candidate = JSON.parse(String(value)) as { status?: string; nativeResult?: unknown; recoveryMarker?: boolean };
      if (candidate.status === 'created' && candidate.nativeResult !== undefined && candidate.recoveryMarker === undefined) {
        fullWriteFailures++; throw new Error('injected full journal failure');
      }
      return actualWrite(path, value, options);
    });
    const first = await deliverLarkDocument(request, ctx, store, {
      resolveRecipient: async () => recipient,
      execute: async () => {
        active = false;
        return { data: { document: { document_id: 'doc_compact', new_blocks: [{ block_type: 'whiteboard', block_token: 'board_compact' }] } }, native: 'retained for caller' };
      },
      verifyOwner: async () => false,
      transfer: async () => { transfers++; },
    });
    expect(fullWriteFailures).toBe(1);
    expect(first).toMatchObject({ data: { document: { document_id: 'doc_compact' } }, native: 'retained for caller',
      document_delivery: { status: 'policy_changed', document_id: 'doc_compact' } });
    expect(transfers).toBe(0);
    const durable = store.get(ctx, request.requestId);
    expect(durable).toMatchObject({ status: 'created', recoveryMarker: true, documentId: 'doc_compact' });
    expect(durable?.nativeResult).toBeUndefined();

    // A real child has no module-level recovery receipt. The same-turn retry
    // must use only the compact disk marker, and a later turn must resolve both
    // the document and its provider-created resource without another create.
    const source = `
      import { LarkDocumentDeliveryStore } from './src/core/lark-document-delivery-store.js';
      import { deliverLarkDocument, finalizeLarkDocumentDelivery } from './src/core/lark-document-delivery.js';
      const store = new LarkDocumentDeliveryStore(${JSON.stringify(data)});
      const request = ${JSON.stringify(request)};
      const original = ${JSON.stringify({ appId: ctx.appId, sessionId: ctx.sessionId, identityTurnId: ctx.identityTurnId })};
      original.isCurrent = () => true;
      let creates = 0, transfers = 0, owner = false;
      const deps = {
        resolveRecipient: async () => { throw new Error('recipient must come from the journal'); },
        execute: async () => { creates++; throw new Error('create must not repeat'); },
        verifyOwner: async () => owner,
        transfer: async () => { transfers++; owner = true; },
      };
      const result = await deliverLarkDocument(request, original, store, deps);
      const record = store.findObject(original.appId, 'later-session', 'doc_compact');
      if (!record) throw new Error('compact document provenance missing');
      const resource = store.findObject(original.appId, 'later-session', 'board_compact')?.documentId;
      const later = { appId: original.appId, sessionId: 'later-session', identityTurnId: 'om_later', isCurrent: () => true };
      const finalized = await finalizeLarkDocumentDelivery(record, later, store, deps);
      process.stdout.write(JSON.stringify({ result, finalized, creates, transfers, resource,
        durable: store.get(record, record.requestId) }));
    `;
    const output = await new Promise<string>((done, reject) => {
      const child = spawnTsEvalWithRepoImports(source, { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      child.stdout!.on('data', c => stdout += c); child.stderr!.on('data', c => stderr += c);
      child.on('error', reject);
      child.on('close', code => code === 0 ? done(stdout) : reject(new Error(stderr)));
    });
    const recovered = JSON.parse(output);
    expect(recovered).toMatchObject({
      result: { document_delivery: { status: 'verified', document_id: 'doc_compact' } },
      finalized: { document_delivery: { status: 'verified', document_id: 'doc_compact' } },
      creates: 0, transfers: 1, resource: 'doc_compact',
      durable: { status: 'verified', recoveryMarker: true, documentId: 'doc_compact' },
    });
    expect(recovered.result.data).toBeUndefined();
    expect(recovered.durable.nativeResult).toBeUndefined();
  }, 20_000);
});
