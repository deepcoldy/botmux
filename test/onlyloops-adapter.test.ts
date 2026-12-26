import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOnlyLoopsAdapter, onlyloopsDataDir, parseOnlyLoopsProvidersModels } from '../src/adapters/cli/onlyloops.js';
import { createCliAdapterSync, ALL_CLI_IDS } from '../src/adapters/cli/registry.js';
import { CLI_DISPLAY_NAMES } from '../src/adapters/cli/display-names.js';
import { CLI_ID_CHOICES, resolveCliId } from '../src/setup/bot-config-editor.js';
import { botAcceptsLaunchModel } from '../src/core/launch-model-capability.js';
import { hasAppRunnerOscControlChannel, hasTurnTerminalCapability } from '../src/services/turn-terminal-capability.js';
import { runnerFinalOutcome } from '../src/services/runner-final-outcome.js';
import { GROUP_CONTEXT_NATIVE_INPUT_PROOF_KINDS } from '../src/services/group-context-delivery-store.js';
import { backendCliCompatibilityError } from '../src/adapters/backend/capabilities.js';
import { ensureGatewayEntry, inspectGatewayEntry, syncGatewayEntry } from '../src/core/plugins/mcp/gateway-installer.js';
import { isConfigurableReasoningCliId, reasoningEffortsForCliModel } from '../src/services/codex-reasoning-effort.js';
import { cliSupportsSessionModelAction } from '../src/core/passthrough-commands.js';
import { supportsTranscriptReplyDelivery } from '../src/services/structured-bridge-clis.js';
import { supportsTranscriptReplyDeliveryForBot, zeroPromptInjectionUnsupportedReason } from '../src/core/zero-prompt-support.js';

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

describe('OnlyLoops CLI adapter', () => {
  it('is wired into registry, display names, setup choices, and capability tables', () => {
    expect(ALL_CLI_IDS).toContain('onlyloops');
    expect(CLI_DISPLAY_NAMES.onlyloops).toBe('OnlyLoops');
    expect(CLI_ID_CHOICES['40']).toBe('onlyloops');
    expect(resolveCliId('40')).toBe('onlyloops');
    expect(resolveCliId('onlyloops')).toBe('onlyloops');
    expect(botAcceptsLaunchModel({ cliId: 'onlyloops' })).toBe(true);
    expect(isConfigurableReasoningCliId('onlyloops')).toBe(true);
    expect(reasoningEffortsForCliModel('onlyloops', undefined)).toEqual(['low', 'medium', 'high']);
    expect(cliSupportsSessionModelAction('onlyloops')).toBe(true);
    expect(hasAppRunnerOscControlChannel('onlyloops')).toBe(true);
    expect(hasTurnTerminalCapability({ cliId: 'onlyloops' })).toBe(true);
    expect(backendCliCompatibilityError('zmx', 'onlyloops')).toMatch(/zmx/i);
    expect(runnerFinalOutcome('onlyloops', undefined)).toEqual({ status: 'completed' });
    expect(runnerFinalOutcome('onlyloops', 'cancelled')).toEqual({ status: 'cancelled', errorCode: 'cancelled' });
    expect(runnerFinalOutcome('onlyloops', 'turn_budget_exhausted')).toEqual({
      status: 'failed',
      errorCode: 'turn_budget_exhausted',
    });
    expect(runnerFinalOutcome('onlyloops', 'arbitrary_text')).toEqual({
      status: 'failed',
      errorCode: 'execution_failed',
    });
  });

  it('builds runner args, creates sessions dir, omits auto model, and passes --fork-from on forks', () => {
    const home = makeTempDir('botmux-onlyloops-home-');
    const adapter = createCliAdapterSync('onlyloops', '/bin/true');
    expect(adapter.id).toBe('onlyloops');
    expect(adapter.resolvedBin).toBe(process.execPath);
    expect(adapter.runnerFramedInput).toBe(true);
    expect(adapter.reliableTurnTerminal).toBe(true);
    expect(adapter.supportsTypeAhead).toBe(true);
    expect(GROUP_CONTEXT_NATIVE_INPUT_PROOF_KINDS).toContain('onlyloops_acp_prompt');
    expect(GROUP_CONTEXT_NATIVE_INPUT_PROOF_KINDS).toContain('onlyloops_acp_steer');
    expect(adapter.allowExtraArgs).toBe(false);
    expect(adapter.resumeRequiresCliSessionId).toBe(true);

    const args = adapter.buildArgs({
      sessionId: 'S1',
      resume: true,
      resumeSessionId: 'fl-session-42',
      workingDir: '/tmp/workspace',
      model: 'openai/gpt-5',
      turnTimeoutMs: 90_000,
      env: { ONLYLOOPS_HOME: home },
    });
    expect(args[0]).toMatch(/onlyloops-runner\.js$/);
    expect(args).toContain('--onlyloops-bin');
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
      env: { ONLYLOOPS_HOME: home },
    });
    expect(autoArgs).not.toContain('--model');

    const forkArgs = adapter.buildArgs({
      sessionId: 'S3',
      resume: true,
      resumeSessionId: 'fl-session-42',
      forkSession: true,
      env: { ONLYLOOPS_HOME: home },
    });
    expect(forkArgs).toContain('--fork-from');
    expect(forkArgs).toContain('fl-session-42');
    expect(forkArgs).not.toContain('--native-session-id');

    expect(() => adapter.buildArgs({
      sessionId: 'S4',
      resume: false,
      forkSession: true,
      env: { ONLYLOOPS_HOME: home },
    })).toThrow(/fork/i);
  });

  it('uses the bot HOME for native sessions and auth paths when ONLYLOOPS_HOME is unset', () => {
    const home = makeTempDir('botmux-onlyloops-per-bot-home-');
    const adapter = createOnlyLoopsAdapter('/bin/true');
    const args = adapter.buildArgs({
      sessionId: 'S-per-bot-home', resume: false,
      env: { HOME: home },
    });

    expect(args[args.indexOf('--sessions-dir') + 1]).toBe(join(home, '.onlyloops', 'sessions'));
    expect(existsSync(join(home, '.onlyloops', 'sessions'))).toBe(true);
    expect(adapter.authPaths).toEqual([join(home, '.onlyloops')]);
    // This is still OnlyLoops's default per-HOME config, not a custom
    // ONLYLOOPS_HOME pin: preserve its user + project MCP merge behavior.
    expect(args).not.toContain('--mcp-config');
  });

  it('declares package root read-only and node runtime for onlyloops package-installed binaries', () => {
    const pkgRoot = makeTempDir('botmux-onlyloops-pkg-');
    const home = makeTempDir('botmux-onlyloops-home-');
    mkdirSync(join(pkgRoot, 'dist'), { recursive: true });
    writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({ name: 'onlyloops', version: '0.1.0' }));
    const cliBin = join(pkgRoot, 'dist', 'cli.js');
    writeFileSync(cliBin, '#!/usr/bin/env node\n');
    chmodSync(cliBin, 0o755);

    const adapter = createOnlyLoopsAdapter(cliBin);
    const args = adapter.buildArgs({
      sessionId: 'S1',
      resume: false,
      env: { ONLYLOOPS_HOME: home },
    });
    expect(args).toContain('--node-bin');
    expect(adapter.sandboxReadonlyPaths?.()).toEqual([realpathSync(pkgRoot)]);
    const execPaths = adapter.sandboxExtraExecPaths?.() ?? [];
    expect(execPaths.length).toBe(2);
    expect(execPaths[0]).toBe(realpathSync(cliBin));

    // Unrelated package names are not matched as the OnlyLoops package root.
    const legacyPkgRoot = makeTempDir('botmux-onlyloops-other-pkg-');
    mkdirSync(join(legacyPkgRoot, 'dist'), { recursive: true });
    writeFileSync(join(legacyPkgRoot, 'package.json'), JSON.stringify({ name: 'other-cli', version: '0.1.0' }));
    const legacyBin = join(legacyPkgRoot, 'dist', 'cli.js');
    writeFileSync(legacyBin, '#!/usr/bin/env node\n');
    chmodSync(legacyBin, 0o755);
    const legacyAdapter = createOnlyLoopsAdapter(legacyBin);
    const legacyArgs = legacyAdapter.buildArgs({
      sessionId: 'S2',
      resume: false,
      env: { ONLYLOOPS_HOME: home },
    });
    expect(legacyArgs).not.toContain('--node-bin');
    expect(legacyAdapter.sandboxReadonlyPaths?.()).toEqual([]);
  });

  it('writes framed input with replyTurnId and replyDispatchAttempt and formats resume command', async () => {
    const adapter = createOnlyLoopsAdapter('/bin/true');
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
    expect(written[0]!.startsWith('::botmux-onlyloops:')).toBe(true);
    const decoded = JSON.parse(
      Buffer.from(written[0]!.slice('::botmux-onlyloops:'.length).trim(), 'base64').toString('utf8'),
    );
    expect(decoded).toEqual({
      type: 'message',
      content: 'hello\nworld',
      replyTurnId: 'turn-7',
      replyDispatchAttempt: 2,
    });

    expect(adapter.buildResumeCommand?.({ cliSessionId: "abc'123" })).toBe("onlyloops --session 'abc'\\''123'");
    expect(adapter.buildResumeCommand?.({ cliSessionId: undefined })).toBeNull();
  });

  it('resolves onlyloopsDataDir and parses providers JSON models fail-soft', () => {
    expect(onlyloopsDataDir({ ONLYLOOPS_HOME: '/tmp/custom-fl' })).toBe('/tmp/custom-fl');
    expect(onlyloopsDataDir({ HOME: '/tmp/per-bot-home' })).toBe(join('/tmp/per-bot-home', '.onlyloops'));
    expect(onlyloopsDataDir({ USERPROFILE: 'C:\\bot-home' })).toBe(join('C:\\bot-home', '.onlyloops'));
    expect(onlyloopsDataDir({ HOME: '/tmp/per-bot-home', ONLYLOOPS_HOME: '/tmp/custom-fl' })).toBe('/tmp/custom-fl');
    expect(parseOnlyLoopsProvidersModels('not json')).toEqual([]);
    expect(parseOnlyLoopsProvidersModels('{}')).toEqual([]);

    const models = parseOnlyLoopsProvidersModels(JSON.stringify([
      { id: 'unauth', hasCredential: false, priority: 100, models: ['unauth-m'], defaultModel: 'unauth-d' },
      { id: 'low', hasCredential: true, priority: 50, models: ['m2', 'm1'], defaultModel: 'm3' },
      { id: 'high', hasCredential: true, priority: 95, models: ['m1', 'm0'], defaultModel: 'm0' },
    ]));
    expect(models).toEqual(['m1', 'm0', 'm2', 'm3', 'unauth-m', 'unauth-d']);
  });

  it('declares onlyloops-json mcpGateway and forwards explicit MCP config/OAuth flags', () => {
    const home = makeTempDir('botmux-onlyloops-mcp-home-');
    const oauthFile = join(home, 'oauth.json');
    const customConfig = join(home, 'custom-mcp.json');
    writeFileSync(oauthFile, '{}');
    writeFileSync(customConfig, '{"mcpServers":{}}');

    const adapter = createOnlyLoopsAdapter('/bin/true');
    const args0 = adapter.buildArgs({
      sessionId: 'S-mcp-0',
      resume: false,
      env: { ONLYLOOPS_HOME: home },
    });
    expect(args0).not.toContain('--mcp-config');
    expect(args0).not.toContain('--mcp-oauth-tokens');
    expect(adapter.mcpGateway?.format).toBe('onlyloops-json');
    expect(adapter.mcpGateway?.configPath).toBe(join(home, 'mcp.json'));

    // Install Botmux MCP gateway into <ONLYLOOPS_HOME>/mcp.json while preserving user servers
    writeFileSync(join(home, 'mcp.json'), JSON.stringify({
      mcpServers: { figma: { serverUrl: 'https://mcp.figma.com/mcp' } },
    }, null, 2));
    const report = ensureGatewayEntry(adapter, {
      command: '/usr/local/bin/botmux',
      args: ['mcp', 'serve'],
      maxToolTimeoutMs: 90_000,
    });
    expect(report.state).toBe('installed');
    expect(inspectGatewayEntry(adapter).state).toBe('configured');

    // Second buildArgs picks up custom ONLYLOOPS_HOME/mcp.json automatically
    const args1 = adapter.buildArgs({
      sessionId: 'S-mcp-1',
      resume: false,
      env: { ONLYLOOPS_HOME: home },
    });
    expect(args1).toContain('--mcp-config');
    expect(args1).toContain(join(home, 'mcp.json'));

    // Explicit ONLYLOOPS_MCP_CONFIG + ONLYLOOPS_MCP_OAUTH_TOKENS override defaults
    const args2 = adapter.buildArgs({
      sessionId: 'S-mcp-2',
      resume: false,
      env: {
        ONLYLOOPS_HOME: home,
        ONLYLOOPS_MCP_CONFIG: customConfig,
        ONLYLOOPS_MCP_OAUTH_TOKENS: oauthFile,
      },
    });
    expect(args2).toContain('--mcp-config');
    expect(args2).toContain(customConfig);
    expect(args2).toContain('--mcp-oauth-tokens');
    expect(args2).toContain(oauthFile);
    expect(adapter.mcpGateway?.configPath).toBe(customConfig);
    expect(syncGatewayEntry(adapter, { required: true }).state).toBe('installed');
    expect(syncGatewayEntry(adapter).state).toBe('removed');

    // A first launch must pin the relocated path even before the worker creates it.
    const freshHome = makeTempDir('botmux-onlyloops-fresh-');
    const fresh = adapter.buildArgs({
      sessionId: 'S-mcp-3', resume: false, mcpGatewayActive: true,
      baseEnv: { ONLYLOOPS_MCP_CONFIG: customConfig }, envUnset: ['ONLYLOOPS_MCP_CONFIG'],
      env: { ONLYLOOPS_HOME: freshHome },
    });
    expect(fresh).toContain(join(freshHome, 'mcp.json'));
    expect(adapter.mcpGateway?.configPath).toBe(join(freshHome, 'mcp.json'));
  });

  it('forwards valid --reasoning-effort (low|medium|high) and omits unsupported levels', () => {
    const home = makeTempDir('botmux-onlyloops-effort-home-');
    const adapter = createOnlyLoopsAdapter('/bin/true');
    const highArgs = adapter.buildArgs({
      sessionId: 'S-eff-1',
      resume: false,
      reasoningEffort: 'high',
      env: { ONLYLOOPS_HOME: home },
    });
    expect(highArgs).toContain('--reasoning-effort');
    expect(highArgs[highArgs.indexOf('--reasoning-effort') + 1]).toBe('high');

    const unsupportedArgs = adapter.buildArgs({
      sessionId: 'S-eff-2',
      resume: false,
      reasoningEffort: 'ultra',
      env: { ONLYLOOPS_HOME: home },
    });
    expect(unsupportedArgs).not.toContain('--reasoning-effort');
  });

  it('injects session context via --append-system-prompt, omits it in zero-prompt mode, and supports transcript delivery', () => {
    const home = makeTempDir('botmux-onlyloops-sp-home-');
    const adapter = createOnlyLoopsAdapter('/bin/true');
    expect(adapter.injectsSessionContext).toBe(true);
    expect(adapter.systemHints).toEqual([]);

    expect(supportsTranscriptReplyDelivery('onlyloops')).toBe(true);
    expect(supportsTranscriptReplyDeliveryForBot('onlyloops')).toBe(true);
    expect(supportsTranscriptReplyDeliveryForBot('onlyloops', { sandbox: 'oncall' })).toBe(true);
    expect(supportsTranscriptReplyDeliveryForBot('onlyloops', { sandbox: 'scratch' })).toBe(true);
    expect(zeroPromptInjectionUnsupportedReason('onlyloops', { backendType: 'tmux', sandbox: 'off' })).toBeNull();
    expect(zeroPromptInjectionUnsupportedReason('onlyloops', { backendType: 'tmux', sandbox: 'oncall' })).toBeNull();
    expect(zeroPromptInjectionUnsupportedReason('onlyloops', { backendType: 'tmux', sandbox: 'scratch' })).toBeNull();

    const defaultArgs = adapter.buildArgs({
      sessionId: 'S-sp-1',
      resume: false,
      botName: 'Azu',
      botOpenId: 'ou_bot',
      env: { ONLYLOOPS_HOME: home },
    });
    expect(defaultArgs).toContain('--append-system-prompt');
    const spText = defaultArgs[defaultArgs.indexOf('--append-system-prompt') + 1]!;
    expect(spText).toContain('<botmux_routing>');
    expect(spText).toContain('<identity>');

    const transcriptArgs = adapter.buildArgs({
      sessionId: 'S-sp-2',
      resume: false,
      replyDelivery: 'transcript',
      solo: true,
      env: { ONLYLOOPS_HOME: home },
    });
    expect(transcriptArgs).toContain('--append-system-prompt');
    const transcriptSp = transcriptArgs[transcriptArgs.indexOf('--append-system-prompt') + 1]!;
    expect(transcriptSp).toContain('<botmux_routing>');
    expect(transcriptSp).not.toContain('botmux send --response-kind final');

    const zeroArgs = adapter.buildArgs({
      sessionId: 'S-sp-3',
      resume: false,
      promptInjection: 'none',
      env: { ONLYLOOPS_HOME: home },
    });
    expect(zeroArgs).not.toContain('--append-system-prompt');
  });
});
