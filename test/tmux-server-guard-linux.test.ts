import { beforeEach, describe, expect, it, vi } from 'vitest';

const fs = vi.hoisted(() => ({
  readFileSync: vi.fn(),
  readdirSync: vi.fn(),
  readlinkSync: vi.fn(),
}));

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  ...fs,
}));

import { linuxListeningServerPids } from '../src/core/tmux-server-guard.js';

const socketPath = '/tmp/bmx-census-unit/tmux-1001/botmux';
const header = 'Num       RefCount Protocol Flags    Type St Inode Path';
const client = `00000000: 00000002 00000000 00000000 0001 03 101 ${socketPath}`;
const listener = `00000000: 00000002 00000000 00010000 0001 01 120 ${socketPath}`;
const otherListener = `00000000: 00000002 00000000 00010000 0001 01 122 ${socketPath}-other`;

beforeEach(() => {
  fs.readFileSync.mockReset().mockReturnValue([header, client, otherListener].join('\n'));
  fs.readdirSync.mockReset().mockImplementation((path) => path === '/proc' ? ['201', '202'] : ['4']);
  fs.readlinkSync.mockReset().mockImplementation((path) => path === '/proc/202/fd/4' ? 'socket:[120]' : 'socket:[122]');
});

describe('Linux tmux listener census', () => {
  it('skips process descriptors when the socket table has no matching listener', () => {
    expect(linuxListeningServerPids(socketPath)).toEqual([]);
    expect(fs.readdirSync.mock.calls).toEqual([['/proc']]);
    expect(fs.readlinkSync).not.toHaveBeenCalled();
  });

  it('retains an unreadable proc directory result even with no matching inodes', () => {
    fs.readdirSync.mockImplementation(() => { throw new Error('unreadable directory'); });
    expect(linuxListeningServerPids(socketPath)).toBeNull();
  });

  it('scans descriptors for a matching listening inode and returns its owner', () => {
    fs.readFileSync.mockReturnValue([header, client, listener, otherListener].join('\n'));
    expect(linuxListeningServerPids(socketPath)).toEqual([202]);
    expect(fs.readlinkSync.mock.calls).toEqual([['/proc/201/fd/4'], ['/proc/202/fd/4']]);
  });
});
