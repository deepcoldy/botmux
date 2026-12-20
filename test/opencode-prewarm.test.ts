import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { spawnSyncTsScript } from './helpers/ts-runner.js';

const tempDirs = new Set<string>();
afterEach(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  tempDirs.clear();
});

describe('OpenCode E2E prewarm', () => {
  it('installs the real ask plugin before letting OpenCode initialize its plugins', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'opencode-prewarm-')));
    tempDirs.add(root);
    const home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    const pluginPath = join(home, '.config', 'opencode', 'plugin', 'botmux-ask.js');
    const recordPath = join(root, 'models-invocation.json');
    const fakeBin = join(root, 'fake-opencode');
    // Simulate OpenCode 1.19.3's cold plugin initialization boundary: running
    // `models` before the botmux ask plugin exists cannot warm that plugin.
    // The real probe took ~150s in this state and left the first --prompt blank;
    // this fixture keeps the same ordering requirement cheap and deterministic.
    writeFileSync(fakeBin, `#!/usr/bin/env node
const fs = require('node:fs');
const pluginPath = process.env.FAKE_OPENCODE_PLUGIN_PATH;
const plugin = fs.existsSync(pluginPath) ? fs.readFileSync(pluginPath, 'utf8') : '';
if (!plugin.includes('export const BotmuxAsk = async')) process.exit(23);
fs.writeFileSync(process.env.FAKE_OPENCODE_RECORD_PATH, JSON.stringify({
  args: process.argv.slice(2),
  plugin,
}));
`);
    chmodSync(fakeBin, 0o755);

    const result = spawnSyncTsScript(resolve('scripts/prewarm-opencode.ts'), [], {
      cwd: resolve('.'),
      env: {
        ...process.env,
        HOME: home,
        BOTMUX_OPENCODE_E2E_BIN: fakeBin,
        FAKE_OPENCODE_PLUGIN_PATH: pluginPath,
        FAKE_OPENCODE_RECORD_PATH: recordPath,
      },
      encoding: 'utf8',
      timeout: 30_000,
    });

    expect(result.status, result.stderr || result.stdout).toBe(0);
    const invocation = JSON.parse(readFileSync(recordPath, 'utf8')) as { args: string[]; plugin: string };
    expect(invocation.args).toEqual(['models']);
    // Exercise the adapter's real installer rather than writing a lookalike
    // fixture: E2E prewarm and worker spawn must initialize the same plugin.
    expect(invocation.plugin).toBe(readFileSync(pluginPath, 'utf8'));
  });
});
