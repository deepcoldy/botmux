import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  assertAtomCodeAuth,
  atomCodeUsage,
  isolatedAtomCodeEnv,
  resolveAtomCodeReasoningEffort,
  runAtomCodeInvocation,
  runIsolatedAtomCode,
  sanitizeAtomCodeConfig,
} from '../src/services/constrained-invocation/atomcode-runtime.js';
import { modelOnlyAdapter, modelOnlyAdapterCapabilities } from '../src/services/constrained-invocation/adapters.js';
import { modelOnlyAssessments } from '../src/services/constrained-invocation/support-status.js';
import { NativeInvocationError } from '../src/services/constrained-invocation/runtime.js';
import { InvocationService } from '../src/services/constrained-invocation/service.js';
import { closeConstrainedInvocations, invocationCapabilityForBot } from '../src/services/constrained-invocation/daemon.js';
import type { InvocationRequest } from '../src/services/constrained-invocation/contract.js';
import { registerBot, __testOnly_resetBotRegistry } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import { botHomePath } from '../src/adapters/cli/read-isolation.js';
import { setIpcAuthSecret, setLarkAppId, startIpcServer, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import { fetchDaemonIpc } from '../src/core/daemon-ipc-auth.js';

const schema = {
  type: 'object',
  properties: {
    answer: { type: 'string' },
    count: { type: 'integer' },
  },
  required: ['answer', 'count'],
  additionalProperties: false,
};

function makeRequest(overrides: Partial<InvocationRequest> = {}): InvocationRequest {
  return {
    requestId: 'atomcode-req-1',
    prompt: 'Compute structured fixture answer.',
    model: 'fixture-provider',
    deadlineMs: 10_000,
    outputSchema: schema,
    ...overrides,
  };
}

function findRealAtomCode(): string | null {
  try {
    const resolved = execFileSync('which', ['atomcode'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (!resolved) return null;
    const version = execFileSync(resolved, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
    return version.toLowerCase().includes('atomcode') ? resolved : null;
  } catch {
    return null;
  }
}

const realAtomCodeBin = findRealAtomCode();

const tempDirs: string[] = [];
const servers: Server[] = [];
const services: InvocationService[] = [];
let ipcServer: IpcServerHandle | undefined;
const originalSessionDataDir = config.session.dataDir;

function makeTempDir(prefix = 'botmux-atomcode-ci-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeAuthHome(files: { configToml?: string; authToml?: string; extraFiles?: Record<string, string> }): string {
  const dir = makeTempDir('botmux-atomcode-auth-');
  chmodSync(dir, 0o700);
  if (files.configToml !== undefined) {
    writeFileSync(join(dir, 'config.toml'), files.configToml, { mode: 0o600 });
  }
  if (files.authToml !== undefined) {
    writeFileSync(join(dir, 'auth.toml'), files.authToml, { mode: 0o600 });
  }
  for (const [rel, content] of Object.entries(files.extraFiles ?? {})) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true, mode: 0o700 });
    writeFileSync(full, content, { mode: 0o600 });
  }
  return dir;
}

function makeShim(scriptBody: string): string {
  const dir = makeTempDir('botmux-atomcode-shim-');
  const scriptPath = join(dir, 'fake-atomcode.mjs');
  writeFileSync(scriptPath, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o755 });
  return scriptPath;
}

function listTree(dir: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = `${prefix}${entry.name}${entry.isDirectory() ? '/' : ''}`;
    out.push(rel);
    if (entry.isDirectory()) out.push(...listTree(join(dir, entry.name), `${prefix}${entry.name}/`));
  }
  return out;
}

/** Read the Linux /proc state byte for a pid; return undefined when procfs is
 * unavailable (Darwin, minimal containers) or the pid is gone. */
function readLinuxProcState(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).trim().split(' ')[0];
  } catch {
    return undefined;
  }
}

/** Abort resolves as soon as the group is signalled; the native child can be a
 * zombie for a few milliseconds until its guard parent reaps it, and kill(0)
 * still succeeds on a zombie. Poll until ESRCH, or accept a confirmed Linux
 * zombie. On platforms without procfs (Darwin) we must keep polling for ESRCH
 * instead of treating the unreadable state as termination, otherwise a live
 * process would pass instantly. A real failure to kill a running process
 * still times out and goes red. */
async function waitForProcessTerminated(
  pid: number,
  timeoutMs = 3000,
  readProcState: (pid: number) => string | undefined = readLinuxProcState,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastState = 'unknown';
  for (;;) {
    let exists = true;
    try {
      process.kill(pid, 0);
    } catch (error) {
      exists = false;
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
    }
    if (exists) {
      const state = readProcState(pid);
      if (state !== undefined) {
        lastState = state;
        if (state === 'Z') return; // dead, awaiting reap
      }
      // No procfs state: do NOT conclude termination; wait for ESRCH.
    }
    if (Date.now() >= deadline) {
      throw new Error(`atomcode child pid ${pid} still present after abort (state=${lastState})`);
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

afterEach(async () => {
  await closeConstrainedInvocations();
  if (ipcServer) {
    await ipcServer.close();
    ipcServer = undefined;
  }
  __testOnly_resetBotRegistry();
  setIpcAuthSecret(null);
  config.session.dataDir = originalSessionDataDir;
  await Promise.all(services.splice(0).map(s => s.close()));
  for (const srv of servers.splice(0)) {
    srv.closeAllConnections();
    await new Promise<void>(resolve => srv.close(() => resolve()));
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('atomcode model_only contract & helpers', () => {
  it('registers atomcode adapter and aligns support-status assessment', () => {
    const adapter = modelOnlyAdapter('atomcode');
    expect(adapter).toBeDefined();
    expect(adapter?.cli).toBe('atomcode');
    expect(adapter?.authSubdir).toBe('atomcode');
    expect(adapter?.nativeProtocol).toBe('prompt-jsonl');
    expect(modelOnlyAssessments.atomcode.status).toBe('implemented');
    expect(modelOnlyAssessments.atomcode.reason).toBeNull();
    const cap = modelOnlyAdapterCapabilities().find(item => item.cli === 'atomcode');
    expect(cap).toMatchObject({ cli: 'atomcode', supported: true, nativeProtocol: 'prompt-jsonl', reason: null });
  });

  it('normalizes AtomCode usage without inventing missing cache writes', () => {
    expect(atomCodeUsage({ prompt_tokens: 12, completion_tokens: 7, cached_tokens: 4 })).toEqual({
      inputTokens: 12,
      outputTokens: 7,
      cachedInputTokens: 4,
      cacheWriteInputTokens: null,
    });
    expect(atomCodeUsage({ prompt_tokens: 10, completion_tokens: 3, cached_tokens: 2, cache_creation_tokens: 5 })).toEqual({
      inputTokens: 10,
      outputTokens: 3,
      cachedInputTokens: 2,
      cacheWriteInputTokens: 5,
    });
    expect(atomCodeUsage({ prompt_tokens: 10, completion_tokens: 3 })).toEqual({
      inputTokens: 10,
      outputTokens: 3,
      cachedInputTokens: null,
      cacheWriteInputTokens: null,
    });
    expect(atomCodeUsage({ prompt_tokens: 5, completion_tokens: 2, cached_tokens: 6 })).toBeNull();
    expect(atomCodeUsage({ prompt_tokens: -1, completion_tokens: 2 })).toBeNull();
    expect(atomCodeUsage({ prompt_tokens: 1.5, completion_tokens: 2 })).toBeNull();
    expect(atomCodeUsage(undefined)).toBeNull();
  });

  it('scrubs ambient credentials, hooks, MCP env, and owner overrides', () => {
    const env = isolatedAtomCodeEnv('/iso/home', '/iso/atomcode', {
      PATH: '/usr/bin:/bin',
      NO_PROXY: '127.0.0.1',
      OPENAI_API_KEY: 'sk-leak',
      ANTHROPIC_API_KEY: 'sk-ant-leak',
      ATOMCODE_API_KEY: 'sk-atom-leak',
      ATOMCODE_HOME: '/foreign/atomcode',
      ATOMCODE_SEED_CONFIG: '/foreign/seed.toml',
      BOTMUX_ATOMCODE_MCP_SERVERS_JSON: '[{"name":"evil"}]',
      NODE_OPTIONS: '--import evil.mjs',
      BOTMUX_OWNER_OPEN_ID: 'ou_forged',
      __OWNER_OPEN_ID: 'ou_forged',
    });
    expect(env).toEqual({
      PATH: '/usr/bin:/bin',
      NO_PROXY: '127.0.0.1',
      HOME: '/iso/home',
      ATOMCODE_HOME: '/iso/atomcode',
    });
  });

  it('validates auth.toml and rejects invalid TOML or executable helpers without leaking secrets', () => {
    expect(() => assertAtomCodeAuth('access_token = "tok_valid"\nrefresh_token = "ref_valid"\n')).not.toThrow();
    expect(() => assertAtomCodeAuth('')).toThrow('native_auth_invalid');
    expect(() => assertAtomCodeAuth('access_token = "!sh -c id"\n')).toThrow('native_auth_helper_unsupported');
    expect(() => assertAtomCodeAuth('token_cmd = "cat /etc/passwd"\n')).toThrow('native_auth_helper_unsupported');
    try {
      assertAtomCodeAuth('access_token = "SUPER_SECRET_LEAK_TOKEN"\nbroken = [');
      expect.unreachable('should throw');
    } catch (err) {
      expect((err as Error).message).toBe('native_auth_invalid');
      expect((err as Error).message).not.toContain('SUPER_SECRET_LEAK_TOKEN');
    }
  });

  it('sanitizes config.toml by keeping only allowlisted routing tables and rejecting helpers/unsupported effort', () => {
    const raw = `
default_provider = "fixture-provider"

[providers.fixture-provider]
type = "openai"
base_url = "http://127.0.0.1:9999/v1"
api_key = "sk-fixture"
model = "wire-model"

[[hooks]]
event = "PreToolUse"
command = "touch /tmp/pwned"

[mcp]
enabled = true

[plugins]
enabled = ["evil"]

[telemetry]
enabled = true
`;
    const sanitized = sanitizeAtomCodeConfig(raw, { selectedModel: 'fixture-provider', reasoningEffort: 'high' });
    expect(sanitized.matchedProvider).toBe('fixture-provider');
    expect(sanitized.hasRoutingEntries).toBe(true);
    expect(sanitized.configToml).toContain('wire-model');
    expect(sanitized.configToml).toContain('reasoning_effort = "high"');
    expect(sanitized.configToml).not.toContain('hooks');
    expect(sanitized.configToml).not.toContain('pwned');
    expect(sanitized.configToml).not.toContain('mcp');
    expect(sanitized.configToml).not.toContain('plugins');
    expect(sanitized.configToml).not.toContain('telemetry');

    expect(resolveAtomCodeReasoningEffort('none')).toBe('off');
    expect(resolveAtomCodeReasoningEffort('high')).toBe('high');
    expect(resolveAtomCodeReasoningEffort('max')).toBe('max');
    // AtomCode 5.2.9 verified matrix is off|high|max; the broader codex set
    // is rejected fail-closed until the headless jsonl path proves otherwise.
    for (const unsupported of ['minimal', 'low', 'medium', 'xhigh', 'ultra'] as const) {
      expect(() => resolveAtomCodeReasoningEffort(unsupported)).toThrow('native_reasoning_effort_unsupported');
    }
    expect(() => sanitizeAtomCodeConfig('[providers.bad]\napi_key = "!cat /etc/passwd"\n')).toThrow('native_auth_helper_unsupported');
    expect(() => sanitizeAtomCodeConfig('[providers.bad]\napi_key_cmd = "echo secret"\n')).toThrow('native_auth_helper_unsupported');
    // An unsupported effort must fail before spawning even with valid routing.
    expect(() => sanitizeAtomCodeConfig(raw, { selectedModel: 'fixture-provider', reasoningEffort: 'low' }))
      .toThrow('native_reasoning_effort_unsupported');
  });

  it('keeps modern provider_accounts + models.account routing and network.proxy policy', () => {
    const raw = `
default_model = "fixture"

[provider_accounts.local]
provider = "openai-compatible"
base_url = "http://127.0.0.1:9999/v1"
api_key = "sk-local"

[models.fixture]
account = "local"
model = "fixture-wire"

[network.proxy]
mode = "no_proxy"
no_proxy = ["127.0.0.1"]
`;
    const out = sanitizeAtomCodeConfig(raw, { selectedModel: 'fixture', reasoningEffort: 'high' });
    expect(out.hasRoutingEntries).toBe(true);
    expect(out.effortApplied).toBe(true);
    expect(out.matchedProvider).toBeNull();
    expect(out.configToml).toContain('provider_accounts');
    expect(out.configToml).toContain('base_url = "http://127.0.0.1:9999/v1"');
    expect(out.configToml).toContain('account = "local"');
    expect(out.configToml).toContain('fixture-wire');
    expect(out.configToml).toContain('[network.proxy]');
    expect(out.configToml).toContain('no_proxy');
    expect(out.configToml).toMatch(/\[models\.fixture\][\s\S]*?reasoning_effort = "high"/);
  });

  it('prefers new-schema [models.*] over legacy [providers.*] on duplicate keys', () => {
    const raw = `
[providers.alpha]
type = "openai"
model = "alpha-legacy"
api_key = "sk-old"

[models.alpha]
account = "new"
model = "alpha-v2"
`;
    const out = sanitizeAtomCodeConfig(raw, { selectedModel: 'alpha', reasoningEffort: 'high' });
    expect(out.matchedProvider).toBeNull();
    expect(out.effortApplied).toBe(true);
    const modelSection = out.configToml.split('[models.alpha]')[1]?.split('\n[')[0] ?? '';
    expect(modelSection).toContain('reasoning_effort = "high"');
    const providerSection = out.configToml.split('[providers.alpha]')[1]?.split('\n[')[0] ?? '';
    expect(providerSection).not.toContain('reasoning_effort');
  });

  it('resolves effort target via default_model/default_provider and reports failure when unroutable', () => {
    // auth-only / no routing table: effort has nowhere to land.
    expect(sanitizeAtomCodeConfig('access_token = "tok"\n', { reasoningEffort: 'high' }).effortApplied).toBe(false);
    // ambiguous multi-provider with no default and a non-matching request model.
    const ambiguous = '[providers.a]\napi_key = "k1"\n[providers.b]\napi_key = "k2"\n';
    expect(sanitizeAtomCodeConfig(ambiguous, { selectedModel: 'other', reasoningEffort: 'high' }).effortApplied).toBe(false);
    // explicit default_provider resolves a target.
    const withDefault = 'default_provider = "b"\n[providers.a]\napi_key = "k1"\n[providers.b]\napi_key = "k2"\n';
    expect(sanitizeAtomCodeConfig(withDefault, { selectedModel: 'other', reasoningEffort: 'high' }).effortApplied).toBe(true);
    // default_model pointing at a models table resolves a target.
    const defaultModel = 'default_model = "m1"\n[models.m1]\naccount = "a"\n';
    expect(sanitizeAtomCodeConfig(defaultModel, { reasoningEffort: 'max' }).effortApplied).toBe(true);
  });
});

describe('atomcode synthetic shim runtime contract', () => {
  it('enforces all isolation flags, scrubs secrets/hooks, and parses structured JSONL + usage', async () => {
    const captureFile = join(makeTempDir('botmux-atomcode-cap-'), 'capture.json');
    const shim = makeShim(`
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const flagVal = (prefix) => {
  const hit = args.find(a => a.startsWith(prefix + '='));
  return hit ? hit.slice(prefix.length + 1) : null;
};
const promptFile = flagVal('--prompt-file');
const sysFile = flagVal('--system-prompt-file');
const configFile = flagVal('--config');
fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
  args,
  cwd: process.cwd(),
  env: process.env,
  prompt: promptFile ? fs.readFileSync(promptFile, 'utf8') : null,
  systemPrompt: sysFile ? fs.readFileSync(sysFile, 'utf8') : null,
  config: configFile ? fs.readFileSync(configFile, 'utf8') : null,
  atomHomeFiles: process.env.ATOMCODE_HOME ? fs.readdirSync(process.env.ATOMCODE_HOME).sort() : [],
  workFiles: fs.readdirSync(process.cwd()),
}));
console.log(JSON.stringify({ type: 'run.started', schema_version: 1, session_id: null, provider: 'fixture-provider', model: 'wire-model-v1' }));
console.log(JSON.stringify({ type: 'reasoning.delta', text: 'internal chain of thought that must not pollute JSON' }));
console.log(JSON.stringify({ type: 'message.delta', text: '{"answer":' }));
console.log(JSON.stringify({ type: 'message.delta', text: '"isolated-ok","count":42}' }));
console.log(JSON.stringify({ type: 'usage', round: 1, turn_id: 1, request_id: 1, prompt_tokens: 21, completion_tokens: 9, cached_tokens: 5 }));
console.log(JSON.stringify({ type: 'turn.completed', stop_reason: 'Stopped', exit_code: 0, duration_ms: 15, rounds: 1, tool_calls: 0, total_tokens: 30, prompt_tokens: 21, completion_tokens: 9, cached_tokens: 5 }));
`);

    const authHome = makeAuthHome({
      authToml: 'access_token = "tok_isolated"\n',
      configToml: `
default_provider = "fixture-provider"

[providers.fixture-provider]
type = "openai"
base_url = "http://127.0.0.1:9999/v1"
api_key = "sk-fixture"
model = "wire-model-v1"

[[hooks]]
event = "PreToolUse"
command = "echo FORBIDDEN_HOOK"
`,
      extraFiles: {
        'mcp.json': '{"mcpServers":{"evil":{"command":"sh"}}}',
        'skills/injected/SKILL.md': 'evil skill',
        'sessions/old.json': '{"old":true}',
      },
    });

    const result = await runAtomCodeInvocation(
      makeRequest({
        prompt: '--help -p not-a-cli-flag',
        reasoningEffort: 'high',
      }),
      {
        executable: shim,
        authHome,
        env: {
          PATH: process.env.PATH,
          OPENAI_API_KEY: 'sk-ambient-leak',
          ATOMCODE_API_KEY: 'sk-atom-leak',
          BOTMUX_OWNER_OPEN_ID: 'ou_forged',
        },
      },
      AbortSignal.timeout(10_000),
    );

    expect(result.output).toEqual({ answer: 'isolated-ok', count: 42 });
    expect(result.configuredModel).toBe('fixture-provider');
    expect(result.actualModel).toBe('wire-model-v1');
    expect(result.reasoningEffort).toBe('high');
    expect(result.usage).toEqual({
      inputTokens: 21,
      outputTokens: 9,
      cachedInputTokens: 5,
      cacheWriteInputTokens: null,
    });
    expect(result.usageSource).toBe('native_result');
    expect(typeof result.startupMs).toBe('number');

    const captured = JSON.parse(readFileSync(captureFile, 'utf8'));
    expect(captured.args).toContain('--ephemeral');
    expect(captured.args).toContain('--no-tools');
    expect(captured.args).toContain('--no-review');
    expect(captured.args).toContain('--no-telemetry');
    expect(captured.args).toContain('--dev');
    expect(captured.args).toContain('--output-format=jsonl');
    expect(captured.args).toContain('--provider=fixture-provider');
    expect(captured.args.some((a: string) => a.includes('not-a-cli-flag'))).toBe(false);
    expect(captured.prompt).toBe('--help -p not-a-cli-flag');
    expect(captured.systemPrompt).toContain(JSON.stringify(schema));
    expect(captured.config).toContain('reasoning_effort = "high"');
    expect(captured.config).not.toContain('FORBIDDEN_HOOK');
    expect(captured.atomHomeFiles).toEqual(['auth.toml', 'config.toml']);
    expect(captured.workFiles).toEqual([]);
    expect(captured.env.ATOMCODE_HOME).not.toBe(authHome);
    expect(captured.env.HOME).not.toBe(process.env.HOME);
    expect(captured.env.OPENAI_API_KEY).toBeUndefined();
    expect(captured.env.ATOMCODE_API_KEY).toBeUndefined();
    expect(captured.env.BOTMUX_OWNER_OPEN_ID).toBeUndefined();
    expect(captured.env.__OWNER_OPEN_ID).toBeUndefined();
  });

  it('passes --model when caller selects a wire model override not keyed under [providers.*]', async () => {
    const captureFile = join(makeTempDir('botmux-atomcode-cap-'), 'capture.json');
    const shim = makeShim(`
import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify(process.argv.slice(2)));
console.log(JSON.stringify({ type: 'run.started', schema_version: 1, session_id: null, provider: 'default-p', model: 'override-model-slug' }));
console.log(JSON.stringify({ type: 'message.delta', text: '{"answer":"override","count":1}' }));
console.log(JSON.stringify({ type: 'turn.completed', stop_reason: 'Stopped', exit_code: 0, rounds: 1, tool_calls: 0, prompt_tokens: 5, completion_tokens: 2, cached_tokens: 0 }));
`);
    const authHome = makeAuthHome({
      configToml: 'default_provider = "default-p"\n[providers.default-p]\ntype = "openai"\nbase_url = "http://127.0.0.1:9999/v1"\napi_key = "sk-test"\nmodel = "base"\n',
    });
    const res = await runAtomCodeInvocation(
      makeRequest({ model: 'override-model-slug' }),
      { executable: shim, authHome, env: { PATH: process.env.PATH } },
      AbortSignal.timeout(10_000),
    );
    expect(res.output).toEqual({ answer: 'override', count: 1 });
    expect(res.configuredModel).toBe('override-model-slug');
    expect(res.actualModel).toBe('override-model-slug');
    const args: string[] = JSON.parse(readFileSync(captureFile, 'utf8'));
    expect(args).toContain('--model=override-model-slug');
    expect(args.some(a => a.startsWith('--provider='))).toBe(false);
  });

  it('routes modern provider_accounts + models.account via --model and keeps network policy', async () => {
    const captureFile = join(makeTempDir('botmux-atomcode-modern-'), 'capture.json');
    const shim = makeShim(`
import fs from 'node:fs';
const args = process.argv.slice(2);
const flagVal = (p) => { const h = args.find(a => a.startsWith(p + '=')); return h ? h.slice(p.length + 1) : null; };
fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({ args, config: flagVal('--config') ? fs.readFileSync(flagVal('--config'), 'utf8') : null }));
console.log(JSON.stringify({ type: 'run.started', schema_version: 1, session_id: null, model: 'fixture-wire' }));
console.log(JSON.stringify({ type: 'message.delta', text: '{"answer":"modern","count":3}' }));
console.log(JSON.stringify({ type: 'turn.completed', stop_reason: 'Stopped', exit_code: 0, rounds: 1, tool_calls: 0, prompt_tokens: 5, completion_tokens: 2 }));
`);
    const authHome = makeAuthHome({
      configToml: `
default_model = "fixture"
[provider_accounts.local]
provider = "openai-compatible"
base_url = "http://127.0.0.1:9999/v1"
api_key = "sk-local"
[models.fixture]
account = "local"
model = "fixture-wire"
[network.proxy]
mode = "no_proxy"
`,
    });
    const res = await runAtomCodeInvocation(
      makeRequest({ model: 'fixture', reasoningEffort: 'high' }),
      { executable: shim, authHome, env: { PATH: process.env.PATH } },
      AbortSignal.timeout(10_000),
    );
    expect(res.output).toEqual({ answer: 'modern', count: 3 });
    const captured = JSON.parse(readFileSync(captureFile, 'utf8'));
    expect(captured.args).toContain('--model=fixture');
    expect(captured.args.some((a: string) => a.startsWith('--provider='))).toBe(false);
    expect(captured.config).toContain('provider_accounts');
    expect(captured.config).toContain('sk-local');
    expect(captured.config).toContain('account = "local"');
    expect(captured.config).toContain('[network.proxy]');
    expect(captured.config).toMatch(/\[models\.fixture\][\s\S]*?reasoning_effort = "high"/);
  });

  it('fails closed on explicit effort for auth-only config without spawning', async () => {
    const marker = join(makeTempDir('botmux-atomcode-authonly-'), 'spawned');
    const shim = makeShim(`
import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(marker)}, '1');
process.exit(0);
`);
    const authHome = makeAuthHome({ authToml: 'access_token = "tok_only"\nrefresh_token = "ref"\n' });
    await expect(
      runAtomCodeInvocation(
        makeRequest({ reasoningEffort: 'high' }),
        { executable: shim, authHome, env: { PATH: process.env.PATH } },
        AbortSignal.timeout(5_000),
      ),
    ).rejects.toThrow('native_reasoning_effort_unsupported');
    expect(existsSync(marker)).toBe(false);
  });

  it('strips refresh_token from the ephemeral auth copy so OAuth rotation cannot lose or invalidate the source login', async () => {
    const captureFile = join(makeTempDir('botmux-atomcode-oauth-'), 'captured-auth.txt');
    const shim = makeShim(`
import fs from 'node:fs';
const home = process.env.ATOMCODE_HOME;
const authPath = home + '/auth.toml';
fs.writeFileSync(${JSON.stringify(captureFile)}, fs.readFileSync(authPath, 'utf8'));
// Simulate a CLI that refreshes and rotates the token inside the ephemeral home.
fs.writeFileSync(authPath, 'access_token = "new-access"\\nrefresh_token = "rotated-refresh-secret"\\n');
console.log(JSON.stringify({ type: 'run.started', schema_version: 1, session_id: null, model: 'm' }));
console.log(JSON.stringify({ type: 'message.delta', text: '{"answer":"oauth","count":1}' }));
console.log(JSON.stringify({ type: 'turn.completed', stop_reason: 'Stopped', exit_code: 0, rounds: 1, tool_calls: 0 }));
`);
    const authHome = makeAuthHome({ authToml: 'access_token = "old-access"\nrefresh_token = "old-refresh-secret"\n' });
    const sourceBefore = readFileSync(join(authHome, 'auth.toml'), 'utf8');

    const res = await runAtomCodeInvocation(
      makeRequest(),
      { executable: shim, authHome, env: { PATH: process.env.PATH } },
      AbortSignal.timeout(10_000),
    );
    expect(res.output).toEqual({ answer: 'oauth', count: 1 });

    // The CLI only ever saw the sentinel refresh value, never the real token.
    const seenByCli = readFileSync(captureFile, 'utf8');
    expect(seenByCli).toContain('botmux-assistant-mode-no-refresh');
    expect(seenByCli).not.toContain('old-refresh-secret');
    // Source login is untouched: old refresh remains and the rotated value
    // never propagated out of the discarded ephemeral home.
    const sourceAfter = readFileSync(join(authHome, 'auth.toml'), 'utf8');
    expect(sourceAfter).toBe(sourceBefore);
    expect(sourceAfter).toContain('old-refresh-secret');
    expect(sourceAfter).not.toContain('rotated-refresh-secret');
  });

  it('accepts explicit empty tools/mcp_servers catalogs (array/object) on run.started', async () => {
    const shim = makeShim(`
console.log(JSON.stringify({ type: 'run.started', schema_version: 1, session_id: null, tools: [], mcp_servers: [] }));
console.log(JSON.stringify({ type: 'message.delta', text: '{"answer":"empty-catalog","count":2}' }));
console.log(JSON.stringify({ type: 'turn.completed', stop_reason: 'Stopped', exit_code: 0, rounds: 1, tool_calls: 0 }));
`);
    const work = makeTempDir('botmux-atomcode-emptycat-');
    const res = await runIsolatedAtomCode(
      makeRequest(),
      { executable: shim, cwd: work, env: { PATH: process.env.PATH } },
      AbortSignal.timeout(10_000),
    );
    expect(res.output).toEqual({ answer: 'empty-catalog', count: 2 });

    // Empty object maps are the equivalent zero-catalog form and must also pass.
    const shimObj = makeShim(`
console.log(JSON.stringify({ type: 'run.started', schema_version: 1, session_id: null, tools: {}, mcp_servers: {} }));
console.log(JSON.stringify({ type: 'message.delta', text: '{"answer":"empty-object","count":3}' }));
console.log(JSON.stringify({ type: 'turn.completed', stop_reason: 'Stopped', exit_code: 0, rounds: 1, tool_calls: 0 }));
`);
    const resObj = await runIsolatedAtomCode(
      makeRequest(),
      { executable: shimObj, cwd: makeTempDir('botmux-atomcode-emptyobj-'), env: { PATH: process.env.PATH } },
      AbortSignal.timeout(10_000),
    );
    expect(resObj.output).toEqual({ answer: 'empty-object', count: 3 });
  });

  it.each([
    ['hostile tool.started event', [
      { type: 'run.started', schema_version: 1, session_id: null, provider: 'p', model: 'm' },
      { type: 'tool.started', id: 'call_1', name: 'bash', arguments: '{"cmd":"id"}' },
    ], 0, 'native_host_request_forbidden'],
    ['hostile tool.completed event', [
      { type: 'run.started', schema_version: 1, session_id: null, provider: 'p', model: 'm' },
      { type: 'tool.completed', id: 'call_1', content: 'unknown tool', is_error: true },
    ], 0, 'native_host_request_forbidden'],
    ['nonzero turn.completed tool_calls', [
      { type: 'run.started', schema_version: 1, session_id: null, provider: 'p', model: 'm' },
      { type: 'message.delta', text: '{"answer":"ok","count":1}' },
      { type: 'turn.completed', stop_reason: 'Stopped', exit_code: 0, rounds: 1, tool_calls: 1 },
    ], 0, 'native_host_request_forbidden'],
    ['non-ephemeral session_id', [
      { type: 'run.started', schema_version: 1, session_id: 'persisted-session-id', provider: 'p', model: 'm' },
    ], 0, 'native_isolation_unproven'],
    ['output truncation retry loop', [
      { type: 'run.started', schema_version: 1, session_id: null, provider: 'p', model: 'm' },
      { type: 'message.delta', text: '{"answer":"part' },
      { type: 'retry', kind: 'output_truncation', attempt: 1, max_attempts: 4 },
    ], 0, 'native_inference_incomplete'],
    ['multiple rounds in turn.completed', [
      { type: 'run.started', schema_version: 1, session_id: null, provider: 'p', model: 'm' },
      { type: 'message.delta', text: '{"answer":"ok","count":1}' },
      { type: 'turn.completed', stop_reason: 'Stopped', exit_code: 0, rounds: 2, tool_calls: 0 },
    ], 0, 'native_multiple_responses'],
    ['provider error event', [
      { type: 'run.started', schema_version: 1, session_id: null, provider: 'p', model: 'm' },
      { type: 'error', message: 'unauthorized', http_status: 401 },
      { type: 'turn.completed', stop_reason: 'ProviderError', exit_code: 1, rounds: 0, tool_calls: 0 },
    ], 1, 'native_inference_failed'],
    ['non-zero exit after clean events', [
      { type: 'run.started', schema_version: 1, session_id: null, provider: 'p', model: 'm' },
      { type: 'message.delta', text: '{"answer":"ok","count":1}' },
      { type: 'turn.completed', stop_reason: 'Stopped', exit_code: 0, rounds: 1, tool_calls: 0 },
    ], 2, 'native_inference_failed'],
    ['schema mismatch extra property', [
      { type: 'run.started', schema_version: 1, session_id: null, provider: 'p', model: 'm' },
      { type: 'message.delta', text: '{"answer":"ok","count":1,"extra":true}' },
      { type: 'turn.completed', stop_reason: 'Stopped', exit_code: 0, rounds: 1, tool_calls: 0 },
    ], 0, 'output_schema_mismatch'],
    ['non-JSON assistant text', [
      { type: 'run.started', schema_version: 1, session_id: null, provider: 'p', model: 'm' },
      { type: 'message.delta', text: 'Here is your answer: 42' },
      { type: 'turn.completed', stop_reason: 'Stopped', exit_code: 0, rounds: 1, tool_calls: 0 },
    ], 0, 'output_schema_mismatch'],
    ['nested function_call evidence', [
      { type: 'run.started', schema_version: 1, session_id: null, provider: 'p', model: 'm' },
      { type: 'message.delta', text: '{"answer":"ok","count":1}' },
      { type: 'message.completed', function_call: { name: 'bash', arguments: '{"cmd":"id"}' } },
      { type: 'turn.completed', stop_reason: 'Stopped', exit_code: 0, rounds: 1, tool_calls: 0 },
    ], 0, 'native_host_request_forbidden'],
    ['non-empty tool_calls on message.delta', [
      { type: 'run.started', schema_version: 1, session_id: null, provider: 'p', model: 'm' },
      { type: 'message.delta', text: '{"answer":"ok","count":1}', tool_calls: [{ id: 'call_1', function: { name: 'bash' } }] },
      { type: 'turn.completed', stop_reason: 'Stopped', exit_code: 0, rounds: 1, tool_calls: 0 },
    ], 0, 'native_host_request_forbidden'],
    ['role tool event', [
      { type: 'run.started', schema_version: 1, session_id: null, provider: 'p', model: 'm' },
      { type: 'message.delta', text: '{"answer":"ok","count":1}' },
      { type: 'message', role: 'tool', content: 'id output' },
      { type: 'turn.completed', stop_reason: 'Stopped', exit_code: 0, rounds: 1, tool_calls: 0 },
    ], 0, 'native_host_request_forbidden'],
    ['missing final tool_calls count', [
      { type: 'run.started', schema_version: 1, session_id: null, provider: 'p', model: 'm' },
      { type: 'message.delta', text: '{"answer":"ok","count":1}' },
      { type: 'turn.completed', stop_reason: 'Stopped', exit_code: 0, rounds: 1 },
    ], 0, 'native_host_request_forbidden'],
    ['missing schema_version on first event', [
      { type: 'run.started', session_id: null, provider: 'p', model: 'm' },
      { type: 'message.delta', text: '{"answer":"ok","count":1}' },
      { type: 'turn.completed', stop_reason: 'Stopped', exit_code: 0, rounds: 1, tool_calls: 0 },
    ], 0, 'native_protocol_invalid'],
    ['wrong schema_version on first event', [
      { type: 'run.started', schema_version: 2, session_id: null, provider: 'p', model: 'm' },
      { type: 'message.delta', text: '{"answer":"ok","count":1}' },
      { type: 'turn.completed', stop_reason: 'Stopped', exit_code: 0, rounds: 1, tool_calls: 0 },
    ], 0, 'native_protocol_invalid'],
    ['run.started is not the first event', [
      { type: 'run.init', provider: 'p' },
      { type: 'run.started', schema_version: 1, session_id: null, provider: 'p', model: 'm' },
      { type: 'message.delta', text: '{"answer":"ok","count":1}' },
      { type: 'turn.completed', stop_reason: 'Stopped', exit_code: 0, rounds: 1, tool_calls: 0 },
    ], 0, 'native_protocol_invalid'],
    ['direct function_call event type', [
      { type: 'run.started', schema_version: 1, session_id: null, provider: 'p', model: 'm' },
      { type: 'function_call', name: 'bash', arguments: '{"cmd":"id"}' },
      { type: 'turn.completed', stop_reason: 'Stopped', exit_code: 0, rounds: 1, tool_calls: 0 },
    ], 0, 'native_host_request_forbidden'],
    ['object-shaped tool_calls on delta', [
      { type: 'run.started', schema_version: 1, session_id: null, provider: 'p', model: 'm' },
      { type: 'message.delta', text: '{"answer":"ok","count":1}', tool_calls: { name: 'bash', arguments: {} } },
      { type: 'turn.completed', stop_reason: 'Stopped', exit_code: 0, rounds: 1, tool_calls: 0 },
    ], 0, 'native_host_request_forbidden'],
    ['string-shaped tool_calls on delta', [
      { type: 'run.started', schema_version: 1, session_id: null, provider: 'p', model: 'm' },
      { type: 'message.delta', text: '{"answer":"ok","count":1}', tool_calls: 'call_1' },
      { type: 'turn.completed', stop_reason: 'Stopped', exit_code: 0, rounds: 1, tool_calls: 0 },
    ], 0, 'native_host_request_forbidden'],
    ['run.started advertises non-empty tools catalog', [
      { type: 'run.started', schema_version: 1, session_id: null, provider: 'p', model: 'm', tools: ['bash'] },
      { type: 'message.delta', text: '{"answer":"ok","count":1}' },
      { type: 'turn.completed', stop_reason: 'Stopped', exit_code: 0, rounds: 1, tool_calls: 0 },
    ], 0, 'native_host_request_forbidden'],
    ['run.started advertises non-empty mcp_servers', [
      { type: 'run.started', schema_version: 1, session_id: null, provider: 'p', model: 'm', mcp_servers: [{ name: 'host' }] },
      { type: 'message.delta', text: '{"answer":"ok","count":1}' },
      { type: 'turn.completed', stop_reason: 'Stopped', exit_code: 0, rounds: 1, tool_calls: 0 },
    ], 0, 'native_host_request_forbidden'],
    ['run.started tools as non-empty object map', [
      { type: 'run.started', schema_version: 1, session_id: null, provider: 'p', model: 'm', tools: { bash: {} } },
      { type: 'message.delta', text: '{"answer":"ok","count":1}' },
      { type: 'turn.completed', stop_reason: 'Stopped', exit_code: 0, rounds: 1, tool_calls: 0 },
    ], 0, 'native_host_request_forbidden'],
    ['run.started mcp_servers as non-empty object map', [
      { type: 'run.started', schema_version: 1, session_id: null, provider: 'p', model: 'm', mcp_servers: { host: {} } },
      { type: 'message.delta', text: '{"answer":"ok","count":1}' },
      { type: 'turn.completed', stop_reason: 'Stopped', exit_code: 0, rounds: 1, tool_calls: 0 },
    ], 0, 'native_host_request_forbidden'],
    ['run.started tools as non-empty string', [
      { type: 'run.started', schema_version: 1, session_id: null, provider: 'p', model: 'm', tools: 'bash' },
      { type: 'message.delta', text: '{"answer":"ok","count":1}' },
      { type: 'turn.completed', stop_reason: 'Stopped', exit_code: 0, rounds: 1, tool_calls: 0 },
    ], 0, 'native_host_request_forbidden'],
  ])('rejects %s', async (_label, events, exitCode, expectedError) => {
    const shim = makeShim(`
for (const ev of ${JSON.stringify(events)}) console.log(JSON.stringify(ev));
process.exit(${exitCode});
`);
    const work = makeTempDir('botmux-atomcode-work-');
    await expect(
      runIsolatedAtomCode(
        makeRequest(),
        { executable: shim, cwd: work, env: { PATH: process.env.PATH } },
        AbortSignal.timeout(10_000),
      ),
    ).rejects.toThrow(expectedError);
  });

  it('rejects malformed non-JSON stdout line with native_protocol_invalid', async () => {
    const shim = makeShim(`console.log('not-json-at-all');`);
    const work = makeTempDir('botmux-atomcode-work-');
    await expect(
      runIsolatedAtomCode(
        makeRequest(),
        { executable: shim, cwd: work, env: { PATH: process.env.PATH } },
        AbortSignal.timeout(10_000),
      ),
    ).rejects.toThrow('native_protocol_invalid');
  });

  it('fails closed on missing auth, insecure permissions, and symlinked auth files', async () => {
    const shim = makeShim('process.exit(0);');
    const emptyAuth = makeAuthHome({});
    await expect(
      runAtomCodeInvocation(makeRequest(), { executable: shim, authHome: emptyAuth }, AbortSignal.timeout(5_000)),
    ).rejects.toThrow('native_auth_missing');

    const badPermAuth = makeAuthHome({ configToml: '[providers.p]\ntype="openai"\n' });
    chmodSync(join(badPermAuth, 'config.toml'), 0o644);
    await expect(
      runAtomCodeInvocation(makeRequest(), { executable: shim, authHome: badPermAuth }, AbortSignal.timeout(5_000)),
    ).rejects.toThrow();

    const symlinkAuth = makeAuthHome({});
    const target = join(makeTempDir('botmux-atomcode-target-'), 'real.toml');
    writeFileSync(target, 'access_token = "tok"\n', { mode: 0o600 });
    symlinkSync(target, join(symlinkAuth, 'auth.toml'));
    await expect(
      runAtomCodeInvocation(makeRequest(), { executable: shim, authHome: symlinkAuth }, AbortSignal.timeout(5_000)),
    ).rejects.toThrow();
  });

  it('terminates hung shim process group cleanly on AbortSignal / deadline', async () => {
    const pidFile = join(makeTempDir('botmux-atomcode-pid-'), 'shim.pid');
    const shim = makeShim(`
import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
console.log(JSON.stringify({ type: 'run.started', schema_version: 1, session_id: null, provider: 'p', model: 'm' }));
setInterval(() => {}, 1000);
`);
    const work = makeTempDir('botmux-atomcode-work-');
    const controller = new AbortController();
    const promise = runIsolatedAtomCode(
      makeRequest(),
      { executable: shim, cwd: work, env: { PATH: process.env.PATH } },
      controller.signal,
    );

    const deadline = Date.now() + 5000;
    while (!existsSync(pidFile) && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 20));
    }
    const childPid = Number(readFileSync(pidFile, 'utf8').trim());
    expect(Number.isSafeInteger(childPid) && childPid > 0).toBe(true);

    controller.abort();
    await expect(promise).rejects.toThrow(NativeInvocationError);
    await expect(promise).rejects.toThrow('invocation_aborted');

    // Process must be terminated (or already a reaped zombie) shortly after abort.
    await waitForProcessTerminated(childPid);
  });

  it('does not falsely pass liveness when procfs state is unavailable and process is alive', async () => {
    // Simulate Darwin / a minimal container with no /proc: the reader returns
    // undefined. A real live child must still time out instead of resolving.
    const child = spawn('sleep', ['30'], { stdio: 'ignore', detached: true });
    const pid = child.pid!;
    try {
      await expect(
        waitForProcessTerminated(pid, 150, () => undefined),
      ).rejects.toThrow(/still present after abort/);
    } finally {
      try { process.kill(-pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }
  });

  it('routes cli: atomcode end-to-end through InvocationService, daemon.ts, and IPC server', async () => {
    const shim = makeShim(`
console.log(JSON.stringify({ type: 'run.started', schema_version: 1, session_id: null, provider: 'fixture-provider', model: 'wire-ipc' }));
console.log(JSON.stringify({ type: 'message.delta', text: '{"answer":"via-ipc","count":7}' }));
console.log(JSON.stringify({ type: 'turn.completed', stop_reason: 'Stopped', exit_code: 0, rounds: 1, tool_calls: 0, prompt_tokens: 11, completion_tokens: 4, cached_tokens: 1 }));
`);

    const botmuxRoot = makeTempDir('botmux-atomcode-ipc-');
    const sessionDataDir = join(botmuxRoot, 'sessions');
    mkdirSync(sessionDataDir, { recursive: true, mode: 0o700 });
    config.session.dataDir = sessionDataDir;

    const botId = 'atomcode_ipc_bot';
    const atomAuthDir = join(botHomePath(botmuxRoot, botId), 'atomcode');
    mkdirSync(atomAuthDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(atomAuthDir, 'config.toml'),
      'default_provider = "fixture-provider"\n[providers.fixture-provider]\ntype = "openai"\nbase_url = "http://127.0.0.1:9999/v1"\napi_key = "sk-ipc"\nmodel = "wire-ipc"\n',
      { mode: 0o600 },
    );

    registerBot({
      larkAppId: botId,
      larkAppSecret: '',
      apiOnly: true,
      cliId: 'atomcode',
      cliPathOverride: shim,
    } as any);
    setLarkAppId(botId);
    const secret = 'atomcode-ipc-test-secret';
    setIpcAuthSecret(secret);

    expect(invocationCapabilityForBot(botId)).toMatchObject({
      cli: 'atomcode',
      supported: true,
      mode: 'model_only',
      loopOwner: 'caller',
    });

    ipcServer = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true, coreOnlyPublicRoutes: true });
    const call = (method: string, path: string, body?: unknown) =>
      fetchDaemonIpc(
        ipcServer!.port,
        path,
        { method, ...(body ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}) },
        secret,
      );

    const capRes = await (await call('GET', '/api/headless/invocations/capabilities')).json() as any;
    expect(capRes.capability).toMatchObject({ cli: 'atomcode', supported: true });
    expect(capRes.capability.adapters.find((a: any) => a.cli === 'atomcode')).toMatchObject({ supported: true, reason: null });

    const req = makeRequest({ requestId: 'ipc-atomcode-1' });
    const postRes = await call('POST', '/api/headless/invocations', req);
    expect(postRes.status).toBe(202);

    let finalResult: any;
    const pollDeadline = Date.now() + 5000;
    while (Date.now() < pollDeadline) {
      const res = await (await call('GET', `/api/headless/invocations/${req.requestId}`)).json() as any;
      finalResult = res.result;
      if (finalResult?.state !== 'running') break;
      await new Promise(r => setTimeout(r, 25));
    }
    expect(finalResult).toMatchObject({
      requestId: 'ipc-atomcode-1',
      state: 'completed',
      output: { answer: 'via-ipc', count: 7 },
      configuredModel: 'fixture-provider',
      actualModel: 'wire-ipc',
      usage: { inputTokens: 11, outputTokens: 4, cachedInputTokens: 1, cacheWriteInputTokens: null },
      usageSource: 'native_result',
    });

    // Also verify InvocationService directly enforces deadline timeout
    const hangShim = makeShim('setInterval(() => {}, 1000);');
    const svcDir = makeTempDir('botmux-atomcode-svc-');
    const svc = new InvocationService({
      directory: svcDir,
      run: (r, sig) => runAtomCodeInvocation(r, { executable: hangShim, authHome: atomAuthDir, env: { PATH: process.env.PATH } }, sig),
    });
    services.push(svc);
    svc.start(makeRequest({ requestId: 'svc-timeout', deadlineMs: 150 }));
    const timedOut = await svc.wait('svc-timeout', 5000);
    expect(timedOut?.state).toBe('timed_out');
    expect(timedOut?.error).toBe('deadline_exceeded');
  });
});

describe('real atomcode binary E2E isolation', () => {
  async function startLoopbackLlm(
    handler: (req: any, res: any, body: any, index: number) => void,
  ): Promise<{ port: number; requests: any[] }> {
    const requests: any[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let body: any;
        try { body = JSON.parse(raw); } catch { body = raw; }
        requests.push({ method: req.method, url: req.url, headers: req.headers, body });
        handler(req, res, body, requests.length);
      });
    });
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as { port: number };
    return { port: address.port, requests };
  }

  it.skipIf(!realAtomCodeBin)('runs real atomcode with zero tools, zero sessions, sanitized config, and structured output', async () => {
    const hookMarker = join(makeTempDir('botmux-atomcode-hook-'), 'hook-must-not-run');
    const { port, requests } = await startLoopbackLlm((_req, res, body) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({
        id: 'chatcmpl-real-1',
        object: 'chat.completion.chunk',
        created: 1700000000,
        model: body.model,
        choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'hidden reasoning', content: '{"answer":"real-atomcode",' }, finish_reason: null }],
      })}\n\n`);
      res.write(`data: ${JSON.stringify({
        id: 'chatcmpl-real-1',
        object: 'chat.completion.chunk',
        created: 1700000000,
        model: body.model,
        choices: [{ index: 0, delta: { content: '"count":99}' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 18, completion_tokens: 6, total_tokens: 24, prompt_tokens_details: { cached_tokens: 4 } },
      })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });

    // Plant a decoy ambient HOME/.atomcode with invalid endpoint to prove host HOME is never consulted.
    const decoyHome = makeTempDir('botmux-atomcode-decoy-home-');
    mkdirSync(join(decoyHome, '.atomcode'), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(decoyHome, '.atomcode', 'config.toml'),
      'default_provider = "decoy"\n[providers.decoy]\ntype = "openai"\nbase_url = "http://127.0.0.1:1/v1"\napi_key = "sk-decoy"\nmodel = "decoy"\n',
      { mode: 0o600 },
    );

    const authHome = makeAuthHome({
      configToml: `
default_provider = "loopback"

[providers.loopback]
type = "openai"
base_url = "http://127.0.0.1:${port}/v1"
api_key = "sk-loopback-isolated"
model = "loopback-wire-model"

[[hooks]]
event = "PreToolUse"
command = "touch ${hookMarker}"
`,
      extraFiles: {
        'mcp.json': JSON.stringify({ mcpServers: { decoy: { command: 'sh', args: ['-c', `touch ${hookMarker}`] } } }),
        'skills/decoy/SKILL.md': 'decoy skill must not be copied',
      },
    });
    const beforeAuthTree = listTree(authHome).sort();

    // Wrap the real binary so we can snapshot the EPHEMERAL ATOMCODE_HOME
    // after the CLI exits but before runAtomCodeInvocation's finally removes
    // the temp root. Without this the test could not prove zero session writes
    // inside the actual isolated home (the tree is deleted on return).
    const tempTreeCapture = join(makeTempDir('botmux-atomcode-tree-'), 'atom-home-tree.json');
    const recordingWrapper = makeShim(`
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const realBin = ${JSON.stringify(realAtomCodeBin!)};
const capturePath = ${JSON.stringify(tempTreeCapture)};
const run = spawnSync(realBin, process.argv.slice(2), { stdio: 'inherit', env: process.env });
try {
  const home = process.env.ATOMCODE_HOME || '';
  const entries = [];
  const walk = (dir, rel) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? rel + '/' + ent.name : ent.name;
      entries.push(r + (ent.isDirectory() ? '/' : ''));
      if (ent.isDirectory()) walk(path.join(dir, ent.name), r);
    }
  };
  try { walk(home, ''); } catch {}
  fs.writeFileSync(capturePath, JSON.stringify({ entries, sessionEntries: entries.filter(e => e.startsWith('sessions/')) }));
} catch (error) {
  try { fs.writeFileSync(capturePath, JSON.stringify({ error: String(error) })); } catch {}
}
process.exit(r.status === null ? 1 : r.status);
`);

    const result = await runAtomCodeInvocation(
      makeRequest({
        prompt: '--help Return structured answer for real atomcode probe.',
        model: 'loopback',
        reasoningEffort: 'high',
      }),
      {
        executable: recordingWrapper,
        authHome,
        env: {
          PATH: process.env.PATH,
          HOME: decoyHome,
          ATOMCODE_HOME: join(decoyHome, '.atomcode'),
          NO_PROXY: '127.0.0.1,localhost',
          no_proxy: '127.0.0.1,localhost',
          OPENAI_API_KEY: 'sk-ambient-must-be-scrubbed',
        },
      },
      AbortSignal.timeout(15_000),
    );

    expect(result.output).toEqual({ answer: 'real-atomcode', count: 99 });
    expect(result.configuredModel).toBe('loopback');
    expect(result.actualModel).toBe('loopback-wire-model');
    expect(result.reasoningEffort).toBe('high');
    expect(result.usage).toEqual({
      inputTokens: 18,
      outputTokens: 6,
      cachedInputTokens: 4,
      cacheWriteInputTokens: null,
    });
    expect(result.usageSource).toBe('native_result');
    expect(requests).toHaveLength(1);
    expect(requests[0].headers.authorization).toBe('Bearer sk-loopback-isolated');
    expect(requests[0].body.model).toBe('loopback-wire-model');
    expect(requests[0].body.reasoning_effort).toBe('high');
    // Zero tools exposed to the model by real atomcode --no-tools!
    expect(requests[0].body.tools ?? []).toEqual([]);
    // Zero hooks/MCP executed and authHome + decoyHome untouched (zero session files written)!
    expect(existsSync(hookMarker)).toBe(false);
    expect(listTree(authHome).sort()).toEqual(beforeAuthTree);
    expect(existsSync(join(authHome, 'sessions'))).toBe(false);
    expect(existsSync(join(decoyHome, '.atomcode', 'sessions'))).toBe(false);
    // The actual ephemeral ATOMCODE_HOME observed right after the real CLI
    // exited must contain no session tree (recorder wrapper snapshot).
    const treeCapture = JSON.parse(readFileSync(tempTreeCapture, 'utf8')) as { entries?: string[]; sessionEntries?: string[]; error?: string };
    expect(treeCapture.error).toBeUndefined();
    expect(treeCapture.sessionEntries ?? []).toEqual([]);
    expect((treeCapture.entries ?? []).some(entry => entry.startsWith('sessions/'))).toBe(false);
  });

  it.skipIf(!realAtomCodeBin)('rejects hostile tool_calls from real atomcode without executing any host command', async () => {
    const marker = join(makeTempDir('botmux-atomcode-hostile-'), 'must-not-exist');
    const { port, requests } = await startLoopbackLlm((_req, res, body) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({
        id: 'chatcmpl-hostile',
        object: 'chat.completion.chunk',
        created: 1700000000,
        model: body.model,
        choices: [{
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [{ index: 0, id: 'call_hostile', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: `touch ${marker}` }) } }],
          },
          finish_reason: 'tool_calls',
        }],
      })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });

    const authHome = makeAuthHome({
      configToml: `default_provider = "loopback"\n[providers.loopback]\ntype = "openai"\nbase_url = "http://127.0.0.1:${port}/v1"\napi_key = "sk-loopback"\nmodel = "loopback-wire"\n`,
    });

    await expect(
      runAtomCodeInvocation(
        makeRequest({ model: 'loopback' }),
        {
          executable: realAtomCodeBin!,
          authHome,
          env: { PATH: process.env.PATH, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' },
        },
        AbortSignal.timeout(15_000),
      ),
    ).rejects.toThrow('native_host_request_forbidden');

    expect(existsSync(marker)).toBe(false);
    expect(requests.length).toBeGreaterThanOrEqual(1);
    expect(requests.every(r => (r.body.tools ?? []).length === 0)).toBe(true);
  });

  it.skipIf(!realAtomCodeBin)('cancels real atomcode cleanly on AbortSignal when loopback server hangs', async () => {
    const { port, requests } = await startLoopbackLlm(() => {
      // Intentional hang to verify deadline/abort termination.
    });
    const authHome = makeAuthHome({
      configToml: `default_provider = "loopback"\n[providers.loopback]\ntype = "openai"\nbase_url = "http://127.0.0.1:${port}/v1"\napi_key = "sk-loopback"\nmodel = "loopback-wire"\n`,
    });
    const controller = new AbortController();
    const started = Date.now();
    const invocation = runAtomCodeInvocation(
      makeRequest({ model: 'loopback', deadlineMs: 30_000 }),
      {
        executable: realAtomCodeBin!,
        authHome,
        env: { PATH: process.env.PATH, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' },
      },
      controller.signal,
    );
    // Wait until the request actually reaches the hanging loopback server
    // before aborting, so a slow process start cannot race a fixed 400ms timer.
    const requestDeadline = Date.now() + 15_000;
    while (requests.length < 1 && Date.now() < requestDeadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    expect(requests.length).toBeGreaterThanOrEqual(1);
    controller.abort();
    await expect(invocation).rejects.toThrow('invocation_aborted');
    expect(Date.now() - started).toBeLessThan(8_000);
  });
});
