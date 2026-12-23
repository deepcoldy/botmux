#!/usr/bin/env bun
/**
 * Warm OpenCode's model catalog AND external-plugin dependencies before the
 * Feishu E2E fleet starts. Installing the botmux ask plugin only at worker
 * spawn leaves OpenCode 1.19.3 initializing that plugin inside the test's first
 * --prompt (observed: ~150s with a blank TUI, no user row and no model request).
 */
import { spawnSync } from 'node:child_process';
import { installHook } from '../src/adapters/hook-installer.js';
import { createOpenCodeAdapter } from '../src/adapters/cli/opencode.js';

const bin = process.env.BOTMUX_OPENCODE_E2E_BIN ?? 'opencode';
const adapter = createOpenCodeAdapter(bin);
if (adapter.hookInstall) {
  // OpenCode ignores this command string and derives the hook argv itself, just
  // as it does when the worker installs the same adapter-declared plugin.
  installHook(adapter.id, adapter.hookInstall, 'opencode-prewarm');
}

const result = spawnSync(bin, ['models'], {
  env: process.env,
  stdio: 'ignore',
  // The old 180s catalog-only timeout can cut off the plugin cold install:
  // failing hosted runs reached the mock only after ~270s.
  timeout: 300_000,
});
if (result.error) {
  console.error(`[opencode-prewarm] ${result.error.message}`);
} else if (result.status !== 0) {
  console.error(`[opencode-prewarm] opencode models exited with status ${result.status ?? 'unknown'} (${result.signal ?? 'no signal'})`);
}
process.exitCode = result.status ?? 1;
