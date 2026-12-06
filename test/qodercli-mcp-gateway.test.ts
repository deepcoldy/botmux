import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { createQodercliAdapter, qoderSettingsPath } from '../src/adapters/cli/qodercli.js';
import { resolveCommandReal } from '../src/adapters/cli/registry.js';
import {
  ensureGatewayEntry,
  ensureQoderConfigGatewayEntry,
  inspectGatewayEntry,
  removeGatewayEntry,
  resolveQoderGatewayConfigPath,
} from '../src/core/plugins/mcp/gateway-installer.js';
import {
  MCP_GATEWAY_FORWARDED_ENV_KEYS,
  MCP_GATEWAY_OWNER_ENV,
} from '../src/core/plugins/mcp/environment.js';
import { spawnTsScript, tsRunnerPrefix } from './helpers/ts-runner.js';

const FAKE_QODER_ACP_MCP_CAPTURE = `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const logFile = process.env.QODER_MCP_TEST_LOG;
const log = (entry) => {
  if (!logFile) return;
  appendFileSync(logFile, JSON.stringify(entry) + '\\n');
};
const send = (obj) => {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
};

log({
  type: 'spawn',
  hasMcpEnvVar: 'BOTMUX_QODER_MCP_SERVERS_JSON' in process.env,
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

    // Clean uninstall removes ONLY botmux and preserves userServer + top-level settings
    expect(removeGatewayEntry(adapter)).toEqual({
      cliId: 'qodercli',
      state: 'removed',
      configPath: settingsPath,
    });
    expect(removeGatewayEntry(adapter)).toEqual({
      cliId: 'qodercli',
      state: 'absent',
      configPath: settingsPath,
    });
    expect(inspectGatewayEntry(adapter).state).toBe('absent');

    const afterRemove = JSON.parse(readFileSync(settingsPath, 'utf8'));
    expect(afterRemove.security).toEqual({ trustedPaths: ['/repo'] });
    expect(afterRemove.model).toBe('auto');
    expect(afterRemove.mcpServers).toEqual({ userServer: { command: '/bin/cat', args: [] } });

    // Unowned user server named "botmux" is never removed by removeGatewayEntry
    const unownedPayload = `${JSON.stringify({
      mcpServers: {
        botmux: { command: '/usr/local/bin/user-custom-botmux', args: [] },
      },
    }, null, 2)}\n`;
    writeFileSync(settingsPath, unownedPayload);
    expect(inspectGatewayEntry(adapter).state).toBe('absent');
    expect(removeGatewayEntry(adapter).state).toBe('absent');
    expect(readFileSync(settingsPath, 'utf8')).toBe(unownedPayload);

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
      expect(removeGatewayEntry(adapter).state).toBe('adapter-required');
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

    // removeGatewayEntry on settings.json without mcpServers leaves file untouched
    const noServersPayload = `${JSON.stringify({ model: 'auto' }, null, 2)}\n`;
    writeFileSync(settingsPath, noServersPayload);
    expect(removeGatewayEntry(adapter).state).toBe('absent');
    expect(readFileSync(settingsPath, 'utf8')).toBe(noServersPayload);

    // removeGatewayEntry when config dir / settings.json do not exist creates nothing (no dir, no lock)
    const nonexistentDir = join(root, 'never-created-qoder');
    const nonexistentAdapter = {
      id: 'qodercli',
      mcpGateway: { format: 'qoder-json' as const, configPath: join(nonexistentDir, 'settings.json') },
    };
    expect(removeGatewayEntry(nonexistentAdapter).state).toBe('absent');
    expect(existsSync(nonexistentDir)).toBe(false);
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
      removeGatewayEntry(adapter),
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
      removeGatewayEntry(adapter),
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
      removeGatewayEntry(liveDirDirect),
      ensureQoderConfigGatewayEntry(liveDirAdapter, { QODER_CONFIG_DIR: liveLinkDir }),
      ensureQoderConfigGatewayEntry(liveDirAdapter, { QODER_CONFIG_DIR: `${liveLinkDir}/` }),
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
      removeGatewayEntry(danglingDirDirect),
      ensureQoderConfigGatewayEntry(liveDirAdapter, { QODER_CONFIG_DIR: danglingLinkDir }),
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
    const symHomeReport = ensureQoderConfigGatewayEntry(liveDirAdapter, { HOME: linkHomeDir }, ['QODER_CONFIG_DIR']);
    expect(symHomeReport?.state).toBe('installed');
    expect(symHomeReport?.configPath).toBe(join(realpathSync(realHomeDir), '.qoder', 'settings.json'));
  });

  it('serializes concurrent ensureGatewayEntry and ensureQoderConfigGatewayEntry calls with file lock', async () => {
    const sharedDir = join(root, 'concurrent-qoder');
    const sharedSettings = join(sharedDir, 'settings.json');
    mkdirSync(sharedDir, { recursive: true });
    writeFileSync(sharedSettings, JSON.stringify({
      security: { trustedPaths: ['/workspace'] },
      mcpServers: { keep: { command: '/bin/true', args: [] } },
    }));

    const workerScript = join(root, 'concurrent-writer.ts');
    writeFileSync(workerScript, `
      import { ensureGatewayEntry, ensureQoderConfigGatewayEntry } from ${JSON.stringify(resolve('src/core/plugins/mcp/gateway-installer.ts'))};
      import { createQodercliAdapter } from ${JSON.stringify(resolve('src/adapters/cli/qodercli.ts'))};
      const mode = process.argv[2];
      const dir = process.argv[3];
      const adapter = createQodercliAdapter('/bin/true');
      const entry = { command: '/usr/local/bin/botmux', args: ['mcp', 'serve'], maxToolTimeoutMs: 600_000 };
      const report = mode === 'direct'
        ? ensureGatewayEntry({ id: 'qodercli', mcpGateway: { format: 'qoder-json', configPath: dir + '/settings.json' } }, entry)
        : ensureQoderConfigGatewayEntry(adapter, { QODER_CONFIG_DIR: dir }, undefined, entry);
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

  it('resolves QODER_CONFIG_DIR dynamically across default, isolated, tilde, and envUnset overrides', () => {
    const adapter = createQodercliAdapter('/bin/true');
    const canonicalHome = realpathSync(home);

    // Default ~/.qoder/settings.json
    expect(adapter.mcpGateway?.configPath).toBe(join(canonicalHome, '.qoder', 'settings.json'));
    expect(resolveQoderGatewayConfigPath()).toBe(join(canonicalHome, '.qoder', 'settings.json'));

    // Dynamic process.env.QODER_CONFIG_DIR override
    const isolatedDir = join(root, 'bot-a-qoder');
    mkdirSync(isolatedDir, { recursive: true });
    vi.stubEnv('QODER_CONFIG_DIR', isolatedDir);
    expect(adapter.mcpGateway?.configPath).toBe(join(realpathSync(isolatedDir), 'settings.json'));
    expect(qoderSettingsPath()).toBe(join(realpathSync(isolatedDir), 'settings.json'));

    // Tilde expansion against per-bot HOME
    const perBotHome = join(root, 'bot-b-home');
    mkdirSync(perBotHome, { recursive: true });
    expect(resolveQoderGatewayConfigPath({ HOME: perBotHome, QODER_CONFIG_DIR: '~/custom-qoder' }))
      .toBe(join(realpathSync(perBotHome), 'custom-qoder', 'settings.json'));

    // envUnset drops inherited QODER_CONFIG_DIR and falls back to <HOME>/.qoder/settings.json
    expect(resolveQoderGatewayConfigPath({ HOME: perBotHome }, ['QODER_CONFIG_DIR']))
      .toBe(join(realpathSync(perBotHome), '.qoder', 'settings.json'));

    // ensureQoderConfigGatewayEntry installs into the isolated QODER_CONFIG_DIR with file lock
    const botCfgDir = join(root, 'bot-c-qoder');
    const report = ensureQoderConfigGatewayEntry(adapter, { QODER_CONFIG_DIR: botCfgDir });
    expect(report?.state).toBe('installed');
    expect(report?.configPath).toBe(join(realpathSync(botCfgDir), 'settings.json'));
    expect(JSON.parse(readFileSync(join(botCfgDir, 'settings.json'), 'utf8')).mcpServers.botmux.command)
      .toBe(join(home, '.botmux', 'bin', 'botmux'));
    expect(ensureQoderConfigGatewayEntry(adapter, { QODER_CONFIG_DIR: botCfgDir })?.state).toBe('unchanged');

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
    const installReport = ensureQoderConfigGatewayEntry(
      adapter,
      { QODER_CONFIG_DIR: fencedConfigDir },
      undefined,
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

    // Clean removal leaves user's keep server + top-level settings intact
    const removeReport = removeGatewayEntry({
      id: 'qodercli',
      mcpGateway: { format: 'qoder-json', configPath: settingsPath },
    });
    expect(removeReport.state).toBe('removed');

    const listAfterRemove = execFileSync(qoderBin, ['mcp', 'list'], {
      env: baseEnv,
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(listAfterRemove).not.toContain('botmux:');
    expect(listAfterRemove).toContain('keep');

    const remaining = JSON.parse(readFileSync(settingsPath, 'utf8'));
    expect(remaining.security).toEqual({ trustedPaths: [root] });
    expect(remaining.permissions).toEqual({ allow: ['Read'] });
    expect(remaining.model).toBe('auto');
    expect(remaining.hooks).toEqual({});
  }, 30_000);
});
