import { describe, expect, it } from 'vitest';
import { runBunTerminalSmoke } from '../src/cli/terminal-smoke.js';
import { isBunRuntime } from './helpers/ts-runner.js';

describe.runIf(isBunRuntime())('Bun.Terminal release smoke', () => {
  it('executes a real terminal child without any native addon', async () => {
    const result = await runBunTerminalSmoke({ timeoutMs: 10_000 });
    expect(result.pid).toBeGreaterThan(0);
  });

  it('fails closed when the requested child cannot execute', async () => {
    await expect(runBunTerminalSmoke({
      file: '/definitely-missing-botmux-terminal-smoke', timeoutMs: 10_000,
    })).rejects.toThrow(/Bun.Terminal/);
  });
});
