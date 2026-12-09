import { execFileSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isPrivateDarwinRuntimeDirectory,
  isPrivateDarwinRuntimeFile,
} from '../src/utils/darwin-runtime-directory.js';

vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }));

const mockExecFileSync = vi.mocked(execFileSync);
const directories: string[] = [];
const aclPaths = new Set<string>();

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'darwin-runtime-privacy-'));
  directories.push(dir);
  return dir;
}

function listing(path: string): string {
  const kind = lstatSync(path).isSymbolicLink() ? 'l' : lstatSync(path).isDirectory() ? 'd' : '-';
  const acl = aclPaths.has(path);
  return `${kind}rwxr-xr-x${acl ? '+' : ' '} 1 0 0 0 Jan 1 00:00 ${path}\n`
    + (acl ? ' 0: group:everyone deny write\n' : '');
}

beforeEach(() => {
  aclPaths.clear();
  mockExecFileSync.mockReset();
  mockExecFileSync.mockImplementation(((_file: string, args: string[]) => listing(args[1])) as any);
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Darwin per-eUID runtime metadata privacy', () => {
  it('preserves directory owner/mode/ACL checks through the shared parser', () => {
    const dir = temp();
    expect(isPrivateDarwinRuntimeDirectory(dir)).toBe(true);
    chmodSync(dir, 0o770);
    expect(isPrivateDarwinRuntimeDirectory(dir)).toBe(false);
    chmodSync(dir, 0o700);
    aclPaths.add(dir);
    expect(isPrivateDarwinRuntimeDirectory(dir)).toBe(false);
  });

  it('rejects an executable owned by a different eUID before trusting its listing', () => {
    const file = join(temp(), 'traex');
    writeFileSync(file, 'fixture');
    const uid = process.geteuid?.() ?? 0;
    vi.spyOn(process, 'geteuid').mockReturnValue(uid + 1);
    expect(isPrivateDarwinRuntimeFile(file)).toBe(false);
    expect(mockExecFileSync).not.toHaveBeenCalled();
  });

  it('rejects group/world-writable executable modes', () => {
    const file = join(temp(), 'traex');
    writeFileSync(file, 'fixture');
    chmodSync(file, 0o777);
    expect(isPrivateDarwinRuntimeFile(file)).toBe(false);
    expect(mockExecFileSync).not.toHaveBeenCalled();
  });

  it('rejects ACL-bearing executable output and multi-line ACL evidence', () => {
    const file = join(temp(), 'traex');
    writeFileSync(file, 'fixture');
    aclPaths.add(file);
    expect(isPrivateDarwinRuntimeFile(file)).toBe(false);
  });

  it('checks both a symlink entry and its realpath destination', () => {
    const root = temp();
    const destination = join(root, 'destination');
    const link = join(root, 'traex');
    writeFileSync(destination, 'fixture');
    symlinkSync(destination, link);
    expect(isPrivateDarwinRuntimeFile(link)).toBe(true);
    const inspectedPaths = mockExecFileSync.mock.calls.map(call => (call[1] as string[])[1]);

    aclPaths.add(realpathSync(destination));
    expect(isPrivateDarwinRuntimeFile(link)).toBe(false);
    aclPaths.clear();
    chmodSync(destination, 0o777);
    expect(isPrivateDarwinRuntimeFile(link)).toBe(false);
    expect(inspectedPaths).toEqual(expect.arrayContaining([link, realpathSync(link)]));
  });
});
