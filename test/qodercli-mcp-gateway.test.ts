import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { createAtomcodeAdapter } from '../src/adapters/cli/atomcode.js';
import { createQodercliAdapter } from '../src/adapters/cli/qodercli.js';
import { resolveCommandReal } from '../src/adapters/cli/registry.js';
import {
  defaultGatewayEntry,
  ensureGatewayEntry,
  ensureQoderGatewayForAcpSession,
  ensureQoderGatewayForEnv,
  inspectGatewayEntry,
  resolveQoderGatewayConfigPathForEnv,
} from '../src/core/plugins/mcp/gateway-installer.js';
import {
  MCP_GATEWAY_FORWARDED_ENV_KEYS,
  MCP_GATEWAY_INSTALL_ENTRY_ENV,
  MCP_GATEWAY_OWNER_ENV,
  MCP_GATEWAY_REQUIRED_ENV,
} from '../src/core/plugins/mcp/environment.js';
import { spawnTsScript, tsRunnerPrefix } from './helpers/ts-runner.js';

const FAKE_QODER_ACP_MCP_CAPTURE = `
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const logFile = process.env.QODER_MCP_TEST_LOG;
const log = (entry) => {
  if (!logFile) return;
  appendFileSync(logFile, JSON.stringify(entry) + '\\n');
};
const send = (obj) => {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
};

let hasBotmuxEntry = false;
try {
  const settingsPath = join(process.env.QODER_CONFIG_DIR ?? '', 'settings.json');
  const cfg = JSON.parse(readFileSync(settingsPath, 'utf8'));
  hasBotmuxEntry = !!(cfg && cfg.mcpServers && cfg.mcpServers.botmux);
} catch { hasBotmuxEntry = false; }

log({
  type: 'spawn',
  hasMcpEnvVar: 'BOTMUX_QODER_MCP_SERVERS_JSON' in process.env,
  hasBotmuxEntry,
  configDirEnv: process.env.QODER_CONFIG_DIR ?? null,
});

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log({ type: 'rpc', method: msg.method, params: msg.params });

  const { id, method, params } = msg;
  if (method === 'initialize') {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'qodercli', version: '1.1.103' },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, close: {}, fork: {}, list: {}, delete: {} },
        },
      },
    });
    return;
  }
  if (method === 'session/new') {
    send({
      id,
      result: {
        sessionId: 'qoder-mcp-sess-new',
        modes: { currentModeId: 'yolo', availableModes: [{ id: 'yolo', name: 'YOLO' }] },
        models: { currentModelId: 'qoder-pro', availableModels: [{ modelId: 'qoder-pro', name: 'qoder-pro' }] },
        configOptions: [],
      },
    });
    return;
  }
  if (method === 'session/resume') {
    send({
      id,
      result: {
        sessionId: params.sessionId,
        modes: { currentModeId: 'yolo', availableModes: [{ id: 'yolo', name: 'YOLO' }] },
        models: { currentModelId: 'qoder-pro', availableModels: [{ modelId: 'qoder-pro', name: 'qoder-pro' }] },
        configOptions: [],
      },
    });
    return;
  }
  if (method === 'session/set_mode') {
    send({ id, result: {} });
    return;
  }
  if (method === 'session/prompt') {
    send({
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'mcp-ok' } },
      },
    });
    send({ id, result: { stopReason: 'end_turn' } });
    return;
  }
  if (method === 'session/close') {
    send({ id, result: {} });
    return;
  }
});
`;

function frameMessage(content: string, turnId: string): string {
  const payload = Buffer.from(JSON.stringify({
    type: 'message',
    content,
    turnId,
  })).toString('base64');
  return `::botmux-qodercli:${payload}\r`;
}

describe('Qoder CLI MCP Gateway installer & wiring', () => {
  let root: string;
  let home: string;
  const spawnedChildren: ChildProcessWithoutNullStreams[] = [];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'botmux-qoder-mcp-'));
    home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    vi.stubEnv('HOME', home);
    vi.stubEnv('QODER_CONFIG_DIR', '');
    vi.stubEnv('BOTMUX_BIN_PATH', join(home, '.botmux', 'bin', 'botmux'));
  });

  afterEach(async () => {
    for (const child of spawnedChildren.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        await new Promise<void>((done) => {
          const timer = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch { /* exited */ }
            done();
          }, 2_000);
          child.once('exit', () => {
            clearTimeout(timer);
            done();
          });
        });
      }
    }
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('creates fresh settings.json with 0600 mode and preserves security/permissions/model/hooks/other mcpServers', () => {
    const adapter = createQodercliAdapter('/bin/true');
    const settingsPath = join(realpathSync(home), '.qoder', 'settings.json');
    expect(adapter.mcpGateway).toEqual({
      configPath: settingsPath,
      format: 'qoder-json',
    });

    expect(inspectGatewayEntry(adapter)).toEqual({
      cliId: 'qodercli',
      state: 'absent',
      configPath: settingsPath,
    });

    // Fresh creation
    const freshReport = ensureGatewayEntry(adapter, {
      command: join(home, '.botmux', 'bin', 'botmux'),
      args: ['mcp', 'serve'],
      maxToolTimeoutMs: 750_000,
    });
    expect(freshReport).toEqual({
      cliId: 'qodercli',
      state: 'installed',
      configPath: settingsPath,
    });
    expect(statSync(settingsPath).mode & 0o777).toBe(0o600);
    expect(inspectGatewayEntry(adapter).state).toBe('configured');

    // Now pre-populate settings.json with rich user keys + sibling MCP servers
    const existing = {
      security: { trustedPaths: ['/workspace/project'], sandbox: true },
      permissions: { allow: ['Read', 'Grep'], deny: ['Bash(rm -rf *)'] },
      model: 'qoder-pro',
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: '/bin/true' }] }] },
      customTheme: 'midnight',
      mcpServers: {
        keepStdio: {
          command: '/usr/local/bin/demo-mcp',
          args: ['--stdio'],
          env: { DEMO_TOKEN: 'keep-me' },
        },
        keepHttp: {
          type: 'http',
          url: 'https://example.invalid/mcp',
          headers: { Authorization: 'Bearer keep-token' },
        },
      },
    };
    writeFileSync(settingsPath, `${JSON.stringify(existing, null, 2)}\n`, { mode: 0o644 });

    expect(inspectGatewayEntry(adapter).state).toBe('absent');
    expect(ensureGatewayEntry(adapter, {
      command: join(home, '.botmux', 'bin', 'botmux'),
      args: ['mcp', 'serve'],
      maxToolTimeoutMs: 750_000,
    }).state).toBe('installed');

    const merged = JSON.parse(readFileSync(settingsPath, 'utf8'));
    expect(merged.security).toEqual(existing.security);
    expect(merged.permissions).toEqual(existing.permissions);
    expect(merged.model).toBe('qoder-pro');
    expect(merged.hooks).toEqual(existing.hooks);
    expect(merged.customTheme).toBe('midnight');
    expect(merged.mcpServers.keepStdio).toEqual(existing.mcpServers.keepStdio);
    expect(merged.mcpServers.keepHttp).toEqual(existing.mcpServers.keepHttp);
    expect(merged.mcpServers.botmux).toEqual({
      command: join(home, '.botmux', 'bin', 'botmux'),
      args: ['mcp', 'serve'],
      timeout: 750_000,
      env: {
        [MCP_GATEWAY_OWNER_ENV]: '1',
        ...Object.fromEntries(MCP_GATEWAY_FORWARDED_ENV_KEYS.map(key => [key, `\${${key}:-}`])),
      },
    });
    expect(statSync(settingsPath).mode & 0o777).toBe(0o600);
  });

  it('supports idempotent re-install, CLI key reordering, disabled repair, malformed fail-closed, and clean removal', () => {
    const cfgDir = join(root, 'isolated-qoder');
    const settingsPath = join(cfgDir, 'settings.json');
    const adapter = {
      id: 'qodercli',
      mcpGateway: { format: 'qoder-json' as const, configPath: settingsPath },
    };
    const entry = {
      command: join(home, '.botmux', 'bin', 'botmux'),
      args: ['mcp', 'serve'],
      maxToolTimeoutMs: 600_000,
    };

    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(settingsPath, JSON.stringify({
      security: { trustedPaths: ['/repo'] },
      model: 'auto',
      mcpServers: {
        userServer: { command: '/bin/cat', args: [] },
      },
    }));

    expect(ensureGatewayEntry(adapter, entry).state).toBe('installed');
    expect(ensureGatewayEntry(adapter, entry).state).toBe('unchanged');
    expect(inspectGatewayEntry(adapter).state).toBe('configured');

    // Reordered keys (e.g., rewritten by qodercli) stay unchanged without disk rewrite
    const reordered = `${JSON.stringify({
      security: { trustedPaths: ['/repo'] },
      model: 'auto',
      mcpServers: {
        botmux: {
          env: {
            BOTMUX_MCP_GATEWAY_REQUIRED: '${BOTMUX_MCP_GATEWAY_REQUIRED:-}',
            BOTMUX_MCP_GATEWAY_SOCKET: '${BOTMUX_MCP_GATEWAY_SOCKET:-}',
            SESSION_DATA_DIR: '${SESSION_DATA_DIR:-}',
            BOTMUX_SESSION_ID: '${BOTMUX_SESSION_ID:-}',
            [MCP_GATEWAY_OWNER_ENV]: '1',
          },
          timeout: 600_000,
          args: ['mcp', 'serve'],
          command: entry.command,
        },
        userServer: { command: '/bin/cat', args: [] },
      },
    }, null, 2)}\n`;
    writeFileSync(settingsPath, reordered);
    expect(inspectGatewayEntry(adapter).state).toBe('configured');
    expect(ensureGatewayEntry(adapter, entry).state).toBe('unchanged');
    expect(readFileSync(settingsPath, 'utf8')).toBe(reordered);

    // Disabled botmux entry is detected as absent and repaired cleanly
    const disabled = JSON.parse(readFileSync(settingsPath, 'utf8'));
    disabled.mcpServers.botmux.disabled = true;
    writeFileSync(settingsPath, JSON.stringify(disabled, null, 2));
    expect(inspectGatewayEntry(adapter).state).toBe('absent');
    expect(ensureGatewayEntry(adapter, entry).state).toBe('installed');
    expect(inspectGatewayEntry(adapter).state).toBe('configured');
    expect(JSON.parse(readFileSync(settingsPath, 'utf8')).mcpServers.botmux.disabled).toBeUndefined();

    // Malformed JSON or non-object mcpServers (including null, array, primitives, truncated) fail closed without clobbering
    for (const malformed of [
      '{broken',
      '{"mcpServers": {',
      'null',
      '[]',
      JSON.stringify({ mcpServers: null }),
      JSON.stringify({ mcpServers: ['bad'] }),
      JSON.stringify({ mcpServers: 'bad' }),
    ]) {
      writeFileSync(settingsPath, malformed);
      expect(inspectGatewayEntry(adapter).state).toBe('adapter-required');
      expect(ensureGatewayEntry(adapter, entry).state).toBe('adapter-required');
      expect(readFileSync(settingsPath, 'utf8')).toBe(malformed);
    }

    // UTF-8 BOM + valid JSON parses cleanly and preserves existing keys
    writeFileSync(settingsPath, `\uFEFF${JSON.stringify({ model: 'qoder-pro', mcpServers: { keep: { command: '/bin/true', args: [] } } })}`);
    expect(ensureGatewayEntry(adapter, entry).state).toBe('installed');
    const afterBom = JSON.parse(readFileSync(settingsPath, 'utf8'));
    expect(afterBom.model).toBe('qoder-pro');
    expect(afterBom.mcpServers.keep).toEqual({ command: '/bin/true', args: [] });
    expect(afterBom.mcpServers.botmux.command).toBe(entry.command);

    // 0-byte / whitespace / BOM-only files initialize cleanly
    for (const emptyPayload of ['', '   \n', '\uFEFF  ']) {
      writeFileSync(settingsPath, emptyPayload);
      expect(inspectGatewayEntry(adapter).state).toBe('absent');
      expect(ensureGatewayEntry(adapter, entry).state).toBe('installed');
      expect(inspectGatewayEntry(adapter).state).toBe('configured');
    }
  });

  it('rejects symlinked settings.json AND symlinked QODER_CONFIG_DIR (live and dangling) fail-closed across install, inspect, remove, and buildArgs', () => {
    const cfgDir = join(root, 'symlink-qoder');
    const settingsPath = join(cfgDir, 'settings.json');
    const outsideTarget = join(root, 'outside-secret.json');
    const danglingTarget = join(root, 'does-not-exist.json');
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(outsideTarget, JSON.stringify({ secret: 'do-not-touch' }));

    const adapter = {
      id: 'qodercli',
      mcpGateway: { format: 'qoder-json' as const, configPath: settingsPath },
    };

    // Live symlink on settings.json
    symlinkSync(outsideTarget, settingsPath);
    for (const report of [
      inspectGatewayEntry(adapter),
      ensureGatewayEntry(adapter),
    ]) {
      expect(report.state).toBe('adapter-required');
      expect(report.warning).toBe('qoder_mcp_config_symlink_refused');
    }
    expect(lstatSync(settingsPath).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(outsideTarget, 'utf8'))).toEqual({ secret: 'do-not-touch' });

    // Dangling symlink on settings.json
    rmSync(settingsPath);
    symlinkSync(danglingTarget, settingsPath);
    for (const report of [
      inspectGatewayEntry(adapter),
      ensureGatewayEntry(adapter),
    ]) {
      expect(report.state).toBe('adapter-required');
      expect(report.warning).toBe('qoder_mcp_config_symlink_refused');
    }
    expect(lstatSync(settingsPath).isSymbolicLink()).toBe(true);
    expect(existsSync(danglingTarget)).toBe(false);

    // Live symlink on <QODER_CONFIG_DIR> itself -> outside victim dir (must not follow, write, or lock)
    const victimDir = join(root, 'outside-victim-dir');
    const victimSettings = join(victimDir, 'settings.json');
    mkdirSync(victimDir, { recursive: true });
    writeFileSync(victimSettings, JSON.stringify({ secret: 'victim-intact' }));
    const liveLinkDir = join(root, 'symlinked-qoder-dir');
    symlinkSync(victimDir, liveLinkDir);

    const liveDirAdapter = createQodercliAdapter('/bin/true');
    const liveDirDirect = {
      id: 'qodercli',
      mcpGateway: { format: 'qoder-json' as const, configPath: join(liveLinkDir, 'settings.json') },
    };
    for (const report of [
      inspectGatewayEntry(liveDirDirect),
      ensureGatewayEntry(liveDirDirect),
      ensureQoderGatewayForEnv(liveDirAdapter, { QODER_CONFIG_DIR: liveLinkDir }),
      ensureQoderGatewayForEnv(liveDirAdapter, { QODER_CONFIG_DIR: `${liveLinkDir}/` }),
    ]) {
      expect(report?.state).toBe('adapter-required');
      expect(report?.warning).toBe('qoder_mcp_config_symlink_refused');
    }
    expect(JSON.parse(readFileSync(victimSettings, 'utf8'))).toEqual({ secret: 'victim-intact' });
    expect(existsSync(`${victimSettings}.lock`)).toBe(false);
    expect(() => liveDirAdapter.buildArgs({
      sessionId: 'sess-symlink-dir',
      resume: false,
      env: { QODER_CONFIG_DIR: liveLinkDir },
    })).toThrow('qoder_mcp_config_symlink_refused');

    // Dangling symlink on <QODER_CONFIG_DIR> itself
    const danglingDirTarget = join(root, 'never-create-victim-dir');
    const danglingLinkDir = join(root, 'dangling-qoder-dir');
    symlinkSync(danglingDirTarget, danglingLinkDir);
    const danglingDirDirect = {
      id: 'qodercli',
      mcpGateway: { format: 'qoder-json' as const, configPath: join(danglingLinkDir, 'settings.json') },
    };
    for (const report of [
      inspectGatewayEntry(danglingDirDirect),
      ensureGatewayEntry(danglingDirDirect),
      ensureQoderGatewayForEnv(liveDirAdapter, { QODER_CONFIG_DIR: danglingLinkDir }),
      ensureQoderGatewayForEnv(liveDirAdapter, { QODER_CONFIG_DIR: `${danglingLinkDir}/` }),
    ]) {
      expect(report?.state).toBe('adapter-required');
      expect(report?.warning).toBe('qoder_mcp_config_symlink_refused');
    }
    expect(existsSync(danglingDirTarget)).toBe(false);

    // Legitimate symlinked $HOME (where .qoder inside real HOME is a real directory) still works
    const realHomeDir = join(root, 'real-home-symlink-test');
    const linkHomeDir = join(root, 'link-home-symlink-test');
    mkdirSync(realHomeDir, { recursive: true });
    symlinkSync(realHomeDir, linkHomeDir);
    const symHomeReport = ensureQoderGatewayForEnv(liveDirAdapter, { HOME: linkHomeDir });
    expect(symHomeReport?.state).toBe('installed');
    expect(symHomeReport?.configPath).toBe(join(realpathSync(realHomeDir), '.qoder', 'settings.json'));
  });

  it('serializes concurrent ensureGatewayEntry and ensureQoderGatewayForEnv calls with file lock', async () => {
    const sharedDir = join(root, 'concurrent-qoder');
    const sharedSettings = join(sharedDir, 'settings.json');
    mkdirSync(sharedDir, { recursive: true });
    writeFileSync(sharedSettings, JSON.stringify({
      security: { trustedPaths: ['/workspace'] },
      mcpServers: { keep: { command: '/bin/true', args: [] } },
    }));

    const workerScript = join(root, 'concurrent-writer.ts');
    writeFileSync(workerScript, `
      import { ensureGatewayEntry, ensureQoderGatewayForEnv } from ${JSON.stringify(resolve('src/core/plugins/mcp/gateway-installer.ts'))};
      import { createQodercliAdapter } from ${JSON.stringify(resolve('src/adapters/cli/qodercli.ts'))};
      const mode = process.argv[2];
      const dir = process.argv[3];
      const adapter = createQodercliAdapter('/bin/true');
      const entry = { command: '/usr/local/bin/botmux', args: ['mcp', 'serve'], maxToolTimeoutMs: 600_000 };
      const report = mode === 'direct'
        ? ensureGatewayEntry({ id: 'qodercli', mcpGateway: { format: 'qoder-json', configPath: dir + '/settings.json' } }, entry)
        : ensureQoderGatewayForEnv(adapter, { QODER_CONFIG_DIR: dir }, entry);
      process.stdout.write(JSON.stringify(report) + '\\n');
    `);

    const runs = await Promise.all(
      Array.from({ length: 4 }, (_, idx) => new Promise<{ code: number | null; out: string }>((resolveRun) => {
        const child = spawnTsScript(workerScript, [idx % 2 === 0 ? 'direct' : 'config', sharedDir], {
          cwd: resolve('.'),
          env: { ...process.env, HOME: home },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        spawnedChildren.push(child);
        let out = '';
        child.stdout.on('data', (c) => { out += c.toString('utf8'); });
        child.once('exit', (code) => resolveRun({ code, out }));
      })),
    );

    for (const run of runs) {
      expect(run.code).toBe(0);
      const report = JSON.parse(run.out.trim());
      expect(['installed', 'unchanged']).toContain(report.state);
    }
    const finalConfig = JSON.parse(readFileSync(sharedSettings, 'utf8'));
    expect(finalConfig.security).toEqual({ trustedPaths: ['/workspace'] });
    expect(finalConfig.mcpServers.keep).toEqual({ command: '/bin/true', args: [] });
    expect(finalConfig.mcpServers.botmux.command).toBe('/usr/local/bin/botmux');
    expect(existsSync(`${sharedSettings}.lock`)).toBe(false);
  }, 30_000);

  it('resolves QODER_CONFIG_DIR dynamically across default, isolated, tilde, and strict env isolation overrides', () => {
    const adapter = createQodercliAdapter('/bin/true');
    const canonicalHome = realpathSync(home);

    // Default ~/.qoder/settings.json
    expect(adapter.mcpGateway?.configPath).toBe(join(canonicalHome, '.qoder', 'settings.json'));
    expect(resolveQoderGatewayConfigPathForEnv({})).toBe(join(canonicalHome, '.qoder', 'settings.json'));
    expect(resolveQoderGatewayConfigPathForEnv(process.env)).toBe(join(canonicalHome, '.qoder', 'settings.json'));

    // Dynamic process.env.QODER_CONFIG_DIR override
    const isolatedDir = join(root, 'bot-a-qoder');
    mkdirSync(isolatedDir, { recursive: true });
    vi.stubEnv('QODER_CONFIG_DIR', isolatedDir);
    expect(adapter.mcpGateway?.configPath).toBe(join(realpathSync(isolatedDir), 'settings.json'));
    expect(resolveQoderGatewayConfigPathForEnv(process.env)).toBe(join(realpathSync(isolatedDir), 'settings.json'));

    // Tilde expansion against per-bot HOME (~ and ~/custom-qoder)
    const perBotHome = join(root, 'bot-b-home');
    mkdirSync(perBotHome, { recursive: true });
    expect(resolveQoderGatewayConfigPathForEnv({ HOME: perBotHome, QODER_CONFIG_DIR: '~/custom-qoder' }))
      .toBe(join(realpathSync(perBotHome), 'custom-qoder', 'settings.json'));
    expect(resolveQoderGatewayConfigPathForEnv({ HOME: perBotHome, QODER_CONFIG_DIR: '~' }))
      .toBe(join(realpathSync(perBotHome), 'settings.json'));

    // Strict env isolation (matching envUnset / envPolicy): omitting QODER_CONFIG_DIR
    // never resurrects process.env.QODER_CONFIG_DIR and falls back to <HOME>/.qoder/settings.json
    expect(resolveQoderGatewayConfigPathForEnv({ HOME: perBotHome }))
      .toBe(join(realpathSync(perBotHome), '.qoder', 'settings.json'));

    // Relative paths fail closed (return undefined)
    expect(resolveQoderGatewayConfigPathForEnv({ QODER_CONFIG_DIR: 'relative/qoder' })).toBeUndefined();
    expect(resolveQoderGatewayConfigPathForEnv({ HOME: 'relative/home' })).toBeUndefined();

    // ensureQoderGatewayForEnv installs into the isolated QODER_CONFIG_DIR with file lock
    const botCfgDir = join(root, 'bot-c-qoder');
    const report = ensureQoderGatewayForEnv(adapter, { QODER_CONFIG_DIR: botCfgDir });
    expect(report?.state).toBe('installed');
    expect(report?.configPath).toBe(join(realpathSync(botCfgDir), 'settings.json'));
    expect(JSON.parse(readFileSync(join(botCfgDir, 'settings.json'), 'utf8')).mcpServers.botmux.command)
      .toBe(join(home, '.botmux', 'bin', 'botmux'));
    expect(ensureQoderGatewayForEnv(adapter, { QODER_CONFIG_DIR: botCfgDir })?.state).toBe('unchanged');

    // buildArgs pins adapter.mcpGateway.configPath & authPaths to the session's QODER_CONFIG_DIR
    const sessionCfgDir = join(root, 'session-qoder');
    adapter.buildArgs({
      sessionId: 'sess-mcp-1',
      resume: false,
      env: { QODER_CONFIG_DIR: sessionCfgDir },
    });
    expect(adapter.authPaths).toEqual([realpathSync(sessionCfgDir)]);
    expect(adapter.mcpGateway?.configPath).toBe(join(realpathSync(sessionCfgDir), 'settings.json'));
  });

  it('ACP per-spawn hook is a no-op without BOTMUX_MCP_GATEWAY_REQUIRED: returns undefined, creates nothing, leaves config byte-identical', () => {
    // R3 gate: the per-spawn reconcile must never write a standalone qoder
    // config when the worker did not freeze a live MCP gateway host.
    const cfgDir = join(root, 'no-required-qoder');
    const settingsPath = join(cfgDir, 'settings.json');
    const existing = {
      model: 'qoder-pro',
      security: { trustedPaths: ['/workspace'] },
      permissions: { allow: ['Read'] },
      mcpServers: { keep: { command: '/bin/true', args: [] } },
    };
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(settingsPath, `${JSON.stringify(existing, null, 2)}\n`, { mode: 0o600 });
    const beforeRaw = readFileSync(settingsPath, 'utf8');

    const adapter = {
      id: 'qodercli',
      mcpGateway: { format: 'qoder-json' as const, configPath: settingsPath },
    };
    // The env passed to QoderAcpConnection.open is the child env; a direct /
    // standalone runner launch carries no REQUIRED marker.
    const report = ensureQoderGatewayForAcpSession(adapter, {
      QODER_CONFIG_DIR: cfgDir,
      HOME: home,
    });
    expect(report).toBeUndefined();

    expect(existsSync(`${settingsPath}.lock`)).toBe(false);
    expect(readdirSync(cfgDir)).toEqual(['settings.json']);
    expect(readFileSync(settingsPath, 'utf8')).toBe(beforeRaw);
    const unchanged = JSON.parse(readFileSync(settingsPath, 'utf8'));
    expect(unchanged.mcpServers).toEqual({ keep: { command: '/bin/true', args: [] } });
    expect(unchanged.mcpServers.botmux).toBeUndefined();

    // A missing config directory must not be created either.
    const absentDir = join(root, 'no-required-absent-qoder');
    const absentAdapter = {
      id: 'qodercli',
      mcpGateway: { format: 'qoder-json' as const, configPath: join(absentDir, 'settings.json') },
    };
    expect(ensureQoderGatewayForAcpSession(absentAdapter, {})).toBeUndefined();
    expect(existsSync(absentDir)).toBe(false);
  });

  it('normalizes --mcp-servers-json and BOTMUX_QODER_MCP_SERVERS_JSON into ACP wire format for session/new and session/resume', async () => {
    const fakeBin = join(root, 'fake-qoder-acp.mjs');
    const runnerScript = resolve('src/qoder-runner.ts');
    const { command: tsCmd } = tsRunnerPrefix();
    writeFileSync(fakeBin, `#!${tsCmd}\n${FAKE_QODER_ACP_MCP_CAPTURE}`, { mode: 0o755 });
    chmodSync(fakeBin, 0o755);

    const runOne = async (opts: {
      cliArgs?: string[];
      extraEnv?: Record<string, string>;
      nativeSessionId?: string;
    }) => {
      const logFile = join(root, `acp-${Math.random().toString(16).slice(2)}.jsonl`);
      const cfgDir = join(root, `cfg-${Math.random().toString(16).slice(2)}`);
      mkdirSync(cfgDir, { recursive: true });
      const args = [
        '--qoder-bin', fakeBin,
        '--config-dir', cfgDir,
        '--cwd', root,
        '--permission-mode', 'yolo',
        ...(opts.nativeSessionId ? ['--native-session-id', opts.nativeSessionId] : []),
        ...(opts.cliArgs ?? []),
      ];
      const child = spawnTsScript(runnerScript, args, {
        cwd: resolve('.'),
        env: {
          ...process.env,
          QODER_MCP_TEST_LOG: logFile,
          ...(opts.extraEnv ?? {}),
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      spawnedChildren.push(child);

      let stdoutBuf = '';
      let stderrBuf = '';
      child.stdout.on('data', (chunk) => { stdoutBuf += chunk.toString('utf8'); });
      child.stderr.on('data', (chunk) => { stderrBuf += chunk.toString('utf8'); });

      // Wait for runner ready prompt
      const readyDeadline = Date.now() + 15_000;
      while (!stdoutBuf.includes('›') && Date.now() < readyDeadline) {
        if (child.exitCode !== null) break;
        await new Promise(r => setTimeout(r, 30));
      }
      if (child.exitCode !== null) {
        return { exitCode: child.exitCode, stdout: stdoutBuf, stderr: stderrBuf, events: [] as any[] };
      }

      child.stdin.write(frameMessage('ping', 'turn-mcp-1'));
      const doneDeadline = Date.now() + 15_000;
      while (!stdoutBuf.includes('mcp-ok') && Date.now() < doneDeadline) {
        if (child.exitCode !== null) break;
        await new Promise(r => setTimeout(r, 30));
      }
      child.kill('SIGTERM');
      await new Promise<void>((done) => {
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* exited */ }
          done();
        }, 3_000);
        child.once('exit', () => { clearTimeout(timer); done(); });
      });

      const events = existsSync(logFile)
        ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
        : [];
      return { exitCode: child.exitCode, stdout: stdoutBuf, stderr: stderrBuf, events };
    };

    const dynamicServers = {
      botmux: {
        command: '/usr/local/bin/botmux',
        args: ['mcp', 'serve'],
        env: { BOTMUX_MCP_GATEWAY: '1', BOTMUX_SESSION_ID: 'sess-42' },
      },
      remoteDocs: {
        type: 'http',
        url: 'https://docs.example.invalid/mcp',
        headers: { Authorization: 'Bearer secret-hdr', 'X-Client': 'botmux' },
      },
    };
    const expectedWire = [
      {
        name: 'botmux',
        command: '/usr/local/bin/botmux',
        args: ['mcp', 'serve'],
        env: [
          { name: 'BOTMUX_MCP_GATEWAY', value: '1' },
          { name: 'BOTMUX_SESSION_ID', value: 'sess-42' },
        ],
      },
      {
        name: 'remoteDocs',
        type: 'http',
        url: 'https://docs.example.invalid/mcp',
        headers: [
          { name: 'Authorization', value: 'Bearer secret-hdr' },
          { name: 'X-Client', value: 'botmux' },
        ],
      },
    ];

    // 1. CLI --mcp-servers-json on session/new
    const newRun = await runOne({
      cliArgs: ['--mcp-servers-json', JSON.stringify(dynamicServers)],
    });
    const newRpc = newRun.events.find(e => e.type === 'rpc' && e.method === 'session/new');
    expect(newRpc?.params?.mcpServers).toEqual(expectedWire);

    // 2. Env BOTMUX_QODER_MCP_SERVERS_JSON on session/resume + scrubbed from child env
    const resumeRun = await runOne({
      nativeSessionId: 'existing-qoder-sess',
      extraEnv: { BOTMUX_QODER_MCP_SERVERS_JSON: JSON.stringify(dynamicServers) },
    });
    const spawnEvt = resumeRun.events.find(e => e.type === 'spawn');
    expect(spawnEvt?.hasMcpEnvVar).toBe(false);
    const resumeRpc = resumeRun.events.find(e => e.type === 'rpc' && e.method === 'session/resume');
    expect(resumeRpc?.params?.mcpServers).toEqual(expectedWire);

    // 3. Invalid --mcp-servers-json exits 2 fail-closed and never leaks secret snippets to stderr
    const badRun = await runOne({
      cliArgs: ['--mcp-servers-json', '{"s":{"headers":{"Authorization":"Bearer TOP-SECRET-TOKEN-999"'],
    });
    expect(badRun.exitCode).toBe(2);
    expect(badRun.stderr).toContain('invalid --mcp-servers-json');
    expect(badRun.stderr).not.toContain('TOP-SECRET-TOKEN-999');

    // 4. Non-object JSON (`null`) exits 2 fail-closed
    const nullRun = await runOne({
      cliArgs: ['--mcp-servers-json', 'null'],
    });
    expect(nullRun.exitCode).toBe(2);
    expect(nullRun.stderr).toContain('invalid --mcp-servers-json');

    // 5. Oversized BOTMUX_QODER_MCP_SERVERS_JSON (> 64 KiB) exits 2 fail-closed
    const oversizedPayload = JSON.stringify({
      huge: { command: '/bin/true', args: ['x'.repeat(80_000)] },
    });
    const oversizedRun = await runOne({
      extraEnv: { BOTMUX_QODER_MCP_SERVERS_JSON: oversizedPayload },
    });
    expect(oversizedRun.exitCode).toBe(2);
    expect(oversizedRun.stderr).toContain('--mcp-servers-json exceeds limit');
  }, 30_000);

  it('reconciles the gateway entry before every native ACP child spawn, including the idle-rebuild session/resume', async () => {
    // R2 P1 regression: the long-lived runner releases the idle native ACP child
    // (--idle-timeout-ms 0 closes the connection after each turn here) and the
    // next turn rebuilds it with session/resume. The gateway entry must be
    // reconciled before EVERY native child spawn, not only once before the
    // runner process starts.
    const fakeBin = join(root, 'fake-qoder-acp-respawn.mjs');
    const runnerScript = resolve('src/qoder-runner.ts');
    const { command: tsCmd } = tsRunnerPrefix();
    writeFileSync(fakeBin, `#!${tsCmd}\n${FAKE_QODER_ACP_MCP_CAPTURE}`, { mode: 0o755 });
    chmodSync(fakeBin, 0o755);

    const logFile = join(root, `acp-respawn-${Math.random().toString(16).slice(2)}.jsonl`);
    const cfgDir = join(root, `cfg-respawn-${Math.random().toString(16).slice(2)}`);
    mkdirSync(cfgDir, { recursive: true });
    const settingsPath = join(cfgDir, 'settings.json');
    const frozenEntry = { command: '/usr/local/bin/botmux', args: ['mcp', 'serve'], maxToolTimeoutMs: 600_000 };

    // Simulate the worker's cold-spawn install before the runner starts.
    const preInstall = ensureGatewayEntry(
      { id: 'qodercli', mcpGateway: { format: 'qoder-json' as const, configPath: settingsPath } },
      frozenEntry,
    );
    expect(preInstall.state).toBe('installed');

    const child = spawnTsScript(runnerScript, [
      '--qoder-bin', fakeBin,
      '--config-dir', cfgDir,
      '--cwd', root,
      '--permission-mode', 'yolo',
      '--idle-timeout-ms', '0',
    ], {
      cwd: resolve('.'),
      env: {
        ...process.env,
        QODER_MCP_TEST_LOG: logFile,
        BOTMUX_MCP_GATEWAY_REQUIRED: '1',
        BOTMUX_MCP_GATEWAY_INSTALL_ENTRY: JSON.stringify(frozenEntry),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    spawnedChildren.push(child);

    let stdoutBuf = '';
    let stderrBuf = '';
    child.stdout.on('data', chunk => { stdoutBuf += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderrBuf += chunk.toString('utf8'); });

    const readEvents = () => (existsSync(logFile)
      ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
      : []);
    const waitFor = async (predicate: () => boolean, label: string, timeoutMs = 20_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return;
        if (child.exitCode !== null) {
          throw new Error(`runner exited early (${child.exitCode}) waiting for ${label}: ${stderrBuf.slice(-800)}`);
        }
        await new Promise(r => setTimeout(r, 50));
      }
      throw new Error(`timed out waiting for ${label}; stderr=${stderrBuf.slice(-800)}`);
    };

    await waitFor(() => stdoutBuf.includes('Qoder CLI runner ready'), 'runner ready');

    // Turn 1: fresh connection -> session/new; the cold-installed entry is visible.
    child.stdin.write(frameMessage('ping-one', 'turn-respawn-1'));
    await waitFor(() => (stdoutBuf.match(/mcp-ok/g)?.length ?? 0) >= 1, 'turn 1 mcp-ok');
    await waitFor(() => readEvents().filter(e => e.type === 'spawn').length >= 1, 'spawn #1');
    await waitFor(() => readEvents().some(e => e.method === 'session/new'), 'session/new');

    // The entry disappears between native-child generations (external deletion
    // or a failed first install); turn 2 forces a rebuilt child + session/resume.
    rmSync(settingsPath, { force: true });
    child.stdin.write(frameMessage('ping-two', 'turn-respawn-2'));
    await waitFor(() => readEvents().filter(e => e.type === 'spawn').length >= 2, 'spawn #2');
    await waitFor(() => readEvents().some(e => e.method === 'session/resume'), 'session/resume');
    // The per-spawn ensure completes before the child is spawned, so the spawn
    // log's settings read already observes the reconciled entry.
    await new Promise(r => setTimeout(r, 200));

    const events = readEvents();
    const spawns = events.filter(e => e.type === 'spawn');
    expect(spawns).toHaveLength(2);
    expect(spawns[0].hasBotmuxEntry).toBe(true);
    expect(spawns[1].hasBotmuxEntry).toBe(true);
    expect(events.some(e => e.type === 'rpc' && e.method === 'session/new')).toBe(true);
    expect(events.some(e => e.type === 'rpc' && e.method === 'session/resume')).toBe(true);
    const reconciled = JSON.parse(readFileSync(settingsPath, 'utf8'));
    expect(reconciled.mcpServers.botmux.command).toBe('/usr/local/bin/botmux');
    expect(stderrBuf).not.toContain('qoder_mcp_config_symlink_refused');

    child.kill('SIGTERM');
    await new Promise<void>((done) => {
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* exited */ }
        done();
      }, 3_000);
      child.once('exit', () => { clearTimeout(timer); done(); });
    });
  }, 45_000);

  const realQoderBin = resolveCommandReal('qodercli');
  const hasRealQoder = isAbsolute(realQoderBin) && existsSync(realQoderBin);

  (hasRealQoder ? it : it.skip)('real E2E: installed qodercli mcp list & get recognize gateway-installer settings.json in fenced QODER_CONFIG_DIR', () => {
    const qoderBin = realQoderBin;
    if (!isAbsolute(qoderBin) || !existsSync(qoderBin)) {
      return;
    }

    const fencedConfigDir = join(root, 'real-e2e-qoder');
    const settingsPath = join(fencedConfigDir, 'settings.json');
    mkdirSync(fencedConfigDir, { recursive: true });
    writeFileSync(settingsPath, JSON.stringify({
      security: { trustedPaths: [root] },
      permissions: { allow: ['Read'] },
      model: 'auto',
      hooks: {},
      mcpServers: {
        keep: { command: '/bin/true', args: [] },
      },
    }, null, 2));

    const adapter = createQodercliAdapter(qoderBin);
    const installReport = ensureQoderGatewayForEnv(
      adapter,
      { QODER_CONFIG_DIR: fencedConfigDir },
      { command: '/bin/echo', args: ['mcp', 'serve'], maxToolTimeoutMs: 600_000 },
    );
    expect(installReport?.state).toBe('installed');

    const baseEnv = {
      ...process.env,
      HOME: home,
      QODER_CONFIG_DIR: fencedConfigDir,
      BOTMUX_SESSION_ID: 'e2e-sess-1',
      SESSION_DATA_DIR: join(root, 'session-data'),
      BOTMUX_MCP_GATEWAY_SOCKET: join(root, 'gateway.sock'),
      BOTMUX_MCP_GATEWAY_REQUIRED: '1',
    };

    const listOutput = execFileSync(qoderBin, ['mcp', 'list'], {
      env: baseEnv,
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(listOutput).toContain('botmux');
    expect(listOutput).toContain('/bin/echo mcp serve');
    expect(listOutput).toContain('keep');

    const getOutput = execFileSync(qoderBin, ['mcp', 'get', 'botmux'], {
      env: baseEnv,
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(getOutput).toContain('BOTMUX_MCP_GATEWAY=1');
    expect(getOutput).toContain('BOTMUX_SESSION_ID=e2e-sess-1');
    expect(getOutput).toContain('BOTMUX_MCP_GATEWAY_REQUIRED=1');
  }, 30_000);

  it('ensureQoderGatewayForEnv strictly reads supplied env, prefers frozen entry, rejects relative/symlink targets, and fast-paths read-only dirs', () => {
    const adapter = createQodercliAdapter('/bin/true');
    const ambientQoder = join(root, 'ambient-qoder');
    const customQoder = join(root, 'env-custom-qoder');
    const relocatedHome = join(root, 'env-relocated-home');
    mkdirSync(ambientQoder, { recursive: true });
    mkdirSync(relocatedHome, { recursive: true });
    vi.stubEnv('QODER_CONFIG_DIR', ambientQoder);

    // Rejects relative paths and non-qoder adapters without writing anything.
    expect(ensureQoderGatewayForEnv(adapter, { HOME: 'relative/home' })).toBeUndefined();
    expect(ensureQoderGatewayForEnv(adapter, { HOME: '~/not-expanded' })).toBeUndefined();
    expect(ensureQoderGatewayForEnv(adapter, { QODER_CONFIG_DIR: 'relative/qoder' })).toBeUndefined();
    expect(ensureQoderGatewayForEnv(adapter, { HOME: 'relative/home', QODER_CONFIG_DIR: '~' })).toBeUndefined();
    expect(ensureQoderGatewayForEnv(adapter, { HOME: 'relative/home', QODER_CONFIG_DIR: '~/sub' })).toBeUndefined();
    expect(ensureQoderGatewayForEnv(createAtomcodeAdapter('/bin/atomcode'), { QODER_CONFIG_DIR: customQoder })).toBeUndefined();
    expect(existsSync(customQoder)).toBe(false);

    // Never resurrects process.env.QODER_CONFIG_DIR when absent from supplied env
    // (critical for envUnset / strict envPolicy / willReattachPersistent).
    const homeReport = ensureQoderGatewayForEnv(adapter, { HOME: relocatedHome });
    expect(homeReport?.state).toBe('installed');
    expect(homeReport?.configPath).toBe(join(realpathSync(relocatedHome), '.qoder', 'settings.json'));
    expect(existsSync(join(ambientQoder, 'settings.json'))).toBe(false);

    // Supports tilde expansion (~ and ~/sub) against supplied HOME.
    const tildeSubReport = ensureQoderGatewayForEnv(adapter, { HOME: relocatedHome, QODER_CONFIG_DIR: '~/tilde-qoder' });
    expect(tildeSubReport?.state).toBe('installed');
    expect(tildeSubReport?.configPath).toBe(join(realpathSync(relocatedHome), 'tilde-qoder', 'settings.json'));
    const tildeRootReport = ensureQoderGatewayForEnv(adapter, { HOME: relocatedHome, QODER_CONFIG_DIR: '~' });
    expect(tildeRootReport?.state).toBe('installed');
    expect(tildeRootReport?.configPath).toBe(join(realpathSync(relocatedHome), 'settings.json'));

    // Prefers frozen BOTMUX_MCP_GATEWAY_INSTALL_ENTRY from env and falls back on malformed/relative entries.
    const frozenEnv = {
      HOME: relocatedHome,
      QODER_CONFIG_DIR: customQoder,
      [MCP_GATEWAY_REQUIRED_ENV]: '1',
      [MCP_GATEWAY_INSTALL_ENTRY_ENV]: JSON.stringify({
        command: '/bin/frozen-botmux',
        args: ['mcp', 'serve'],
        maxToolTimeoutMs: 750_000,
      }),
    };
    expect(ensureQoderGatewayForEnv(adapter, frozenEnv)?.state).toBe('installed');
    expect(ensureQoderGatewayForEnv(adapter, frozenEnv)?.state).toBe('unchanged');
    const installed = JSON.parse(readFileSync(join(customQoder, 'settings.json'), 'utf8')).mcpServers.botmux;
    expect(installed.command).toBe('/bin/frozen-botmux');
    expect(installed.timeout).toBe(750_000);

    for (const badEntry of ['{broken', JSON.stringify({ command: 'relative/bin', args: ['mcp', 'serve'] }), JSON.stringify({ command: '/bin/ok', args: [] })]) {
      const fallbackEnv = {
        HOME: relocatedHome,
        QODER_CONFIG_DIR: customQoder,
        [MCP_GATEWAY_INSTALL_ENTRY_ENV]: badEntry,
      };
      expect(ensureQoderGatewayForEnv(adapter, fallbackEnv)?.state).toBe('installed');
      expect(JSON.parse(readFileSync(join(customQoder, 'settings.json'), 'utf8')).mcpServers.botmux.command)
        .toBe(defaultGatewayEntry().command);
      expect(ensureQoderGatewayForEnv(adapter, frozenEnv)?.state).toBe('installed');
    }

    // Symlinked QODER_CONFIG_DIR leaf and symlinked settings.json fail closed without touching victims.
    const victimDir = join(root, 'env-victim-dir');
    const victimSettings = join(victimDir, 'settings.json');
    mkdirSync(victimDir, { recursive: true });
    writeFileSync(victimSettings, JSON.stringify({ secret: 'keep-intact' }));
    const linkDir = join(root, 'env-link-qoder');
    symlinkSync(victimDir, linkDir);
    const linkDirReport = ensureQoderGatewayForEnv(adapter, { QODER_CONFIG_DIR: linkDir });
    expect(linkDirReport?.state).toBe('adapter-required');
    expect(linkDirReport?.warning).toBe('qoder_mcp_config_symlink_refused');
    expect(JSON.parse(readFileSync(victimSettings, 'utf8'))).toEqual({ secret: 'keep-intact' });
    expect(existsSync(`${victimSettings}.lock`)).toBe(false);

    const linkSettingsDir = join(root, 'env-link-settings-dir');
    mkdirSync(linkSettingsDir, { recursive: true });
    symlinkSync(victimSettings, join(linkSettingsDir, 'settings.json'));
    const linkSettingsReport = ensureQoderGatewayForEnv(adapter, { QODER_CONFIG_DIR: linkSettingsDir });
    expect(linkSettingsReport?.state).toBe('adapter-required');
    expect(linkSettingsReport?.warning).toBe('qoder_mcp_config_symlink_refused');
    expect(JSON.parse(readFileSync(victimSettings, 'utf8'))).toEqual({ secret: 'keep-intact' });

    // Fast read-only pre-check succeeds on a 0555 directory without creating a lock file.
    if (process.getuid?.() !== 0) {
      chmodSync(customQoder, 0o555);
      try {
        expect(ensureQoderGatewayForEnv(adapter, frozenEnv)?.state).toBe('unchanged');
        expect(existsSync(join(customQoder, 'settings.json.lock'))).toBe(false);
        const roDrift = ensureQoderGatewayForEnv(adapter, {
          HOME: relocatedHome,
          QODER_CONFIG_DIR: customQoder,
          [MCP_GATEWAY_INSTALL_ENTRY_ENV]: JSON.stringify({
            command: '/bin/other-botmux',
            args: ['mcp', 'serve'],
            maxToolTimeoutMs: 600_000,
          }),
        });
        expect(roDrift?.state).toBe('adapter-required');
        expect(roDrift?.warning).toBeTruthy();
      } finally {
        chmodSync(customQoder, 0o700);
      }
    }
  });

  // 源码结构护栏(K2)：两处接线（provisionBotHome 持 qoder-provision 锁内的预置、
  // spawnCliBody 预启动对账）都在 worker.ts 的巨型闭包里，没有可直接调用的 seam；
  // 端到端行为由 test/worker-qoder-mcp-gateway.integration.test.ts 覆盖，这里钉住
  // qoder 分支与 adopt/scratch/remote 门控，以及按最新 manifest 决定 required 的接线形状，
  // 防止重构静默丢臂或重新变成只在 entries>0 时 reconcile。
  it('worker.ts wires Qoder read-isolation gateway preseed under qoder-provision lock and pre-spawn reconciliation matching AtomCode invariants', () => {
    const workerSrc = readFileSync(resolve('src/worker.ts'), 'utf8');
    const provisionStart = workerSrc.indexOf('const provisionBotHome = (): void => {');
    const provisionLockCall = workerSrc.indexOf('withFileLockSync(provisionLock, provisionBotHome)', provisionStart);
    expect(provisionStart).toBeGreaterThan(-1);
    expect(provisionLockCall).toBeGreaterThan(provisionStart);
    const provisionBlock = workerSrc.slice(provisionStart, provisionLockCall);
    expect(provisionBlock).not.toContain('adapter.mcpGateway && !isQoder');
    expect(provisionBlock).toContain("join(botHome, 'qoder', 'settings.json')");

    const reconcileIdx = workerSrc.indexOf('syncQoderGatewayForEnv(cliAdapter, qoderEnv');
    expect(reconcileIdx).toBeGreaterThan(-1);
    const reconcileWindow = workerSrc.slice(Math.max(0, reconcileIdx - 2200), reconcileIdx + 200);
    expect(reconcileWindow).toContain("cfg.cliId === 'atomcode' || cfg.cliId === 'qodercli'");
    expect(reconcileWindow).toContain('!cfg.adoptMode');
    expect(reconcileWindow).toContain('!scratchRequested');
    expect(reconcileWindow).toContain('!isRemoteBackendType(effectiveBackendType)');
    expect(reconcileWindow).toContain('const runtimeGatewayRequired = (mcpRuntimeManifest?.entries.length ?? 0) > 0');
    expect(reconcileWindow).toContain('required: runtimeGatewayRequired || undefined');
    expect(reconcileWindow).toContain('!willReattachPersistent && cliAdapter.mcpGateway?.configPath');
    expect(reconcileWindow).toContain('QODER_CONFIG_DIR: dirname(cliAdapter.mcpGateway.configPath)');
  });
});
