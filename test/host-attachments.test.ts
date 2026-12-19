import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildFsPolicy, compileToBwrap } from '../src/adapters/cli/fs-policy.js';
import { getAttachmentsDir, getHostAttachmentsDir, hostAttachmentsRoot, safeAttachmentFileName, ATTACHMENTS_ROOT_ENV } from '../src/core/attachment-path.js';

const previous = process.env[ATTACHMENTS_ROOT_ENV];
const roots: string[] = [];
afterEach(() => {
  if (previous === undefined) delete process.env[ATTACHMENTS_ROOT_ENV];
  else process.env[ATTACHMENTS_ROOT_ENV] = previous;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('host-only attachment storage roots', () => {
  it('separates host downloads from the shared writable bucket by default', () => {
    delete process.env[ATTACHMENTS_ROOT_ENV];
    expect(hostAttachmentsRoot({}, '/data/core')).toBe('/data/core/host-attachments');
    expect(getHostAttachmentsDir('app', 'om_host')).toMatch(/\/host-attachments\/app\/om_host$/);
    expect(getAttachmentsDir('app', 'om_shared')).toMatch(/\/attachments\/app\/om_shared$/);
  });

  it('keeps both roots on the existing relay override for quoted host transfers', () => {
    process.env[ATTACHMENTS_ROOT_ENV] = '/tmp/relay-attachments';
    expect(hostAttachmentsRoot(process.env, '/data/core')).toBe('/tmp/relay-attachments');
    expect(getHostAttachmentsDir('app', 'om_host')).toBe('/tmp/relay-attachments/app/om_host');
    expect(getAttachmentsDir('app', 'om_shared')).toBe('/tmp/relay-attachments/app/om_shared');
  });

  it('keeps assistant owners in separate host-only buckets', () => {
    process.env[ATTACHMENTS_ROOT_ENV] = '/tmp/relay-attachments';
    const owner = 'ou_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    expect(getHostAttachmentsDir('app', 'om_host', owner)).toBe(`/tmp/relay-attachments/app/u/${owner}/om_host`);
  });

  it('emits a read-only bwrap mount for an existing host attachment bucket', () => {
    const root = mkdtempSync(join(tmpdir(), 'host-attachments-bwrap-'));
    roots.push(root);
    const dataDir = join(root, 'data');
    const workingDir = join(root, 'proj');
    const bucket = join(dataDir, 'host-attachments', 'cli_self');
    mkdirSync(bucket, { recursive: true });
    mkdirSync(workingDir, { recursive: true });
    const policy = buildFsPolicy({
      platform: 'linux', homeDir: '/Users/u', botmuxHome: '/Users/u/.botmux', sessionDataDir: dataDir,
      workingDir, currentAppId: 'cli_self', botHome: '/Users/u/.botmux/bots/cli_self',
      redirectedCliData: true, larkTransportEnabled: false,
    });
    const { args } = compileToBwrap(policy, {
      emptyDir: join(root, 'empty'), emptiesDir: root, chdir: workingDir,
    });
    const index = args.indexOf(bucket);
    expect(index).toBeGreaterThan(0);
    expect(args[index - 1]).toBe('--ro-bind');
    expect(args[index + 1]).toBe(bucket);
  });

  it('rejects path traversal and separator characters in messageId', () => {
    process.env[ATTACHMENTS_ROOT_ENV] = '/tmp/relay-attachments';
    const owner = 'ou_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    for (const badId of ['', '..', '../other', 'a/b', 'a\\b', '..\\other', 'om_1\0x']) {
      expect(() => getHostAttachmentsDir('app', badId)).toThrow('attachments: invalid messageId');
      expect(() => getAttachmentsDir('app', badId)).toThrow('attachments: invalid messageId');
      expect(() => getHostAttachmentsDir('app', badId, owner)).toThrow('attachments: invalid messageId');
      expect(() => getAttachmentsDir('app', badId, owner)).toThrow('attachments: invalid messageId');
    }
    expect(getHostAttachmentsDir('app', '.')).toBe('/tmp/relay-attachments/app');
  });

  it('sanitizes backslash-separated traversal paths in safeAttachmentFileName', () => {
    expect(safeAttachmentFileName('..\\..\\evil.txt', 'fallback.bin')).toBe('evil.txt');
    expect(safeAttachmentFileName('..\\..', 'fallback.bin')).toBe('fallback.bin');
    expect(safeAttachmentFileName('dir\\sub\\report.pdf', 'fallback.bin')).toBe('report.pdf');
    expect(safeAttachmentFileName('normal.txt', 'fallback.bin')).toBe('normal.txt');
  });
});
