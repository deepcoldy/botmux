import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createFreeLoopAdapter, freeloopDataDir, parseFreeLoopProvidersModels } from '../src/adapters/cli/freeloop.js';
import { createCliAdapterSync, ALL_CLI_IDS } from '../src/adapters/cli/registry.js';
import { CLI_DISPLAY_NAMES } from '../src/adapters/cli/display-names.js';
import { CLI_ID_CHOICES, resolveCliId } from '../src/setup/bot-config-editor.js';
import { botAcceptsLaunchModel } from '../src/core/launch-model-capability.js';
import { hasAppRunnerOscControlChannel, hasTurnTerminalCapability } from '../src/services/turn-terminal-capability.js';
import { runnerFinalOutcome } from '../src/services/runner-final-outcome.js';
import { backendCliCompatibilityError } from '../src/adapters/backend/capabilities.js';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('FreeLoop CLI adapter', () => {
  it('is wired into registry, display names, setup choices, and capability tables', () => {
    expect(ALL_CLI_IDS).toContain('freeloop');
    expect(CLI_DISPLAY_NAMES.freeloop).toBe('FreeLoop');
    expect(CLI_ID_CHOICES['36']).toBe('freeloop');
    expect(resolveCliId('36')).toBe('freeloop');
    expect(resolveCliId('freeloop')).toBe('freeloop');
    expect(botAcceptsLaunchModel({ cliId: 'freeloop' })).toBe(true);
    expect(hasAppRunnerOscControlChannel('freeloop')).toBe(true);
    expect(hasTurnTerminalCapability({ cliId: 'freeloop' })).toBe(true);
    expect(backendCliCompatibilityError('zmx', 'freeloop')).toMatch(/zmx/i);
    expect(runnerFinalOutcome('freeloop', undefined)).toEqual({ status: 'completed' });
    expect(runnerFinalOutcome('freeloop', 'cancelled')).toEqual({ status: 'cancelled', errorCode: 'cancelled' });
    expect(runnerFinalOutcome('freeloop', 'turn_budget_exhausted')).toEqual({
      status: 'failed',
      errorCode: 'turn_budget_exhausted',
    });
    expect(runnerFinalOutcome('freeloop', 'arbitrary_text')).toEqual({
      status: 'failed',
      errorCode: 'execution_failed',
    });
  });

  it('builds runner args, creates sessions dir, omits auto model, and rejects forks', () => {
    const home = makeTempDir('botmux-freeloop-home-');
    const adapter = createCliAdapterSync('freeloop', '/bin/true');
    expect(adapter.id).toBe('freeloop');
    expect(adapter.resolvedBin).toBe(process.execPath);
    expect(adapter.runnerFramedInput).toBe(true);
    expect(adapter.reliableTurnTerminal).toBe(true);
    expect(adapter.allowExtraArgs).toBe(false);
    expect(adapter.resumeRequiresCliSessionId).toBe(true);

    const args = adapter.buildArgs({
      sessionId: 'S1',
      resume: true,
      resumeSessionId: 'fl-session-42',
      workingDir: '/tmp/workspace',
      model: 'openai/gpt-5',
      turnTimeoutMs: 90_000,
      env: { FREELOOP_HOME: home },
    });
    expect(args[0]).toMatch(/freeloop-runner\.js$/);
    expect(args).toContain('--freeloop-bin');
    expect(args).toContain('--sessions-dir');
    expect(args).toContain(join(home, 'sessions'));
    expect(existsSync(join(home, 'sessions'))).toBe(true);
    expect(args).toContain('--cwd');
    expect(args).toContain('/tmp/workspace');
    expect(args).toContain('--native-session-id');
    expect(args).toContain('fl-session-42');
    expect(args).toContain('--model');
    expect(args).toContain('openai/gpt-5');
    expect(args).toContain('--turn-timeout-ms');
    expect(args).toContain('90000');
    expect(adapter.authPaths).toEqual([home]);

    const autoArgs = adapter.buildArgs({
      sessionId: 'S2',
      resume: false,
      model: 'auto',
      env: { FREELOOP_HOME: home },
    });
    expect(autoArgs).not.toContain('--model');

    expect(() => adapter.buildArgs({
      sessionId: 'S3',
      resume: true,
      resumeSessionId: 'fl-session-42',
      forkSession: true,
      env: { FREELOOP_HOME: home },
    })).toThrow(/fork/i);
  });

  it('declares package root read-only and node runtime for package-installed freeloop binaries', () => {
    const pkgRoot = makeTempDir('botmux-freeloop-pkg-');
    const home = makeTempDir('botmux-freeloop-home-');
    mkdirSync(join(pkgRoot, 'dist'), { recursive: true });
    writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({ name: 'freeloop', version: '0.1.0' }));
    const cliBin = join(pkgRoot, 'dist', 'cli.js');
    writeFileSync(cliBin, '#!/usr/bin/env node\n');
    chmodSync(cliBin, 0o755);

    const adapter = createFreeLoopAdapter(cliBin);
    const args = adapter.buildArgs({
      sessionId: 'S1',
      resume: false,
      env: { FREELOOP_HOME: home },
    });
    expect(args).toContain('--node-bin');
    expect(adapter.sandboxReadonlyPaths?.()).toEqual([realpathSync(pkgRoot)]);
    const execPaths = adapter.sandboxExtraExecPaths?.() ?? [];
    expect(execPaths.length).toBe(2);
    expect(execPaths[0]).toBe(realpathSync(cliBin));
  });

  it('writes framed input with replyTurnId and replyDispatchAttempt and formats resume command', async () => {
    const adapter = createFreeLoopAdapter('/bin/true');
    const written: string[] = [];
    const pty = {
      write(data: string) {
        written.push(data);
        return true;
      },
    };
    const res = await adapter.writeInput(pty, 'hello\nworld', { turnId: 'turn-7', dispatchAttempt: 2 });
    expect(res).toEqual({ submitted: true, submissionDisposition: 'submitted' });
    expect(written).toHaveLength(1);
    expect(written[0]!.startsWith('::botmux-freeloop:')).toBe(true);
    const decoded = JSON.parse(
      Buffer.from(written[0]!.slice('::botmux-freeloop:'.length).trim(), 'base64').toString('utf8'),
    );
    expect(decoded).toEqual({
      type: 'message',
      content: 'hello\nworld',
      replyTurnId: 'turn-7',
      replyDispatchAttempt: 2,
    });

    expect(adapter.buildResumeCommand?.({ cliSessionId: "abc'123" })).toBe("freeloop --session 'abc'\\''123'");
    expect(adapter.buildResumeCommand?.({ cliSessionId: undefined })).toBeNull();
  });

  it('resolves freeloopDataDir and parses providers JSON models fail-soft', () => {
    expect(freeloopDataDir({ FREELOOP_HOME: '/tmp/custom-fl' })).toBe('/tmp/custom-fl');
    expect(parseFreeLoopProvidersModels('not json')).toEqual([]);
    expect(parseFreeLoopProvidersModels('{}')).toEqual([]);

    const models = parseFreeLoopProvidersModels(JSON.stringify([
      { id: 'unauth', hasCredential: false, priority: 100, models: ['unauth-m'], defaultModel: 'unauth-d' },
      { id: 'low', hasCredential: true, priority: 50, models: ['m2', 'm1'], defaultModel: 'm3' },
      { id: 'high', hasCredential: true, priority: 95, models: ['m1', 'm0'], defaultModel: 'm0' },
    ]));
    expect(models).toEqual(['m1', 'm0', 'm2', 'm3', 'unauth-m', 'unauth-d']);
  });
});
