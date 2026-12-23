import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isStandaloneBinary, resolveEntrySpawn } from '../self-spawn.js';
import type { NativeGatewayCoreLaunch } from '../native-gateway-contract.js';

/**
 * Describe the core-only entry from the same botmux build as this host. Plugin
 * code receives this descriptor; it never derives a dist/src/bunfs path itself.
 *
 * `moduleUrl` is an injection seam for the three host layouts. Production uses
 * this module's own URL:
 *   dist/core/plugins → dist/index-core-only.js
 *   src/core/plugins  → src/index-core-only.ts (Bun directly, Node through tsx)
 *   standalone binary → re-exec the current binary with the hidden core entry.
 */
export function resolveNativeGatewayCoreLaunch(
  moduleUrl: string = import.meta.url,
): NativeGatewayCoreLaunch {
  const moduleFile = fileURLToPath(moduleUrl);
  // <build>/core/plugins/native-gateway-launch.{js,ts} → <build>
  const buildRoot = resolve(dirname(moduleFile), '..', '..');
  const entry = resolveEntrySpawn('core-only', buildRoot);
  if (isStandaloneBinary() || !moduleFile.endsWith('.ts')) {
    return { schemaVersion: 1, ...entry };
  }
  const script = entry.args[entry.args.length - 1].replace(/\.js$/, '.ts');
  const leadingArgs = entry.args.slice(0, -1);
  // @ts-ignore — the Bun global is absent under Node/tsc.
  const bun = typeof Bun !== 'undefined';
  const loader = bun ? [] : ['--import', createRequire(moduleUrl).resolve('tsx')];
  return { schemaVersion: 1, command: entry.command, args: [...leadingArgs, ...loader, script] };
}
