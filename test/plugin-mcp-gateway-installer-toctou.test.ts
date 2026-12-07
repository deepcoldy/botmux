import './helpers/require-fenced-data-dir.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const control: {
  target: string;
  configOpens: number;
  lockAttempts: number;
  armed: boolean;
  swapped: boolean;
  swap?: () => void;
} = { target: '', configOpens: 0, lockAttempts: 0, armed: false, swapped: false };

vi.mock('node:fs', async () => {
  const { createRequire: requireFrom } = await import('node:module');
  const actual = requireFrom(import.meta.url)('node:fs') as typeof import('node:fs');
  const openSyncProxy = ((path: unknown, flags?: unknown, mode?: unknown) => {
    if (String(path).endsWith('/mcp.json.lock')) control.lockAttempts++;
    const fd = actual.openSync(
      path as Parameters<typeof actual.openSync>[0],
      flags as Parameters<typeof actual.openSync>[1],
      mode as Parameters<typeof actual.openSync>[2],
    );
    const candidate = String(path);
    if (candidate === control.target || /^\/proc\/self\/fd\/\d+\/mcp\.json$/.test(candidate)) {
      control.configOpens++;
      // precheck (1), before (2), beforeWrite (3): arm only after the last
      // snapshot fd has pinned the real file's bytes.
      if (control.configOpens === 3) control.armed = true;
    }
    return fd;
  }) as typeof actual.openSync;
  const lstatSyncProxy = ((path: unknown, options?: unknown) => {
    // Swap AFTER every public-directory guard and immediately before the final
    // target-file lstat. A procfs-anchored implementation continues on the old
    // directory inode; a path-based implementation reads/writes the victim.
    if (control.armed && !control.swapped && String(path).endsWith('/mcp.json')) {
      control.swapped = true;
      control.swap?.();
    }
    return actual.lstatSync(
      path as Parameters<typeof actual.lstatSync>[0],
      options as Parameters<typeof actual.lstatSync>[1],
    );
  }) as typeof actual.lstatSync;
  return { ...actual, openSync: openSyncProxy, lstatSync: lstatSyncProxy };
});

import { ensureGatewayEntry } from '../src/core/plugins/mcp/gateway-installer.js';
import { MCP_GATEWAY_OWNER_ENV } from '../src/core/plugins/mcp/environment.js';

const roots: string[] = [];
afterEach(() => {
  control.target = '';
  control.configOpens = 0;
  control.lockAttempts = 0;
  control.armed = false;
  control.swapped = false;
  control.swap = undefined;
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('AtomCode gateway directory anchoring', () => {
  // The non-Linux fallback is deliberately revalidation-only; this probe proves
  // the procfs path cannot be rescued merely by another pre-write path check.
  it.skipIf(process.platform !== 'linux')(
    'keeps the final write on the opened directory when the public parent is swapped after the last leaf lstat',
    () => {
      const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-anchored-write-'));
      roots.push(root);
      const actual = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');
      const entryDir = join(root, 'atomcode');
      const movedRealDir = join(root, 'atomcode-moved');
      const victimDir = join(root, 'victim');
      const target = join(entryDir, 'mcp.json');
      const victimTarget = join(victimDir, 'mcp.json');
      actual.mkdirSync(entryDir, { recursive: true });
      actual.mkdirSync(victimDir);
      const realConfig = { mcpServers: { keep: { command: '/bin/real' } }, attackerControlled: true };
      const victimConfig = { mcpServers: { keep: { command: '/bin/victim' } }, victimSecret: 'DO-NOT-TOUCH' };
      actual.writeFileSync(target, JSON.stringify(realConfig));
      actual.writeFileSync(victimTarget, JSON.stringify(victimConfig));

      control.target = target;
      control.swap = () => {
        actual.renameSync(entryDir, movedRealDir);
        actual.symlinkSync(victimDir, entryDir, 'dir');
      };

      const report = ensureGatewayEntry(
        { id: 'atomcode', mcpGateway: { format: 'atomcode-json', configPath: target } },
        { command: '/bin/botmux', args: ['mcp', 'serve'], maxToolTimeoutMs: 600_000 },
      );

      expect(control.configOpens).toBeGreaterThanOrEqual(3);
      expect(control.swapped).toBe(true);
      expect(report).toMatchObject({ state: 'adapter-required', warning: 'cli_mcp_json_unsafe_file' });
      expect(JSON.parse(readFileSync(victimTarget, 'utf8'))).toEqual(victimConfig);
      // The write was not a no-op: it committed to the originally opened inode,
      // even though the public path had already moved and the call must warn.
      expect(JSON.parse(readFileSync(join(movedRealDir, 'mcp.json'), 'utf8'))).toMatchObject({
        attackerControlled: true,
        mcpServers: {
          keep: { command: '/bin/real' },
          botmux: { command: '/bin/botmux', args: ['mcp', 'serve'] },
        },
      });
    },
  );

  it('allows an exact read-only result but refuses a needed write before lock/temp creation without an anchor', () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-unanchored-'));
    roots.push(root);
    const actual = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');
    const entryDir = join(root, 'atomcode');
    const target = join(entryDir, 'mcp.json');
    actual.mkdirSync(entryDir, { recursive: true });
    const entry = { command: '/bin/botmux', args: ['mcp', 'serve'], maxToolTimeoutMs: 600_000 };
    const adapter = { id: 'atomcode', mcpGateway: { format: 'atomcode-json' as const, configPath: target } };
    const desired = {
      args: ['mcp', 'serve'],
      command: '/bin/botmux',
      disabled: false,
      env: { [MCP_GATEWAY_OWNER_ENV]: '1' },
      timeout_ms: 600_000,
    };
    actual.writeFileSync(target, JSON.stringify({ mcpServers: { botmux: desired }, preserved: true }));
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    try {
      Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
      expect(ensureGatewayEntry(adapter, entry).state).toBe('unchanged');
      expect(actual.readdirSync(entryDir)).toEqual(['mcp.json']);
      expect(control.lockAttempts).toBe(0);

      const needsWrite = JSON.stringify({ mcpServers: { keep: { command: '/bin/keep' } }, preserved: true });
      actual.writeFileSync(target, needsWrite);
      expect(ensureGatewayEntry(adapter, entry)).toMatchObject({
        state: 'adapter-required',
        warning: 'cli_mcp_json_unsafe_file',
      });
      expect(actual.readFileSync(target, 'utf8')).toBe(needsWrite);
      expect(actual.readdirSync(entryDir)).toEqual(['mcp.json']);
      expect(control.lockAttempts).toBe(0);
    } finally {
      if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
    }
  });
});
