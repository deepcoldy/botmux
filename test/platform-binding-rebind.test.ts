/**
 * R3 阻断的回归：writePlatformBinding 重绑必须「先清旧平台缓存、再提交新绑定」，
 * 且旧缓存清理失败时中止绑定写入，不能持久化「新绑定 B + 旧平台 A 网关缓存」。
 *
 * secure-host-file 整体 mock：本文件只验证 binding.ts 的写入顺序与失败语义，
 * 磁盘上的身份不匹配兜底由 test/lark-runtime-hosts.test.ts 的真实 fs 用例覆盖。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const unlinkSecureHostFileSync = vi.fn();
const writeSecureHostFileSync = vi.fn();
const readSecureHostFileSync = vi.fn();

vi.mock('../src/platform/secure-host-file.js', () => ({
  readSecureHostFileSync: (...args: unknown[]) => readSecureHostFileSync(...args),
  writeSecureHostFileSync: (...args: unknown[]) => writeSecureHostFileSync(...args),
  unlinkSecureHostFileSync: (...args: unknown[]) => unlinkSecureHostFileSync(...args),
  withSecureHostParentSync: <T>(
    filePath: string,
    fn: (handle: {
      leafName: string;
      readLeaf: (maxBytes?: number) => string | null;
      writeLeaf: (data: string, maxBytes?: number) => void;
      removeLeaf: (maxBytes?: number) => boolean;
      withLeafLock: <R>(inner: () => R) => R;
    }) => T,
  ) => fn({
    leafName: String(filePath).split('/').pop() ?? '',
    readLeaf: (maxBytes?: number) => readSecureHostFileSync(filePath, maxBytes),
    writeLeaf: (data: string, maxBytes?: number) => writeSecureHostFileSync(filePath, data, maxBytes),
    removeLeaf: (maxBytes?: number) => unlinkSecureHostFileSync(filePath, maxBytes),
    withLeafLock: inner => inner(),
  }),
  UnsafeHostAuthorityFileError: class extends Error {},
}));

import { writePlatformBinding, PLATFORM_BINDING_PATH, PLATFORM_BINDING_MAX_BYTES } from '../src/platform/binding.js';
import { platformClientDefaultsPath } from '../src/platform/client-defaults.js';

const bindingA = {
  platformUrl: 'https://platform-a.example.com', machineId: 'machine-a', machineToken: 'token-a',
};
const bindingB = {
  platformUrl: 'https://platform-b.example.com', machineId: 'machine-b', machineToken: 'token-b',
};

beforeEach(() => {
  vi.clearAllMocks();
  readSecureHostFileSync.mockImplementation((filePath: string) =>
    String(filePath).endsWith('platform.json') ? JSON.stringify(bindingA) : null);
  unlinkSecureHostFileSync.mockReturnValue(true);
  writeSecureHostFileSync.mockReturnValue(undefined);
});

describe('writePlatformBinding rebind crash safety', () => {
  it('removes the old platform defaults cache before committing the new binding', () => {
    writePlatformBinding(bindingB);

    expect(unlinkSecureHostFileSync).toHaveBeenCalledWith(platformClientDefaultsPath());
    expect(writeSecureHostFileSync).toHaveBeenCalledWith(
      PLATFORM_BINDING_PATH,
      expect.stringContaining('https://platform-b.example.com'),
      PLATFORM_BINDING_MAX_BYTES,
    );
    // 顺序硬约束：清理先于绑定提交（中断窗口不存在「B 已写、A 缓存未清」）。
    const clearOrder = unlinkSecureHostFileSync.mock.invocationCallOrder[0]!;
    const bindCallIndex = writeSecureHostFileSync.mock.calls.findIndex(call => call[0] === PLATFORM_BINDING_PATH);
    const bindWriteOrder = writeSecureHostFileSync.mock.invocationCallOrder[bindCallIndex]!;
    expect(clearOrder).toBeLessThan(bindWriteOrder);
    // 墓碑代际先于叶子提交（revision 写是第一次 writeSecureHostFileSync 调用）。
    const revisionCallIndex = writeSecureHostFileSync.mock.calls.findIndex(
      call => String(call[0]).endsWith('platform-binding-revision'),
    );
    expect(revisionCallIndex).toBeGreaterThanOrEqual(0);
    expect(revisionCallIndex).toBeLessThan(bindCallIndex);
  });

  it('aborts the new binding write when the old cache cannot be removed', () => {
    unlinkSecureHostFileSync.mockImplementation(() => {
      throw new Error('EPERM: operation not permitted');
    });

    expect(() => writePlatformBinding(bindingB)).toThrow(/中止绑定写入/);
    expect(writeSecureHostFileSync).not.toHaveBeenCalledWith(
      PLATFORM_BINDING_PATH,
      expect.anything(),
    );
  });

  it('does not touch the platform defaults cache for a same-identity rewrite (team sync / token refresh)', () => {
    readSecureHostFileSync.mockImplementation((filePath: string) =>
      String(filePath).endsWith('platform.json') ? JSON.stringify(bindingB) : null);

    writePlatformBinding({ ...bindingB, name: 'renamed-machine' });

    expect(unlinkSecureHostFileSync).not.toHaveBeenCalled();
    expect(writeSecureHostFileSync).toHaveBeenCalledWith(
      PLATFORM_BINDING_PATH,
      expect.stringContaining('renamed-machine'),
      PLATFORM_BINDING_MAX_BYTES,
    );
  });

  it('treats a missing old cache as a successful clear and still commits the binding', () => {
    unlinkSecureHostFileSync.mockReturnValue(false); // unlink helper: file already absent

    expect(() => writePlatformBinding(bindingB)).not.toThrow();
    expect(writeSecureHostFileSync).toHaveBeenCalledWith(
      PLATFORM_BINDING_PATH,
      expect.stringContaining('machine-b'),
      PLATFORM_BINDING_MAX_BYTES,
    );
  });
});
