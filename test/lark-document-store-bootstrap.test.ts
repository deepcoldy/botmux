import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __testOnly_maskMounts } from '../src/adapters/backend/sandbox.js';
import { LarkDocumentDeliveryStore } from '../src/core/lark-document-delivery-store.js';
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
