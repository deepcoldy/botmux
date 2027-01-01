import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { realpathSync } from 'node:fs';
import { parse as parseToml } from 'smol-toml';
import { resolveBotmuxWrapperBinDir } from '../src/core/botmux-wrapper.js';
import { createClaudeCodeAdapter } from '../src/adapters/cli/claude-code.js';
import { createCodexAdapter } from '../src/adapters/cli/codex.js';
import { createCodexAppAdapter } from '../src/adapters/cli/codex-app.js';
import { createRelayAdapter } from '../src/adapters/cli/relay.js';
import { createSeedAdapter } from '../src/adapters/cli/seed.js';
import { createTraexAdapter } from '../src/adapters/cli/traex.js';
import { createCocoAdapter } from '../src/adapters/cli/coco.js';
import { createAntigravityAdapter } from '../src/adapters/cli/antigravity.js';
import { createAntigravityAcpAdapter } from '../src/adapters/cli/antigravity-acp.js';
import { createAtomcodeAdapter } from '../src/adapters/cli/atomcode.js';
import {
  defaultGatewayEntry,
  ensureAtomcodeGatewayForAcpSession,
  ensureAtomcodeGatewayForEnv,
  ensureEffectiveHomeGatewayEntry,
  ensureAntigravityGatewayForAcpTurn,
  ensureGatewayEntry,
  hasRegisteredPluginMcpServers,
  inspectGatewayEntry,
  removeGatewayEntry,
  resolveSharedHomeGatewayEntry,
  shouldEnsureAntigravityGatewayOnSpawn,
  syncEffectiveHomeGatewayEntry,
  syncGatewayEntry,
} from '../src/core/plugins/mcp/gateway-installer.js';
import {
  MCP_GATEWAY_FORWARDED_ENV_KEYS,
  MCP_GATEWAY_INSTALL_ENTRY_ENV,
  MCP_GATEWAY_OWNER_ENV,
  MCP_GATEWAY_REQUIRED_ENV,
} from '../src/core/plugins/mcp/environment.js';

describe('plugin MCP Gateway installer', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-gateway-installer-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('TRAE_HOME', '');
    vi.stubEnv('ATOMCODE_HOME', '');
    vi.stubEnv('BOTMUX_BIN_PATH', join(home, '.botmux', 'bin', 'botmux'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('keeps one Codex gateway entry, preserves user servers, and removes legacy plugin blocks', () => {
    const path = join(home, '.codex', 'config.toml');
    const pluginHome = join(home, '.botmux', 'plugins', 'demo');
    mkdirSync(dirname(path), { recursive: true });
    mkdirSync(pluginHome, { recursive: true });
    writeFileSync(join(home, '.botmux', 'plugins-registry.json'), JSON.stringify({
      schemaVersion: 1,
      plugins: {
        demo: {
          id: 'demo',
          packageName: '@botmux-ai/plugin-demo',
          version: '0.1.0',
          source: { type: 'local', spec: '.' },
          manifest: { schemaVersion: 1, id: 'demo' },
          installedAt: '2026-07-12T00:00:00.000Z',
          updatedAt: '2026-07-12T00:00:00.000Z',
        },
      },
    }));
    writeFileSync(join(pluginHome, 'materialized.json'), JSON.stringify({
      schemaVersion: 1,
      pluginId: 'demo',
      updatedAt: '2026-07-12T00:00:00.000Z',
      mcp: [{ cliId: 'codex', name: 'orphaned', path: 'mcp' }],
    }));
    writeFileSync(path, [
      '[mcp_servers.keep]',
      'command = "keep"',
      '',
      '# >>> botmux plugin demo',
      '[mcp_servers.demo]',
      'command = "legacy"',
      '# <<< botmux plugin demo',
      '',
      '[mcp_servers.orphaned]',
      'command = "legacy-without-leading-marker"',
      '',
    ].join('\n'));
    const adapter = { id: 'codex', mcpGateway: { format: 'codex-toml' as const, configPath: path } };

    expect(ensureGatewayEntry(adapter).state).toBe('installed');
    expect(ensureGatewayEntry(adapter).state).toBe('unchanged');
    expect(inspectGatewayEntry(adapter).state).toBe('configured');
    const text = readFileSync(path, 'utf8');
    expect(text).toContain('[mcp_servers.keep]');
    expect(text).toContain('[mcp_servers.botmux]');
    expect(text).toContain(`command = ${JSON.stringify(join(home, '.botmux', 'bin', 'botmux'))}`);
    expect(text).toContain('tool_timeout_sec = 600');
    expect(text).toContain(
      `env_vars = [${MCP_GATEWAY_FORWARDED_ENV_KEYS.map(value => JSON.stringify(value)).join(', ')}]`,
    );
    expect(text.match(/\[mcp_servers\.botmux\]/g)).toHaveLength(1);
    expect(text).not.toContain('botmux plugin demo');
    expect(text).not.toContain('legacy-without-leading-marker');
  });

  it.each(['default', 'custom'])('shares the Codex gateway with codex-app under the %s home', (mode) => {
    vi.stubEnv('CODEX_HOME', '');
    const app = createCodexAppAdapter();
    const dir = join(home, mode === 'custom' ? 'custom-codex' : '.codex');
    if (mode === 'custom') vi.stubEnv('CODEX_HOME', dir);
    const path = join(dir, 'config.toml');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, '[mcp_servers.keep]\ncommand = "keep"\n');

    expect(ensureGatewayEntry(app).state).toBe('installed');
    expect(parseToml(readFileSync(path, 'utf8')).mcp_servers).toMatchObject({
      keep: { command: 'keep' },
      botmux: {
        args: ['mcp', 'serve'],
        env_vars: expect.arrayContaining(['BOTMUX_SESSION_ID', 'BOTMUX_MCP_GATEWAY_SOCKET']),
      },
    });
    expect(ensureGatewayEntry(createCodexAdapter()).state).toBe('unchanged');
    expect(inspectGatewayEntry(app).state).toBe('configured');
  });

  it('writes the configured Gateway ceiling as the Codex outer timeout', () => {
    const path = join(home, '.codex', 'config.toml');
    const adapter = { id: 'codex', mcpGateway: { format: 'codex-toml' as const, configPath: path } };
    expect(ensureGatewayEntry(adapter, {
      command: join(home, '.botmux', 'bin', 'botmux'),
      args: ['mcp', 'serve'],
      maxToolTimeoutMs: 900_001,
    }).state).toBe('installed');
    expect(readFileSync(path, 'utf8')).toContain('tool_timeout_sec = 901');
  });

  it.each(['\n', '\r\n'])('preserves tables inserted before the gateway end marker (%j)', (newline) => {
    const path = join(home, '.codex', 'config.toml');
    mkdirSync(dirname(path), { recursive: true });
    const adapter = { id: 'codex', mcpGateway: { format: 'codex-toml' as const, configPath: path } };
    const userTables = [
      '[hooks.state]',
      '[hooks.state."/tmp/hooks.json:session_start:0:0"]',
      'trusted_hash = "sha256:first"',
      '[hooks.state."/tmp/hooks.json:stop:0:0"]',
      'trusted_hash = "sha256:second"',
      '[projects."/tmp/work"]',
      'trust_level = "trusted"',
      '[mcp_servers.keep]',
      'command = "keep"',
    ].join('\n');
    const initial = [
      'model = "test-model"',
      '# >>> botmux mcp gateway',
      '[mcp_servers.botmux]',
      'command = "old-gateway"',
      '[mcp_servers.botmux.env]',
      'OWNED = "old"',
      userTables,
      '# <<< botmux mcp gateway',
      '',
    ].join('\n').replace(/\n/g, newline);

    writeFileSync(path, initial);
    expect(ensureGatewayEntry(adapter).state).toBe('installed');
    const updated = readFileSync(path, 'utf8');
    expect(updated).toContain(userTables);
    expect(updated).toContain('model = "test-model"');
    expect(updated).not.toContain('old-gateway');
    expect(updated).not.toContain('OWNED = "old"');
    expect(updated.indexOf('[hooks.state]')).toBeLessThan(updated.indexOf('# >>> botmux mcp gateway'));
    expect(ensureGatewayEntry(adapter).state).toBe('unchanged');
  });

  it.each(['\n', '\r\n'])('keeps tables after the gateway block that are not recognizable headers (%j)', (newline) => {
    const path = join(home, '.codex', 'config.toml');
    mkdirSync(dirname(path), { recursive: true });
    const adapter = { id: 'codex', mcpGateway: { format: 'codex-toml' as const, configPath: path } };
    // After the first install the gateway block typically ends the file, so
    // everything Codex appends afterwards lands BELOW the markers. None of these
    // shapes may be swallowed by the owned-table remover:
    //  - a comment introducing the next table is the next table's, not ours;
    //  - [[array-of-tables]] is a TOML header but never an mcp_servers table;
    //  - a `]` inside a quoted key must not be read as the header terminator.
    const trailing = [
      '# disable a skill in the Codex TUI',
      '[[skills.config]]',
      'name = "skill-a"',
      'enabled = false',
      '[hooks.state."/tmp/we]ird/hooks.json:stop:0:0"]',
      'trusted_hash = "sha256:bracket-key"',
      '[hooks.state."/tmp/plain/hooks.json:stop:0:0"]',
      'trusted_hash = "sha256:plain-key"',
    ].join('\n');
    const initial = [
      'model = "test-model"',
      '# >>> botmux mcp gateway',
      '[mcp_servers.botmux]',
      'command = "old-gateway"',
      '# <<< botmux mcp gateway',
      trailing,
      '',
    ].join('\n').replace(/\n/g, newline);

    writeFileSync(path, initial);
    expect(ensureGatewayEntry(adapter).state).toBe('installed');
    const updated = readFileSync(path, 'utf8');
    expect(updated).toContain('# disable a skill in the Codex TUI');
    expect(updated).toContain('[[skills.config]]');
    expect(updated).toContain('trusted_hash = "sha256:bracket-key"');
    expect(updated).toContain('trusted_hash = "sha256:plain-key"');
    expect(updated).not.toContain('old-gateway');
    expect(updated.match(/\[mcp_servers\.botmux\]/g)).toHaveLength(1);
    expect(ensureGatewayEntry(adapter).state).toBe('unchanged');
  });

  it('replaces a handwritten single-quoted botmux table instead of duplicating it', () => {
    const path = join(home, '.codex', 'config.toml');
    mkdirSync(dirname(path), { recursive: true });
    const adapter = { id: 'codex', mcpGateway: { format: 'codex-toml' as const, configPath: path } };
    // [mcp_servers.'botmux'] and [mcp_servers.botmux] are the SAME TOML table.
    // Leaving the handwritten one in place while appending ours produced a
    // "duplicate table" file that Codex could not parse.
    writeFileSync(path, [
      "[mcp_servers.'botmux']",
      'command = "handwritten"',
      '',
    ].join('\n'));
    expect(ensureGatewayEntry(adapter).state).toBe('installed');
    const updated = readFileSync(path, 'utf8');
    expect(updated).not.toContain("'botmux'");
    expect(updated).not.toContain('handwritten');
    expect(updated.match(/mcp_servers\.(?:'botmux'|"botmux"|botmux)/g)).toHaveLength(1);
    expect(ensureGatewayEntry(adapter).state).toBe('unchanged');
  });

  it('normalizes a top-level inline mcp_servers table and preserves user servers', () => {
    const path = join(home, '.codex', 'config.toml');
    mkdirSync(dirname(path), { recursive: true });
    const adapter = { id: 'codex', mcpGateway: { format: 'codex-toml' as const, configPath: path } };
    writeFileSync(path, 'mcp_servers = { keep = { command = "keep" } }\n');

    expect(ensureGatewayEntry(adapter).state).toBe('installed');
    const installed = readFileSync(path, 'utf8');
    expect(() => parseToml(installed)).not.toThrow();
    const parsed = parseToml(installed) as { mcp_servers: Record<string, unknown> };
    expect(parsed.mcp_servers.keep).toEqual({ command: 'keep' });
    expect(parsed.mcp_servers.botmux).toMatchObject({ args: ['mcp', 'serve'] });
    expect(installed).toContain('[mcp_servers.keep]');
    expect(installed.match(/\[mcp_servers\.botmux\]/g)).toHaveLength(1);

    // The canonical header form is stable across re-entry.
    expect(ensureGatewayEntry(adapter).state).toBe('unchanged');
    expect(readFileSync(path, 'utf8')).toBe(installed);
    expect(inspectGatewayEntry(adapter).state).toBe('configured');

    expect(removeGatewayEntry(adapter).state).toBe('removed');
    const removed = readFileSync(path, 'utf8');
    expect(() => parseToml(removed)).not.toThrow();
    const removedParsed = parseToml(removed) as { mcp_servers?: Record<string, unknown> };
    expect(removedParsed.mcp_servers?.keep).toEqual({ command: 'keep' });
    expect(removedParsed.mcp_servers?.botmux).toBeUndefined();
    expect(removed).not.toContain('[mcp_servers.botmux]');
    expect(removeGatewayEntry(adapter).state).toBe('absent');
    expect(readFileSync(path, 'utf8')).toBe(removed);
  });

  it('expands a multi-line inline table with nested values, comments, and an existing botmux key', () => {
    const path = join(home, '.codex', 'config.toml');
    mkdirSync(dirname(path), { recursive: true });
    const adapter = { id: 'codex', mcpGateway: { format: 'codex-toml' as const, configPath: path } };
    const entry = { command: '/bin/botmux', args: ['mcp', 'serve'] as string[], maxToolTimeoutMs: 600_000 };
    const initial = [
      'model = "demo"',
      'mcp_servers = {',
      '  # keep comment',
      '  keep = { command = "keep", env = { KEEP_ENV = "1" } },',
      '  other = { command = "other" },',
      '  botmux = { command = "/old/botmux", args = ["mcp", "serve"] },',
      '}',
      '[features]',
      'enabled = true',
      '',
    ].join('\n');
    writeFileSync(path, initial);

    expect(ensureGatewayEntry(adapter, entry).state).toBe('installed');
    const text = readFileSync(path, 'utf8');
    expect(() => parseToml(text)).not.toThrow();
    const parsed = parseToml(text) as {
      model: string;
      features: { enabled: boolean };
      mcp_servers: Record<string, Record<string, unknown>>;
    };
    expect(parsed.model).toBe('demo');
    expect(parsed.features).toEqual({ enabled: true });
    expect(parsed.mcp_servers.keep).toMatchObject({
      command: 'keep',
      env: { KEEP_ENV: '1' },
    });
    expect(parsed.mcp_servers.other).toEqual({ command: 'other' });
    expect(parsed.mcp_servers.botmux).toMatchObject({ command: '/bin/botmux', args: ['mcp', 'serve'] });
    expect(text).toContain('# keep comment');
    expect(text.match(/\[mcp_servers\.botmux\]/g)).toHaveLength(1);

    expect(ensureGatewayEntry(adapter, entry).state).toBe('unchanged');
    expect(readFileSync(path, 'utf8')).toBe(text);

    expect(removeGatewayEntry(adapter).state).toBe('removed');
    const afterRemove = parseToml(readFileSync(path, 'utf8')) as {
      mcp_servers: Record<string, unknown>;
    };
    expect(afterRemove.mcp_servers.keep).toMatchObject({ command: 'keep' });
    expect(afterRemove.mcp_servers.other).toEqual({ command: 'other' });
    expect(afterRemove.mcp_servers.botmux).toBeUndefined();
    expect(removeGatewayEntry(adapter).state).toBe('absent');
  });

  it('preserves a trailing comment after the final inline-table comma', () => {
    const path = join(home, '.codex', 'config.toml');
    mkdirSync(dirname(path), { recursive: true });
    const adapter = { id: 'codex', mcpGateway: { format: 'codex-toml' as const, configPath: path } };
    writeFileSync(path, [
      'mcp_servers = {',
      '  keep = { command = "keep" },',
      '  # trailing user comment',
      '}',
      '',
    ].join('\n'));

    expect(ensureGatewayEntry(adapter).state).toBe('installed');
    const text = readFileSync(path, 'utf8');
    expect(() => parseToml(text)).not.toThrow();
    expect(text).toContain('[mcp_servers.keep]');
    expect(text).toContain('# trailing user comment');
  });

  it('canonicalizes an inline botmux entry even when its parsed value is already current', () => {
    const path = join(home, '.codex', 'config.toml');
    mkdirSync(dirname(path), { recursive: true });
    const adapter = { id: 'codex', mcpGateway: { format: 'codex-toml' as const, configPath: path } };
    const entry = {
      command: join(home, '.botmux', 'bin', 'botmux'),
      args: ['mcp', 'serve'],
      maxToolTimeoutMs: 600_000,
    };
    const envVars = MCP_GATEWAY_FORWARDED_ENV_KEYS.map(value => JSON.stringify(value)).join(', ');
    writeFileSync(path, [
      'mcp_servers = {',
      '  keep = { command = "keep" },',
      '  botmux = {',
      `    command = ${JSON.stringify(entry.command)},`,
      '    args = ["mcp", "serve"],',
      '    tool_timeout_sec = 600,',
      `    env_vars = [${envVars}],`,
      '  },',
      '}',
      '',
    ].join('\n'));

    // Semantic equality alone would skip the write, but the inline form must be
    // canonicalized so header-based inspection/removal can see it.
    expect(ensureGatewayEntry(adapter, entry).state).toBe('installed');
    const text = readFileSync(path, 'utf8');
    expect(() => parseToml(text)).not.toThrow();
    expect(text).toContain('[mcp_servers.botmux]');
    expect(text).not.toContain('mcp_servers = {');
    expect(inspectGatewayEntry(adapter).state).toBe('configured');
    expect(ensureGatewayEntry(adapter, entry).state).toBe('unchanged');
  });

  it('does not lift an inline mcp_servers inside an array-of-tables section to root scope', () => {
    const path = join(home, '.codex', 'config.toml');
    mkdirSync(dirname(path), { recursive: true });
    const adapter = { id: 'codex', mcpGateway: { format: 'codex-toml' as const, configPath: path } };
    const entry = { command: '/bin/botmux', args: ['mcp', 'serve'] as string[], maxToolTimeoutMs: 600_000 };
    const initial = [
      '[[skills.config]]',
      'name = "a"',
      'mcp_servers = { keep = { command = "keep" } }',
      '',
    ].join('\n');
    writeFileSync(path, initial);
    const before = readFileSync(path, 'utf8');

    // Nothing at root is owned yet; removal must not rewrite the nested table.
    expect(removeGatewayEntry(adapter).state).toBe('absent');
    expect(readFileSync(path, 'utf8')).toBe(before);

    expect(ensureGatewayEntry(adapter, entry).state).toBe('installed');
    const text = readFileSync(path, 'utf8');
    expect(() => parseToml(text)).not.toThrow();
    const parsed = parseToml(text) as {
      skills: { config: Array<{ mcp_servers: Record<string, unknown> }> };
      mcp_servers: Record<string, unknown>;
    };
    expect(parsed.skills.config[0].mcp_servers.keep).toEqual({ command: 'keep' });
    expect(parsed.mcp_servers.botmux).toMatchObject({ args: ['mcp', 'serve'] });
    expect(text).toContain('mcp_servers = { keep = { command = "keep" } }');
    expect(text).not.toContain('[mcp_servers.keep]');
  });

  it('normalizes inline mcp_servers for the shared codex-app config path', () => {
    vi.stubEnv('CODEX_HOME', '');
    const app = createCodexAppAdapter();
    const path = app.mcpGateway!.configPath;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'mcp_servers = { keep = { command = "keep" } }\n');

    expect(ensureGatewayEntry(app).state).toBe('installed');
    const parsed = parseToml(readFileSync(path, 'utf8')) as { mcp_servers: Record<string, unknown> };
    expect(parsed.mcp_servers.keep).toEqual({ command: 'keep' });
    expect(parsed.mcp_servers.botmux).toMatchObject({ args: ['mcp', 'serve'] });
    expect(ensureGatewayEntry(createCodexAdapter()).state).toBe('unchanged');
  });

  it('fails closed without overwriting corrupt TOML or an un-normalizable mcp_servers definition', () => {
    const path = join(home, '.codex', 'config.toml');
    mkdirSync(dirname(path), { recursive: true });
    const adapter = { id: 'codex', mcpGateway: { format: 'codex-toml' as const, configPath: path } };

    const corrupt = 'mcp_servers = { keep = { command = "keep" }\n';
    writeFileSync(path, corrupt);
    const ensureCorrupt = ensureGatewayEntry(adapter);
    expect(ensureCorrupt.state).toBe('adapter-required');
    expect(ensureCorrupt.warning).toBe('invalid_cli_mcp_toml_config');
    expect(readFileSync(path, 'utf8')).toBe(corrupt);
    const removeCorrupt = removeGatewayEntry(adapter);
    expect(removeCorrupt.state).toBe('adapter-required');
    expect(removeCorrupt.warning).toBe('invalid_cli_mcp_toml_config');
    expect(readFileSync(path, 'utf8')).toBe(corrupt);

    // A root dotted-key `mcp_servers.botmux` definition is not an inline table
    // and cannot be expanded by the normalizer; the candidate parse gate
    // rejects the append instead of writing invalid TOML.
    const dottedBotmux = 'mcp_servers.botmux = { command = "old" }\n';
    writeFileSync(path, dottedBotmux);
    const ensureDotted = ensureGatewayEntry(adapter);
    expect(ensureDotted.state).toBe('adapter-required');
    expect(ensureDotted.warning).toBe('cli_mcp_toml_candidate_invalid');
    expect(readFileSync(path, 'utf8')).toBe(dottedBotmux);
  });

  it('keeps root keys following an inline mcp_servers table at document root', () => {
    const path = join(home, '.codex', 'config.toml');
    mkdirSync(dirname(path), { recursive: true });
    const adapter = { id: 'codex', mcpGateway: { format: 'codex-toml' as const, configPath: path } };
    writeFileSync(path, [
      'mcp_servers = { keep = { command = "keep" } }',
      'model = "demo"',
      'approval_policy = "never"',
      '',
    ].join('\n'));

    expect(ensureGatewayEntry(adapter).state).toBe('installed');
    const parsed = parseToml(readFileSync(path, 'utf8')) as {
      model?: string;
      approval_policy?: string;
      mcp_servers: Record<string, unknown>;
    };
    // Table headers change TOML scope: the keys after the inline assignment are
    // root keys and must not be re-parented into `mcp_servers.keep`.
    expect(parsed.model).toBe('demo');
    expect(parsed.approval_policy).toBe('never');
    expect(parsed.mcp_servers.keep).toEqual({ command: 'keep' });
    expect(ensureGatewayEntry(adapter).state).toBe('unchanged');

    expect(removeGatewayEntry(adapter).state).toBe('removed');
    const afterRemove = parseToml(readFileSync(path, 'utf8')) as {
      model?: string;
      approval_policy?: string;
      mcp_servers: Record<string, unknown>;
    };
    expect(afterRemove.model).toBe('demo');
    expect(afterRemove.approval_policy).toBe('never');
    expect(afterRemove.mcp_servers.keep).toEqual({ command: 'keep' });
    expect(afterRemove.mcp_servers.botmux).toBeUndefined();
  });

  it('keeps root keys in scope when removing an owned inline botmux entry', () => {
    const path = join(home, '.codex', 'config.toml');
    mkdirSync(dirname(path), { recursive: true });
    const adapter = { id: 'codex', mcpGateway: { format: 'codex-toml' as const, configPath: path } };
    writeFileSync(path, [
      'mcp_servers = {',
      '  keep = { command = "keep" },',
      '  botmux = { command = "/old/botmux", args = ["mcp", "serve"] },',
      '}',
      'model = "demo"',
      '',
    ].join('\n'));

    expect(removeGatewayEntry(adapter).state).toBe('removed');
    const parsed = parseToml(readFileSync(path, 'utf8')) as {
      model?: string;
      mcp_servers: Record<string, unknown>;
    };
    expect(parsed.model).toBe('demo');
    expect(parsed.mcp_servers.keep).toEqual({ command: 'keep' });
    expect(parsed.mcp_servers.botmux).toBeUndefined();
  });

  it('leaves an unowned inline botmux entry and trailing root keys byte-untouched on remove', () => {
    const path = join(home, '.codex', 'config.toml');
    mkdirSync(dirname(path), { recursive: true });
    const adapter = { id: 'codex', mcpGateway: { format: 'codex-toml' as const, configPath: path } };
    const initial = [
      'mcp_servers = {',
      '  keep = { command = "keep" },',
      '  botmux = { command = "/other/mcp", args = ["x"] },',
      '}',
      'model = "demo"',
      '',
    ].join('\n');
    writeFileSync(path, initial);

    expect(removeGatewayEntry(adapter).state).toBe('absent');
    expect(readFileSync(path, 'utf8')).toBe(initial);
  });

  it('normalizes a quoted root mcp_servers key', () => {
    const path = join(home, '.codex', 'config.toml');
    mkdirSync(dirname(path), { recursive: true });
    const adapter = { id: 'codex', mcpGateway: { format: 'codex-toml' as const, configPath: path } };
    writeFileSync(path, '"mcp_servers" = { keep = { command = "keep" } }\n');

    expect(ensureGatewayEntry(adapter).state).toBe('installed');
    const text = readFileSync(path, 'utf8');
    expect(() => parseToml(text)).not.toThrow();
    const parsed = parseToml(text) as { mcp_servers: Record<string, unknown> };
    expect(parsed.mcp_servers.keep).toEqual({ command: 'keep' });
    expect(inspectGatewayEntry(adapter).state).toBe('configured');
    expect(ensureGatewayEntry(adapter).state).toBe('unchanged');
  });

  it('keeps dotted leaf entries on their own path beside table entries', () => {
    const path = join(home, '.codex', 'config.toml');
    mkdirSync(dirname(path), { recursive: true });
    const adapter = { id: 'codex', mcpGateway: { format: 'codex-toml' as const, configPath: path } };
    writeFileSync(path, [
      'mcp_servers = {',
      '  keep = { command = "keep" },',
      '  other.command = "x",',
      '}',
      '',
    ].join('\n'));

    expect(ensureGatewayEntry(adapter).state).toBe('installed');
    const parsed = parseToml(readFileSync(path, 'utf8')) as {
      mcp_servers: Record<string, Record<string, unknown>>;
    };
    expect(parsed.mcp_servers.keep).toEqual({ command: 'keep' });
    expect(parsed.mcp_servers.other).toEqual({ command: 'x' });
  });

  it('preserves a comment attached to a dropped inline botmux entry', () => {
    const path = join(home, '.codex', 'config.toml');
    mkdirSync(dirname(path), { recursive: true });
    const adapter = { id: 'codex', mcpGateway: { format: 'codex-toml' as const, configPath: path } };
    writeFileSync(path, [
      'mcp_servers = {',
      '  # note about the old botmux entry',
      '  botmux = { command = "/old/botmux", args = ["mcp", "serve"] },',
      '  keep = { command = "keep" },',
      '}',
      '',
    ].join('\n'));

    expect(ensureGatewayEntry(adapter).state).toBe('installed');
    const text = readFileSync(path, 'utf8');
    expect(() => parseToml(text)).not.toThrow();
    expect(text).toContain('# note about the old botmux entry');
  });

  it('preserves a trailing comment on the last dropped inline entry in ensure and remove', () => {
    const path = join(home, '.codex', 'config.toml');
    mkdirSync(dirname(path), { recursive: true });
    const adapter = { id: 'codex', mcpGateway: { format: 'codex-toml' as const, configPath: path } };
    const initial = [
      'mcp_servers = {',
      '',
      '  keep = { command = "keep" },',
      '',
      '  botmux = { command = "/old/botmux", args = ["mcp", "serve"] } # LAST_ENTRY_COMMENT',
      '',
      '}',
      'model = "after"',
      '',
    ].join('\n');
    writeFileSync(path, initial);

    expect(ensureGatewayEntry(adapter).state).toBe('installed');
    const ensured = readFileSync(path, 'utf8');
    expect(() => parseToml(ensured)).not.toThrow();
    expect(ensured).toContain('LAST_ENTRY_COMMENT');
    expect(ensureGatewayEntry(adapter).state).toBe('unchanged');

    expect(removeGatewayEntry(adapter).state).toBe('removed');
    const removed = readFileSync(path, 'utf8');
    expect(() => parseToml(removed)).not.toThrow();
    expect(removed).toContain('LAST_ENTRY_COMMENT');
    expect(parseToml(removed) as { model?: string }).toMatchObject({ model: 'after' });
  });

  it('preserves a trailing comment on a dotted scalar leaf dropped by ensure', () => {
    const path = join(home, '.codex', 'config.toml');
    mkdirSync(dirname(path), { recursive: true });
    const adapter = { id: 'codex', mcpGateway: { format: 'codex-toml' as const, configPath: path } };
    writeFileSync(path, [
      'mcp_servers = {',
      '  keep = { command = "keep" },',
      '  botmux.command = "old" # SCALAR_LAST_COMMENT',
      '}',
      'model = "after"',
      '',
    ].join('\n'));

    expect(ensureGatewayEntry(adapter).state).toBe('installed');
    const text = readFileSync(path, 'utf8');
    expect(() => parseToml(text)).not.toThrow();
    expect(text).toContain('SCALAR_LAST_COMMENT');
    expect(parseToml(text) as { model?: string }).toMatchObject({ model: 'after' });
  });

  it('preserves trailing comments on owned dotted botmux leaves during remove', () => {
    const path = join(home, '.codex', 'config.toml');
    mkdirSync(dirname(path), { recursive: true });
    const adapter = { id: 'codex', mcpGateway: { format: 'codex-toml' as const, configPath: path } };
    writeFileSync(path, [
      'mcp_servers = {',
      '  keep = { command = "keep" },',
      '  botmux.command = "/old/botmux", # CMD_COMMENT',
      '  botmux.args = ["mcp", "serve"] # ARGS_COMMENT',
      '}',
      'model = "after"',
      '',
    ].join('\n'));

    expect(removeGatewayEntry(adapter).state).toBe('removed');
    const text = readFileSync(path, 'utf8');
    expect(() => parseToml(text)).not.toThrow();
    expect(text).toContain('CMD_COMMENT');
    expect(text).toContain('ARGS_COMMENT');
    expect(parseToml(text) as { model?: string }).toMatchObject({ model: 'after' });
  });

  it('reports session delivery without creating a Claude state file', () => {
    const adapter = createClaudeCodeAdapter();
    const configured = { cliId: 'claude-code', state: 'configured' };
    expect(inspectGatewayEntry(adapter)).toEqual(configured);
    expect(ensureGatewayEntry(adapter)).toEqual(configured);
    expect(existsSync(join(home, '.claude.json'))).toBe(false);
  });

  it('still installs the global entry for Seed and Relay', () => {
    vi.stubEnv('RELAY_CONFIG_DIR', join(home, '.relay'));
    const seed = join(home, 'seed', 'dist', 'cli.js');
    mkdirSync(dirname(seed), { recursive: true });
    writeFileSync(seed, '');
    for (const adapter of [createSeedAdapter(seed), createRelayAdapter('/bin/relay')]) {
      const args = adapter.buildArgs({ sessionId: 's1', resume: false, mcpGatewayActive: true });
      expect(args).not.toContain('--mcp-config');
      expect(ensureGatewayEntry(adapter).state).toBe('installed');
      expect(inspectGatewayEntry(adapter)).toEqual({
        cliId: adapter.id, state: 'configured', configPath: adapter.claudeStateJsonPath,
      });
    }
  });

  it('merges the global gateway entry for the Claude JSON format', () => {
    const path = join(home, '.claude.json');
    writeFileSync(path, JSON.stringify({ mcpServers: { keep: { command: 'keep' } }, theme: 'dark' }));
    const adapter = { id: 'relay', mcpGateway: { format: 'claude-json' as const, configPath: path } };

    expect(ensureGatewayEntry(adapter).state).toBe('installed');
    const installed = JSON.parse(readFileSync(path, 'utf8'));
    expect(installed.theme).toBe('dark');
    expect(installed.mcpServers.keep.command).toBe('keep');
    expect(installed.mcpServers.botmux).toMatchObject({
      type: 'stdio',
      command: join(home, '.botmux', 'bin', 'botmux'),
      args: ['mcp', 'serve'],
      timeout: 600_000,
      env: {
        [MCP_GATEWAY_OWNER_ENV]: '1',
        BOTMUX_SESSION_ID: '${BOTMUX_SESSION_ID:-}',
        SESSION_DATA_DIR: '${SESSION_DATA_DIR:-}',
        BOTMUX_MCP_GATEWAY_SOCKET: '${BOTMUX_MCP_GATEWAY_SOCKET:-}',
        BOTMUX_MCP_GATEWAY_REQUIRED: '${BOTMUX_MCP_GATEWAY_REQUIRED:-}',
      },
    });
  });

  it('defaults the gateway command to the stable main wrapper even when the native hook gets a dedicated sibling', () => {
    vi.unstubAllEnvs();
    vi.stubEnv('HOME', home);
    const path = join(home, '.claude.json');
    const adapter = { id: 'relay', mcpGateway: { format: 'claude-json' as const, configPath: path } };

    expect(ensureGatewayEntry(adapter).state).toBe('installed');
    const installed = JSON.parse(readFileSync(path, 'utf8'));
    expect(installed.mcpServers.botmux.command).toBe(join(realpathSync(home), '.botmux', 'bin', 'botmux'));
    expect(installed.mcpServers.botmux.command).not.toContain('native-subagent-runtime-hook');
  });

  it('does not overwrite a malformed JSON config', () => {
    const path = join(home, '.claude.json');
    writeFileSync(path, '{broken');
    const adapter = { id: 'relay', mcpGateway: { format: 'claude-json' as const, configPath: path } };
    const report = ensureGatewayEntry(adapter);
    expect(report.state).toBe('adapter-required');
    expect(report.warning).toBeTruthy();
    expect(readFileSync(path, 'utf8')).toBe('{broken');
  });
  it('keeps one shared gateway entry for TraeX and CoCo', () => {
    const path = join(home, '.trae', 'traecli.toml');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'model = "test-model"\n\n[mcp_servers.keep]\ncommand = "keep"\n');
    const traex = createTraexAdapter('/bin/traex');
    const coco = createCocoAdapter('/bin/coco');

    expect(ensureGatewayEntry(traex).state).toBe('installed');
    expect(ensureGatewayEntry(coco).state).toBe('unchanged');
    expect(inspectGatewayEntry(traex).state).toBe('configured');
    const text = readFileSync(path, 'utf8');
    expect(text).toContain('model = "test-model"');
    expect(text).toContain('[mcp_servers.keep]\ncommand = "keep"');
    expect(text).toContain(`env_vars = [${MCP_GATEWAY_FORWARDED_ENV_KEYS.map(value => JSON.stringify(value)).join(', ')}]`);
    expect(text.match(/\[mcp_servers\.botmux\]/g)).toHaveLength(1);
    expect(coco.sandboxReadonlyPaths?.()).toContain(path);
    expect(traex.sandboxReadonlyPaths?.()).toContain(path);
  });

  // `traex mcp add` (traecli 0.213.1) rewrites traecli.toml wholesale: it drops
  // our start marker, reorders keys, prints 600 as 600.0 and leaves the end
  // marker after the next table. The botmux table itself is still valid.
  function traexRewrittenConfig(command: string, timeoutSec: number): string {
    return [
      '[mcp_servers.botmux]',
      `command = ${JSON.stringify(command)}`,
      'args = ["mcp", "serve"]',
      `env_vars = [${MCP_GATEWAY_FORWARDED_ENV_KEYS.map(value => JSON.stringify(value)).join(', ')}]`,
      `tool_timeout_sec = ${timeoutSec}.0`,
      '',
      '[mcp_servers.other]',
      'command = "/bin/true"',
      '# <<< botmux mcp gateway',
      '',
    ].join('\n');
  }

  function installedTimeoutSec(path: string): number {
    return Number(/^tool_timeout_sec = (\d+)$/m.exec(readFileSync(path, 'utf8'))![1]);
  }

  it('accepts the TraeX config as the CLI rewrote it, without rewriting it again', () => {
    const traex = createTraexAdapter('/bin/traex');
    const path = traex.mcpGateway!.configPath;
    expect(ensureGatewayEntry(traex).state).toBe('installed');
    const rewritten = traexRewrittenConfig(process.env.BOTMUX_BIN_PATH!, installedTimeoutSec(path));
    writeFileSync(path, rewritten);

    expect(inspectGatewayEntry(traex).state).toBe('configured');
    expect(ensureGatewayEntry(traex).state).toBe('unchanged');
    expect(ensureGatewayEntry(createCocoAdapter('/bin/coco')).state).toBe('unchanged');
    expect(readFileSync(path, 'utf8')).toBe(rewritten);
  });

  it('still replaces a CLI-rewritten botmux entry whose values are stale', () => {
    const traex = createTraexAdapter('/bin/traex');
    const path = traex.mcpGateway!.configPath;
    expect(ensureGatewayEntry(traex).state).toBe('installed');
    writeFileSync(path, traexRewrittenConfig('/old/botmux', installedTimeoutSec(path)));

    expect(ensureGatewayEntry(traex).state).toBe('installed');
    const text = readFileSync(path, 'utf8');
    expect(text).not.toContain('/old/botmux');
    expect(text).toContain(`command = ${JSON.stringify(process.env.BOTMUX_BIN_PATH)}`);
    expect(text).toContain('[mcp_servers.other]\ncommand = "/bin/true"');
    expect(text.match(/\[mcp_servers\.botmux\]/g)).toHaveLength(1);
    expect(ensureGatewayEntry(traex).state).toBe('unchanged');
  });

  it('does not report a commented-out or partial botmux table as configured', () => {
    const traex = createTraexAdapter('/bin/traex');
    const path = traex.mcpGateway!.configPath;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '# [mcp_servers.botmux]\n# command = "botmux"\n\n[mcp_servers.other]\ncommand = "/bin/true"\n');
    expect(inspectGatewayEntry(traex).state).toBe('absent');
    writeFileSync(path, '[mcp_servers.botmux.env]\nBOTMUX_SESSION_ID = "x"\n');
    expect(inspectGatewayEntry(traex).state).toBe('absent');
  });

  it.each([createTraexAdapter, createCocoAdapter])('resolves TRAE_HOME dynamically for config installation and sandbox reads (%#)', (createAdapter) => {
    const adapter = createAdapter('/bin/traecli');
    for (const configured of ['~/custom-trae', join(home, 'absolute-trae')]) {
      vi.stubEnv('TRAE_HOME', `  ${configured}  `);
      const path = configured.startsWith('~')
        ? join(home, configured.slice(1), 'traecli.toml')
        : join(configured, 'traecli.toml');
      expect(adapter.mcpGateway?.configPath).toBe(path);
      expect(adapter.sandboxReadonlyPaths?.()).toContain(path);
      expect(adapter.authPaths).not.toContain(path);
      expect(ensureGatewayEntry(adapter).state).toBe('installed');
      expect(ensureGatewayEntry(adapter).state).toBe('unchanged');
      expect(inspectGatewayEntry(adapter).state).toBe('configured');
    }
  });

  it('installs one shared Antigravity gateway entry for terminal and ACP without unexpanded env literals', () => {
    const path = join(home, '.gemini', 'config', 'mcp_config.json');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({
      mcpServers: { keep: { command: '/bin/keep', args: ['--ok'], disabled: false } },
      customTopLevel: true,
    }));
    const terminal = createAntigravityAdapter('/bin/agy');
    const acp = createAntigravityAcpAdapter('/bin/agy');

    expect(ensureGatewayEntry(terminal, {
      command: join(home, '.botmux', 'bin', 'botmux'),
      args: ['mcp', 'serve'],
      maxToolTimeoutMs: 900_001,
    }).state).toBe('installed');
    expect(ensureGatewayEntry(acp, {
      command: join(home, '.botmux', 'bin', 'botmux'),
      args: ['mcp', 'serve'],
      maxToolTimeoutMs: 900_001,
    }).state).toBe('unchanged');
    expect(inspectGatewayEntry(terminal).state).toBe('configured');
    expect(inspectGatewayEntry(acp).state).toBe('configured');

    const installed = JSON.parse(readFileSync(path, 'utf8'));
    expect(installed.customTopLevel).toBe(true);
    expect(installed.mcpServers.keep).toEqual({ command: '/bin/keep', args: ['--ok'], disabled: false });
    expect(installed.mcpServers.botmux).toEqual({
      args: ['mcp', 'serve'],
      command: join(home, '.botmux', 'bin', 'botmux'),
      disabled: false,
      env: {
        [MCP_GATEWAY_OWNER_ENV]: '1',
      },
      timeoutSeconds: 901,
    });
    for (const key of MCP_GATEWAY_FORWARDED_ENV_KEYS) {
      expect(installed.mcpServers.botmux.env).not.toHaveProperty(key);
    }
  });

  it('initializes a 0-byte Antigravity mcp_config.json created by CLI migration', () => {
    const terminal = createAntigravityAdapter('/bin/agy');
    const path = join(home, '.gemini', 'config', 'mcp_config.json');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '');

    expect(inspectGatewayEntry(terminal).state).toBe('absent');
    expect(ensureGatewayEntry(terminal).state).toBe('installed');
    expect(inspectGatewayEntry(terminal).state).toBe('configured');
  });

  it('accepts CLI-reordered Antigravity keys without rewriting and repairs disabled or unowned entries', () => {
    const terminal = createAntigravityAdapter('/bin/agy');
    const path = join(home, '.gemini', 'config', 'mcp_config.json');
    expect(ensureGatewayEntry(terminal).state).toBe('installed');

    // `agy mcp add other ...` re-serializes maps with Go's key ordering.
    const cliRewritten = `${JSON.stringify({
      mcpServers: {
        botmux: {
          timeoutSeconds: 600,
          env: { [MCP_GATEWAY_OWNER_ENV]: '1' },
          disabled: false,
          command: process.env.BOTMUX_BIN_PATH,
          args: ['mcp', 'serve'],
        },
        other: { args: ['hi'], command: '/bin/echo', disabled: false },
      },
    }, null, 2)}\n`;
    writeFileSync(path, cliRewritten);
    expect(inspectGatewayEntry(terminal).state).toBe('configured');
    expect(ensureGatewayEntry(terminal).state).toBe('unchanged');
    expect(readFileSync(path, 'utf8')).toBe(cliRewritten);

    // `agy mcp disable botmux` leaves `disabled: true`: must not report configured,
    // and ensureGatewayEntry must re-enable it while keeping `other`.
    writeFileSync(path, JSON.stringify({
      mcpServers: {
        botmux: {
          args: ['mcp', 'serve'],
          command: process.env.BOTMUX_BIN_PATH,
          disabled: true,
          env: { [MCP_GATEWAY_OWNER_ENV]: '1' },
          timeoutSeconds: 600,
        },
        other: { args: ['hi'], command: '/bin/echo', disabled: false },
      },
    }));
    expect(inspectGatewayEntry(terminal).state).toBe('absent');
    expect(ensureGatewayEntry(terminal).state).toBe('installed');
    expect(inspectGatewayEntry(terminal).state).toBe('configured');
    expect(JSON.parse(readFileSync(path, 'utf8')).mcpServers.other.command).toBe('/bin/echo');

    // A user-written `botmux` server lacking the Botmux ownership env marker
    // must report `absent` until `ensureGatewayEntry` claims it.
    writeFileSync(path, JSON.stringify({
      mcpServers: {
        botmux: { args: ['serve'], command: '/usr/local/bin/custom', disabled: false },
      },
    }));
    expect(inspectGatewayEntry(terminal).state).toBe('absent');
    expect(ensureGatewayEntry(terminal).state).toBe('installed');
    expect(inspectGatewayEntry(terminal).state).toBe('configured');
  });

  it('refuses to overwrite malformed Antigravity JSON or non-object mcpServers', () => {
    const terminal = createAntigravityAdapter('/bin/agy');
    const path = join(home, '.gemini', 'config', 'mcp_config.json');
    mkdirSync(dirname(path), { recursive: true });

    for (const malformed of ['{broken', JSON.stringify({ mcpServers: [] })]) {
      writeFileSync(path, malformed);
      const inspectReport = inspectGatewayEntry(terminal);
      expect(inspectReport.state).toBe('adapter-required');
      expect(inspectReport.warning).toBeTruthy();
      const ensureReport = ensureGatewayEntry(terminal);
      expect(ensureReport.state).toBe('adapter-required');
      expect(ensureReport.warning).toBeTruthy();
      expect(readFileSync(path, 'utf8')).toBe(malformed);
    }
  });

  it('installs into a relocated per-bot HOME only when effectiveHome is a distinct absolute directory', () => {
    const terminal = createAntigravityAdapter('/bin/agy');
    expect(ensureEffectiveHomeGatewayEntry(terminal, undefined)).toBeUndefined();
    expect(ensureEffectiveHomeGatewayEntry(terminal, home)).toBeUndefined();
    expect(ensureEffectiveHomeGatewayEntry(terminal, realpathSync(home))).toBeUndefined();
    expect(ensureEffectiveHomeGatewayEntry(terminal, '~/not-expanded')).toBeUndefined();
    expect(ensureEffectiveHomeGatewayEntry(terminal, 'relative/home')).toBeUndefined();

    const symlinkHome = `${home}-symlink`;
    symlinkSync(home, symlinkHome);
    try {
      expect(ensureEffectiveHomeGatewayEntry(terminal, symlinkHome)).toBeUndefined();
    } finally {
      rmSync(symlinkHome, { force: true });
    }

    const perBotHome = join(home, 'bots', 'bot-a-home');
    const relocatedReport = ensureEffectiveHomeGatewayEntry(terminal, perBotHome);
    expect(relocatedReport?.state).toBe('installed');
    const relocatedConfig = join(perBotHome, '.gemini', 'config', 'mcp_config.json');
    expect(relocatedReport?.configPath).toBe(relocatedConfig);
    expect(JSON.parse(readFileSync(relocatedConfig, 'utf8')).mcpServers.botmux.command).toBe(process.env.BOTMUX_BIN_PATH);
    expect(ensureEffectiveHomeGatewayEntry(terminal, perBotHome)?.state).toBe('unchanged');
  });

  it('syncs a relocated Antigravity HOME in both directions after the last MCP plugin changes', () => {
    const terminal = createAntigravityAdapter('/bin/agy');
    const perBotHome = join(home, 'bots', 'bot-a-home');
    const relocatedConfig = join(perBotHome, '.gemini', 'config', 'mcp_config.json');
    expect(syncEffectiveHomeGatewayEntry(terminal, perBotHome)?.state).toBe('absent');
    expect(existsSync(relocatedConfig)).toBe(false);
    expect(existsSync(dirname(relocatedConfig))).toBe(false);

    expect(ensureEffectiveHomeGatewayEntry(terminal, perBotHome)?.state).toBe('installed');
    expect(syncEffectiveHomeGatewayEntry(terminal, perBotHome)?.state).toBe('removed');
    expect(JSON.parse(readFileSync(relocatedConfig, 'utf8')).mcpServers.botmux).toBeUndefined();

    const registryPath = join(home, '.botmux', 'plugins-registry.json');
    mkdirSync(dirname(registryPath), { recursive: true });
    writeFileSync(registryPath, JSON.stringify({
      schemaVersion: 1,
      plugins: {
        demo: {
          id: 'demo', packageName: '@botmux-ai/plugin-demo', version: '0.1.0',
          manifest: { schemaVersion: 1, id: 'demo' },
          contributions: { mcp: { name: 'demo', transport: 'stdio', privateRef: 'private/mcp.json' } },
        },
      },
    }));
    expect(syncEffectiveHomeGatewayEntry(terminal, perBotHome)?.state).toBe('installed');
    expect(JSON.parse(readFileSync(relocatedConfig, 'utf8')).mcpServers.botmux.command).toBe(process.env.BOTMUX_BIN_PATH);
  });

  it('uses the literal absolute HOME including trailing whitespace for relocated config', () => {
    const terminal = createAntigravityAdapter('/bin/agy');
    const literalHome = `${join(home, 'bots', 'bot-a-home')}  `;
    const report = ensureEffectiveHomeGatewayEntry(terminal, literalHome);
    const literalConfig = join(literalHome, '.gemini', 'config', 'mcp_config.json');
    const trimmedConfig = join(literalHome.trim(), '.gemini', 'config', 'mcp_config.json');

    expect(report?.state).toBe('installed');
    expect(report?.configPath).toBe(literalConfig);
    expect(JSON.parse(readFileSync(literalConfig, 'utf8')).mcpServers.botmux.command).toBe(process.env.BOTMUX_BIN_PATH);
    expect(existsSync(trimmedConfig)).toBe(false);
  });

  it.each([
    { transport: 'terminal', willReattachPersistent: false, runtimeEntryCount: 1, expected: true },
    { transport: 'acp', willReattachPersistent: false, runtimeEntryCount: 1, expected: true },
    { transport: 'terminal', willReattachPersistent: true, runtimeEntryCount: 1, expected: false },
    { transport: 'acp', willReattachPersistent: true, runtimeEntryCount: 1, expected: true },
    { transport: 'acp', willReattachPersistent: true, runtimeEntryCount: 0, expected: false },
    { transport: 'acp', willReattachPersistent: false, runtimeEntryCount: undefined, expected: false },
  ] as const)('ensures Antigravity config for transport=$transport reattach=$willReattachPersistent entries=$runtimeEntryCount', ({ expected, ...input }) => {
    expect(shouldEnsureAntigravityGatewayOnSpawn(input)).toBe(expected);
  });

  it('repairs default-HOME config before each plugin-enabled ACP turn only', () => {
    const terminal = createAntigravityAdapter('/bin/agy');
    const path = join(home, '.gemini', 'config', 'mcp_config.json');
    const entry = { command: '/bin/botmux', args: ['mcp', 'serve'], maxToolTimeoutMs: 600_000 };
    expect(ensureAntigravityGatewayForAcpTurn(terminal, home, {}, entry)).toBeUndefined();
    expect(existsSync(path)).toBe(false);

    const enabledEnv = { [MCP_GATEWAY_REQUIRED_ENV]: '1' };
    expect(ensureAntigravityGatewayForAcpTurn(terminal, home, enabledEnv, entry)?.state).toBe('installed');
    const disabled = JSON.parse(readFileSync(path, 'utf8'));
    disabled.mcpServers.botmux.disabled = true;
    writeFileSync(path, JSON.stringify(disabled));
    expect(ensureAntigravityGatewayForAcpTurn(terminal, home, enabledEnv, entry)?.state).toBe('installed');
    expect(JSON.parse(readFileSync(path, 'utf8')).mcpServers.botmux.disabled).toBe(false);
  });

  it('uses the spawn-frozen gateway entry when an ACP runner cannot read global config', () => {
    const terminal = createAntigravityAdapter('/bin/agy');
    const path = join(home, '.gemini', 'config', 'mcp_config.json');
    const env = {
      [MCP_GATEWAY_REQUIRED_ENV]: '1',
      [MCP_GATEWAY_INSTALL_ENTRY_ENV]: JSON.stringify({
        command: '/bin/frozen-botmux', args: ['mcp', 'serve'], maxToolTimeoutMs: 900_001,
      }),
    };
    expect(ensureAntigravityGatewayForAcpTurn(terminal, home, env)?.state).toBe('installed');
    const installed = JSON.parse(readFileSync(path, 'utf8')).mcpServers.botmux;
    expect(installed.command).toBe('/bin/frozen-botmux');
    expect(installed.timeoutSeconds).toBe(901);
  });

  it('installs one AtomCode gateway entry with exact timeout_ms and without forwarded env placeholders or trust bypass', () => {
    const path = join(home, '.atomcode', 'mcp.json');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({
      mcpServers: { keep: { command: '/bin/keep', args: ['--ok'], disabled: false } },
      customTopLevel: true,
    }));
    const adapter = createAtomcodeAdapter('/bin/atomcode');

    expect(ensureGatewayEntry(adapter, {
      command: join(home, '.botmux', 'bin', 'botmux'),
      args: ['mcp', 'serve'],
      maxToolTimeoutMs: 900_001,
    }).state).toBe('installed');
    expect(ensureGatewayEntry(adapter, {
      command: join(home, '.botmux', 'bin', 'botmux'),
      args: ['mcp', 'serve'],
      maxToolTimeoutMs: 900_001,
    }).state).toBe('unchanged');
    expect(inspectGatewayEntry(adapter).state).toBe('configured');

    const installed = JSON.parse(readFileSync(path, 'utf8'));
    expect(installed.customTopLevel).toBe(true);
    expect(installed.mcpServers.keep).toEqual({ command: '/bin/keep', args: ['--ok'], disabled: false });
    expect(installed.mcpServers.botmux).toEqual({
      args: ['mcp', 'serve'],
      command: join(home, '.botmux', 'bin', 'botmux'),
      disabled: false,
      env: {
        [MCP_GATEWAY_OWNER_ENV]: '1',
      },
      timeout_ms: 900_001,
    });
    expect(installed.mcpServers.botmux).not.toHaveProperty('trust');
    expect(installed.mcpServers.botmux).not.toHaveProperty('autoApprove');
    for (const key of MCP_GATEWAY_FORWARDED_ENV_KEYS) {
      expect(installed.mcpServers.botmux.env).not.toHaveProperty(key);
    }
  });

  it('initializes 0-byte AtomCode mcp.json, repairs disabled/unowned entries, and refuses comments or malformed JSON', () => {
    const adapter = createAtomcodeAdapter('/bin/atomcode');
    const path = join(home, '.atomcode', 'mcp.json');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '');

    expect(inspectGatewayEntry(adapter).state).toBe('absent');
    expect(ensureGatewayEntry(adapter).state).toBe('installed');
    expect(inspectGatewayEntry(adapter).state).toBe('configured');

    // Reordered keys do not trigger unnecessary rewrite.
    const reordered = `${JSON.stringify({
      mcpServers: {
        botmux: {
          timeout_ms: 600_000,
          env: { [MCP_GATEWAY_OWNER_ENV]: '1' },
          disabled: false,
          command: process.env.BOTMUX_BIN_PATH,
          args: ['mcp', 'serve'],
        },
        other: { command: '/bin/echo', args: ['hi'] },
      },
    }, null, 2)}\n`;
    writeFileSync(path, reordered);
    expect(inspectGatewayEntry(adapter).state).toBe('configured');
    expect(ensureGatewayEntry(adapter).state).toBe('unchanged');
    expect(readFileSync(path, 'utf8')).toBe(reordered);

    // Disabled entry reports absent and is repaired to disabled: false.
    writeFileSync(path, JSON.stringify({
      mcpServers: {
        botmux: {
          args: ['mcp', 'serve'],
          command: process.env.BOTMUX_BIN_PATH,
          disabled: true,
          env: { [MCP_GATEWAY_OWNER_ENV]: '1' },
          timeout_ms: 600_000,
        },
        other: { command: '/bin/echo', args: ['hi'] },
      },
    }));
    expect(inspectGatewayEntry(adapter).state).toBe('absent');
    expect(ensureGatewayEntry(adapter).state).toBe('installed');
    expect(inspectGatewayEntry(adapter).state).toBe('configured');
    expect(JSON.parse(readFileSync(path, 'utf8')).mcpServers.other.command).toBe('/bin/echo');

    // Unowned `botmux` server reports absent until claimed.
    writeFileSync(path, JSON.stringify({
      mcpServers: {
        botmux: { command: '/usr/local/bin/custom', args: ['serve'] },
      },
    }));
    expect(inspectGatewayEntry(adapter).state).toBe('absent');
    expect(ensureGatewayEntry(adapter).state).toBe('installed');
    expect(inspectGatewayEntry(adapter).state).toBe('configured');

    // JSONC comments, malformed JSON, and non-object mcpServers fail closed without overwriting.
    for (const malformed of ['// user comment\n{"mcpServers":{}}\n', '{broken', JSON.stringify({ mcpServers: [] })]) {
      writeFileSync(path, malformed);
      const inspectReport = inspectGatewayEntry(adapter);
      expect(inspectReport.state).toBe('adapter-required');
      expect(inspectReport.warning).toBeTruthy();
      const ensureReport = ensureGatewayEntry(adapter);
      expect(ensureReport.state).toBe('adapter-required');
      expect(ensureReport.warning).toBeTruthy();
      expect(readFileSync(path, 'utf8')).toBe(malformed);
    }
  });

  it('resolves AtomCode gateway config across ATOMCODE_HOME, relocated HOME, ~/ expansion, and rejects relative paths', () => {
    const adapter = createAtomcodeAdapter('/bin/atomcode');
    const customAtomHome = join(home, 'custom-atomcode');
    const relocatedHome = join(home, 'relocated-home');

    expect(ensureAtomcodeGatewayForEnv(adapter, { HOME: 'relative/home' })).toBeUndefined();
    expect(ensureAtomcodeGatewayForEnv(adapter, { HOME: '~/not-expanded' })).toBeUndefined();
    expect(ensureAtomcodeGatewayForEnv(adapter, { ATOMCODE_HOME: 'relative/atomcode' })).toBeUndefined();
    expect(ensureAtomcodeGatewayForEnv(adapter, { HOME: 'relative/home', ATOMCODE_HOME: '~' })).toBeUndefined();
    expect(ensureAtomcodeGatewayForEnv(adapter, { HOME: 'relative/home', ATOMCODE_HOME: '~/sub' })).toBeUndefined();
    expect(ensureAtomcodeGatewayForEnv(createAntigravityAdapter('/bin/agy'), { ATOMCODE_HOME: customAtomHome })).toBeUndefined();

    // Exact `ATOMCODE_HOME=~` expands against HOME (matching atomcodeDataDir).
    const tildeExactHome = join(home, 'tilde-exact-home');
    const tildeExactReport = ensureAtomcodeGatewayForEnv(adapter, { HOME: tildeExactHome, ATOMCODE_HOME: '~' });
    expect(tildeExactReport?.state).toBe('installed');
    expect(tildeExactReport?.configPath).toBe(join(tildeExactHome, 'mcp.json'));
    expect(existsSync(join(tildeExactHome, 'mcp.json'))).toBe(true);

    // Preserves significant trailing whitespace in non-blank HOME (matching native atomcode).
    const spaceHome = `${join(home, 'space-home')}  `;
    const spaceReport = ensureAtomcodeGatewayForEnv(adapter, { HOME: spaceHome });
    expect(spaceReport?.state).toBe('installed');
    expect(spaceReport?.configPath).toBe(join(spaceHome, '.atomcode', 'mcp.json'));
    expect(existsSync(join(spaceHome.trim(), '.atomcode', 'mcp.json'))).toBe(false);

    const customReport = ensureAtomcodeGatewayForEnv(adapter, { HOME: relocatedHome, ATOMCODE_HOME: customAtomHome });
    expect(customReport?.state).toBe('installed');
    expect(customReport?.configPath).toBe(join(customAtomHome, 'mcp.json'));
    expect(ensureAtomcodeGatewayForEnv(adapter, { HOME: relocatedHome, ATOMCODE_HOME: customAtomHome })?.state).toBe('unchanged');

    // Symlinked ancestor ($HOME) coordinates cleanly with the canonical target
    // while keeping leaf symlink checks intact.
    const linkedParent = join(home, 'linked-parent');
    symlinkSync(home, linkedParent);
    expect(ensureAtomcodeGatewayForEnv(adapter, { ATOMCODE_HOME: join(linkedParent, 'custom-atomcode') })?.state).toBe('unchanged');

    // Symlinked ATOMCODE_HOME leaf itself (live, dangling, or trailing slash) fails closed
    // without touching the victim directory or creating a lock file there.
    const victimAtomDir = join(home, 'victim-atomcode-dir');
    const victimMcpJson = join(victimAtomDir, 'mcp.json');
    mkdirSync(victimAtomDir, { recursive: true });
    writeFileSync(victimMcpJson, JSON.stringify({ secret: 'keep-intact' }));
    const linkedAtomHome = join(home, 'linked-atomcode');
    symlinkSync(victimAtomDir, linkedAtomHome);
    const linkedAdapter = { id: 'atomcode', mcpGateway: { configPath: join(linkedAtomHome, 'mcp.json'), format: 'atomcode-json' as const } };
    for (const report of [
      ensureAtomcodeGatewayForEnv(adapter, { ATOMCODE_HOME: linkedAtomHome }),
      ensureAtomcodeGatewayForEnv(adapter, { ATOMCODE_HOME: `${linkedAtomHome}/` }),
      ensureGatewayEntry(linkedAdapter),
      inspectGatewayEntry(linkedAdapter),
    ]) {
      expect(report?.state).toBe('adapter-required');
      expect(report?.warning).toBe('cli_mcp_json_unsafe_file');
    }
    expect(JSON.parse(readFileSync(victimMcpJson, 'utf8'))).toEqual({ secret: 'keep-intact' });
    expect(existsSync(`${victimMcpJson}.lock`)).toBe(false);

    const danglingAtomHome = join(home, 'dangling-atomcode');
    const danglingTarget = join(home, 'never-created-atomcode');
    symlinkSync(danglingTarget, danglingAtomHome);
    const danglingReport = ensureAtomcodeGatewayForEnv(adapter, { ATOMCODE_HOME: danglingAtomHome });
    expect(danglingReport?.state).toBe('adapter-required');
    expect(danglingReport?.warning).toBe('cli_mcp_json_unsafe_file');
    expect(existsSync(danglingTarget)).toBe(false);

    const tildeReport = ensureAtomcodeGatewayForEnv(adapter, { HOME: relocatedHome, ATOMCODE_HOME: '~/tilde-atom' });
    expect(tildeReport?.state).toBe('installed');
    expect(tildeReport?.configPath).toBe(join(relocatedHome, 'tilde-atom', 'mcp.json'));

    const homeReport = ensureAtomcodeGatewayForEnv(adapter, { HOME: relocatedHome });
    expect(homeReport?.state).toBe('installed');
    expect(homeReport?.configPath).toBe(join(relocatedHome, '.atomcode', 'mcp.json'));
  });

  it('ensures AtomCode gateway for ACP sessions only when REQUIRED=1 and validates frozen/default entries', () => {
    const adapter = createAtomcodeAdapter('/bin/atomcode');
    const customAtomHome = join(home, 'acp-atomcode');
    const path = join(customAtomHome, 'mcp.json');

    expect(ensureAtomcodeGatewayForAcpSession(adapter, { ATOMCODE_HOME: customAtomHome })).toBeUndefined();
    expect(existsSync(path)).toBe(false);

    const enabledEnv = {
      ATOMCODE_HOME: customAtomHome,
      [MCP_GATEWAY_REQUIRED_ENV]: '1',
      [MCP_GATEWAY_INSTALL_ENTRY_ENV]: JSON.stringify({
        command: '/bin/frozen-botmux',
        args: ['mcp', 'serve'],
        maxToolTimeoutMs: 750_000,
      }),
    };
    expect(ensureAtomcodeGatewayForAcpSession(adapter, enabledEnv)?.state).toBe('installed');
    expect(ensureAtomcodeGatewayForAcpSession(adapter, enabledEnv)?.state).toBe('unchanged');
    const installed = JSON.parse(readFileSync(path, 'utf8')).mcpServers.botmux;
    expect(installed.command).toBe('/bin/frozen-botmux');
    expect(installed.timeout_ms).toBe(750_000);
    expect(installed.disabled).toBe(false);

    // Invalid/relative/corrupt frozen entries fall back to defaultGatewayEntry().
    for (const badEntry of ['{broken', JSON.stringify({ command: 'relative/bin', args: ['mcp', 'serve'] }), JSON.stringify({ command: '   ', args: ['mcp', 'serve'] }), JSON.stringify({ command: '/bin/ok', args: [] })]) {
      const fallbackEnv = {
        ATOMCODE_HOME: customAtomHome,
        [MCP_GATEWAY_REQUIRED_ENV]: '1',
        [MCP_GATEWAY_INSTALL_ENTRY_ENV]: badEntry,
      };
      expect(ensureAtomcodeGatewayForAcpSession(adapter, fallbackEnv)?.state).toBe('installed');
      expect(JSON.parse(readFileSync(path, 'utf8')).mcpServers.botmux.command).toBe(defaultGatewayEntry().command);
      expect(ensureAtomcodeGatewayForAcpSession(adapter, enabledEnv)?.state).toBe('installed');
    }

    // Blank BOTMUX_BIN_PATH falls back to canonicalized ~/.botmux/bin/botmux; explicit BOTMUX_BIN_PATH retains its named entry.
    const realBin = join(home, 'real-botmux');
    const linkBin = join(home, 'link-botmux');
    writeFileSync(realBin, '#!/bin/sh\n', { mode: 0o755 });
    symlinkSync(realBin, linkBin);
    vi.stubEnv('BOTMUX_BIN_PATH', '   ');
    expect(defaultGatewayEntry().command).toBe(join(realpathSync(home), '.botmux', 'bin', 'botmux'));
    vi.stubEnv('BOTMUX_BIN_PATH', linkBin);
    expect(defaultGatewayEntry().command).toBe(linkBin);
    vi.stubEnv('BOTMUX_BIN_PATH', relative(process.cwd(), linkBin));
    expect(defaultGatewayEntry().command).toBe(linkBin);
    vi.stubEnv('BOTMUX_BIN_PATH', join(home, '.botmux', 'bin', 'botmux'));

    // Repair if disabled externally between idle ACP spawns.
    writeFileSync(path, JSON.stringify({
      mcpServers: { botmux: { ...installed, disabled: true } },
    }));
    expect(ensureAtomcodeGatewayForAcpSession(adapter, enabledEnv)?.state).toBe('installed');
    expect(JSON.parse(readFileSync(path, 'utf8')).mcpServers.botmux.disabled).toBe(false);

    // Fast unchanged pre-check succeeds on a read-only directory, whereas missing/needs-repair fails closed cleanly.
    if (process.getuid?.() !== 0) {
      chmodSync(customAtomHome, 0o555);
      try {
        expect(ensureAtomcodeGatewayForAcpSession(adapter, enabledEnv)?.state).toBe('unchanged');
        const needsWriteEnv = {
          ...enabledEnv,
          [MCP_GATEWAY_INSTALL_ENTRY_ENV]: JSON.stringify({
            command: '/bin/other-botmux',
            args: ['mcp', 'serve'],
            maxToolTimeoutMs: 750_000,
          }),
        };
        const roReport = ensureAtomcodeGatewayForAcpSession(adapter, needsWriteEnv);
        expect(roReport?.state).toBe('adapter-required');
        expect(roReport?.warning).toBeTruthy();
      } finally {
        chmodSync(customAtomHome, 0o755);
      }
    }
  });

  it('refuses symlinks, dangling symlinks, FIFOs, /dev/zero, oversized files, and never leaks file snippets in JSON parse warnings', () => {
    const adapter = createAtomcodeAdapter('/bin/atomcode');
    const dir = join(home, '.atomcode');
    const path = join(dir, 'mcp.json');
    mkdirSync(dir, { recursive: true });

    // 1. Live symlink to a host JSON file must NOT be followed, read, or overwritten.
    const hostTarget = join(home, 'host-secret.json');
    const originalHost = JSON.stringify({ secret: 'TOP_SECRET_VALUE' });
    writeFileSync(hostTarget, originalHost);
    symlinkSync(hostTarget, path);
    expect(inspectGatewayEntry(adapter)).toMatchObject({ state: 'adapter-required', warning: 'cli_mcp_json_unsafe_file' });
    expect(ensureGatewayEntry(adapter)).toMatchObject({ state: 'adapter-required', warning: 'cli_mcp_json_unsafe_file' });
    expect(readFileSync(hostTarget, 'utf8')).toBe(originalHost);
    expect(lstatSync(path).isSymbolicLink()).toBe(true);
    rmSync(path, { force: true });

    // 2. Dangling symlink must fail closed and NOT be replaced with a regular file.
    symlinkSync(join(home, 'nonexistent-target.json'), path);
    expect(inspectGatewayEntry(adapter)).toMatchObject({ state: 'adapter-required', warning: 'cli_mcp_json_unsafe_file' });
    expect(ensureGatewayEntry(adapter)).toMatchObject({ state: 'adapter-required', warning: 'cli_mcp_json_unsafe_file' });
    expect(lstatSync(path).isSymbolicLink()).toBe(true);
    rmSync(path, { force: true });

    // 3. Symlink to /dev/zero must fail closed immediately without OOM.
    if (existsSync('/dev/zero')) {
      symlinkSync('/dev/zero', path);
      expect(inspectGatewayEntry(adapter)).toMatchObject({ state: 'adapter-required', warning: 'cli_mcp_json_unsafe_file' });
      expect(ensureGatewayEntry(adapter)).toMatchObject({ state: 'adapter-required', warning: 'cli_mcp_json_unsafe_file' });
      rmSync(path, { force: true });
    }

    // 4. FIFO must fail closed immediately without blocking the host event loop.
    if (process.platform === 'linux') {
      execFileSync('mkfifo', [path]);
      expect(inspectGatewayEntry(adapter)).toMatchObject({ state: 'adapter-required', warning: 'cli_mcp_json_unsafe_file' });
      expect(ensureGatewayEntry(adapter)).toMatchObject({ state: 'adapter-required', warning: 'cli_mcp_json_unsafe_file' });
      rmSync(path, { force: true });
    }

    // 5. Oversized regular file (> 1 MiB) fails closed.
    writeFileSync(path, `{"mcpServers":{},"pad":"${'a'.repeat(1024 * 1024 + 16)}"}`);
    expect(inspectGatewayEntry(adapter)).toMatchObject({ state: 'adapter-required', warning: 'cli_mcp_json_unsafe_file' });
    expect(ensureGatewayEntry(adapter)).toMatchObject({ state: 'adapter-required', warning: 'cli_mcp_json_unsafe_file' });

    // 6. Invalid JSON must NOT leak raw file content prefix into report.warning.
    writeFileSync(path, 'SUPER_SECRET_RAW_TOKEN_12345');
    const badInspect = inspectGatewayEntry(adapter);
    const badEnsure = ensureGatewayEntry(adapter);
    expect(badInspect).toMatchObject({ state: 'adapter-required', warning: 'invalid_cli_mcp_json_config' });
    expect(badEnsure).toMatchObject({ state: 'adapter-required', warning: 'invalid_cli_mcp_json_config' });
    expect(badInspect.warning).not.toContain('SUPER_SECRET');
    expect(badEnsure.warning).not.toContain('SUPER_SECRET');
  });

  it('detects registered MCP plugins and fails open on corrupt registry', () => {
    // No registry file -> no MCP plugins registered
    expect(hasRegisteredPluginMcpServers()).toBe(false);

    const registryPath = join(home, '.botmux', 'plugins-registry.json');
    mkdirSync(dirname(registryPath), { recursive: true });

    // Skill-only plugin (no contributions.mcp) -> false
    writeFileSync(registryPath, JSON.stringify({
      schemaVersion: 1,
      plugins: {
        'skill-only': {
          id: 'skill-only',
          packageName: '@botmux-ai/plugin-skill-only',
          version: '0.1.0',
          source: { type: 'local', spec: '.' },
          manifest: { schemaVersion: 1, id: 'skill-only' },
          contributions: { skills: [{ name: 's1', path: 'skills/s1' }] },
          installedAt: '2026-07-12T00:00:00.000Z',
          updatedAt: '2026-07-12T00:00:00.000Z',
        },
      },
    }));
    expect(hasRegisteredPluginMcpServers()).toBe(false);

    // Plugin with valid public contributions.mcp -> true
    writeFileSync(registryPath, JSON.stringify({
      schemaVersion: 1,
      plugins: {
        'with-mcp': {
          id: 'with-mcp',
          packageName: '@botmux-ai/plugin-with-mcp',
          version: '0.1.0',
          source: { type: 'local', spec: '.' },
          manifest: { schemaVersion: 1, id: 'with-mcp' },
          contributions: {
            mcp: { name: 'with-mcp', transport: 'stdio', privateRef: 'private/mcp.json' },
          },
          installedAt: '2026-07-12T00:00:00.000Z',
          updatedAt: '2026-07-12T00:00:00.000Z',
        },
      },
    }));
    expect(hasRegisteredPluginMcpServers()).toBe(true);

    // Corrupt registry -> fail-open (true) so existing gateways are not stripped
    writeFileSync(registryPath, '{not valid json');
    expect(hasRegisteredPluginMcpServers()).toBe(true);
  });

  it('syncGatewayEntry skips/removes Codex gateway when no MCP plugins exist, preserves user-owned botmux, and installs when one is registered', () => {
    const path = join(home, '.codex', 'config.toml');
    const adapter = { id: 'codex', mcpGateway: { format: 'codex-toml' as const, configPath: path } };

    // Unsupported adapter short-circuits immediately
    expect(syncGatewayEntry({ id: 'opencode', mcpGateway: undefined }).state).toBe('adapter-required');

    // No MCP plugins and no config file -> absent, does not create file
    expect(syncGatewayEntry(adapter).state).toBe('absent');
    expect(existsSync(path)).toBe(false);

    // Handwritten user [mcp_servers.botmux] without Botmux markers/args must NOT be deleted
    mkdirSync(dirname(path), { recursive: true });
    const handwritten = '[mcp_servers.botmux]\ncommand = "/usr/local/bin/my-custom-tool"\nargs = ["--serve"]\n';
    writeFileSync(path, handwritten);
    expect(syncGatewayEntry(adapter).state).toBe('absent');
    expect(readFileSync(path, 'utf8')).toBe(handwritten);

    // Seed a config containing user server + stale Botmux gateway (even if markers were stripped by TraeX/CoCo)
    writeFileSync(path, [
      '[mcp_servers.keep]',
      'command = "keep"',
      '',
      '[mcp_servers.botmux]',
      `command = ${JSON.stringify(join(home, '.botmux', 'bin', 'botmux'))}`,
      'args = ["mcp", "serve"]',
      '',
    ].join('\n'));

    // With no MCP plugins, syncGatewayEntry removes the Botmux gateway but preserves user servers
    expect(syncGatewayEntry(adapter).state).toBe('removed');
    const afterRemove = readFileSync(path, 'utf8');
    expect(afterRemove).toContain('[mcp_servers.keep]');
    expect(afterRemove).not.toContain('[mcp_servers.botmux]');
    expect(afterRemove).not.toContain('botmux mcp gateway');
    expect(syncGatewayEntry(adapter).state).toBe('absent');

    // Register a valid MCP plugin -> syncGatewayEntry installs the gateway back
    const registryPath = join(home, '.botmux', 'plugins-registry.json');
    mkdirSync(dirname(registryPath), { recursive: true });
    writeFileSync(registryPath, JSON.stringify({
      schemaVersion: 1,
      plugins: {
        demo: {
          id: 'demo',
          packageName: '@botmux-ai/plugin-demo',
          version: '0.1.0',
          source: { type: 'local', spec: '.' },
          manifest: { schemaVersion: 1, id: 'demo' },
          contributions: { mcp: { name: 'demo', transport: 'stdio', privateRef: 'private/mcp.json' } },
          installedAt: '2026-07-12T00:00:00.000Z',
          updatedAt: '2026-07-12T00:00:00.000Z',
        },
      },
    }));
    expect(syncGatewayEntry(adapter).state).toBe('installed');
    expect(readFileSync(path, 'utf8')).toContain('[mcp_servers.botmux]');
    expect(readFileSync(path, 'utf8')).toContain('[mcp_servers.keep]');
  });

  it('only treats exact botmux executables or the gateway socket env_vars as owned Codex entries', () => {
    const path = join(home, '.codex', 'config.toml');
    mkdirSync(dirname(path), { recursive: true });
    const adapter = { id: 'codex', mcpGateway: { format: 'codex-toml' as const, configPath: path } };

    // Botmux-like substrings in a user executable are not ownership evidence.
    for (const command of ['/usr/local/bin/notbotmux', '/usr/local/bin/botmux-lite', 'botmux2']) {
      writeFileSync(path, [
        '[mcp_servers.botmux]',
        `command = ${JSON.stringify(command)}`,
        'args = ["mcp", "serve"]',
        '',
        '[mcp_servers.keep]',
        'command = "keep"',
        '',
      ].join('\n'));
      expect(syncGatewayEntry(adapter).state, command).toBe('absent');
      const text = readFileSync(path, 'utf8');
      expect(text, command).toContain(`command = ${JSON.stringify(command)}`);
      expect(text).toContain('[mcp_servers.keep]');
    }

    // The botmux-forwarded socket variable is Botmux-specific evidence even if
    // the executable name was replaced by a user path.
    writeFileSync(path, [
      '[mcp_servers.botmux]',
      'command = "/usr/local/bin/notbotmux"',
      'args = ["mcp", "serve"]',
      'env_vars = ["BOTMUX_MCP_GATEWAY_SOCKET"]',
      '',
    ].join('\n'));
    expect(removeGatewayEntry(adapter).state).toBe('removed');
    expect(readFileSync(path, 'utf8')).not.toContain('[mcp_servers.botmux]');
  });

  it('resolveSharedHomeGatewayEntry keeps bare PATH commands and rewrites relative paths via the resolver', () => {
    const baseEnv = {
      ...process.env,
      HOME: home,
      BOTMUX_WRAPPER_BIN: '',
      BOTMUX_CORE_ONLY: '',
    } as NodeJS.ProcessEnv;

    // Bare command names are PATH-resolved by the CLI; never rewrite them to a
    // wrapper path that may not exist (issue: BOTMUX_BIN_PATH=botmux ENOENT).
    expect(resolveSharedHomeGatewayEntry({ ...baseEnv, BOTMUX_BIN_PATH: 'botmux' }).command).toBe('botmux');

    // Absolute paths are preserved as-is.
    const absolute = join(home, 'custom', 'botmux');
    expect(resolveSharedHomeGatewayEntry({ ...baseEnv, BOTMUX_BIN_PATH: absolute }).command).toBe(absolute);

    // Separator-bearing relative paths must not be resolved against the worker
    // cwd; they point at the single wrapper resolver directory.
    const relative = resolveSharedHomeGatewayEntry({ ...baseEnv, BOTMUX_BIN_PATH: join('dist', 'cli.js') });
    const expectedDir = resolveBotmuxWrapperBinDir(baseEnv);
    expect(isAbsolute(relative.command)).toBe(true);
    expect(relative.command).toBe(join(expectedDir, 'botmux'));
    expect(relative.args).toEqual(['mcp', 'serve']);
  });

  it('removeGatewayEntry removes Botmux-owned JSON entries and preserves user servers across JSON formats', () => {
    const cases: Array<{ id: string; format: 'claude-json' | 'antigravity-json' | 'qoder-json' | 'onlyloops-json'; file: string }> = [
      { id: 'claude-code', format: 'claude-json', file: join(home, '.claude.json') },
      { id: 'antigravity', format: 'antigravity-json', file: join(home, '.gemini', 'antigravity', 'mcp_config.json') },
      { id: 'qoder', format: 'qoder-json', file: join(home, '.qoder', 'settings.json') },
      { id: 'onlyloops', format: 'onlyloops-json', file: join(home, '.onlyloops', 'mcp.json') },
    ];

    for (const c of cases) {
      const adapter = { id: c.id, mcpGateway: { format: c.format, configPath: c.file } };

      // Missing file -> absent without creating anything
      expect(removeGatewayEntry(adapter).state).toBe('absent');
      expect(existsSync(c.file)).toBe(false);

      // User-owned server named `botmux` (no BOTMUX_MCP_GATEWAY_OWNER) must NOT be removed
      mkdirSync(dirname(c.file), { recursive: true });
      const userOwned = JSON.stringify({
        mcpServers: {
          botmux: { command: '/usr/local/bin/my-custom-botmux', args: [] },
          keep: { command: 'keep' },
        },
      }, null, 2);
      writeFileSync(c.file, userOwned);
      expect(removeGatewayEntry(adapter).state).toBe('absent');
      expect(readFileSync(c.file, 'utf8')).toBe(userOwned);

      // Botmux-owned gateway entry -> removed while preserving `keep`
      expect(ensureGatewayEntry(adapter).state).toBe('installed');
      expect(inspectGatewayEntry(adapter).state).toBe('configured');
      expect(removeGatewayEntry(adapter).state).toBe('removed');
      expect(inspectGatewayEntry(adapter).state).toBe('absent');
      const parsed = JSON.parse(readFileSync(c.file, 'utf8')) as { mcpServers: Record<string, unknown> };
      expect(parsed.mcpServers.botmux).toBeUndefined();
      expect(parsed.mcpServers.keep).toEqual({ command: 'keep' });
      expect(removeGatewayEntry(adapter).state).toBe('absent');
    }

    // AtomCode commits require Linux procfs directory-fd anchoring
    const atomcodeFile = join(home, '.atomcode', 'mcp.json');
    const atomcodeAdapter = { id: 'atomcode', mcpGateway: { format: 'atomcode-json' as const, configPath: atomcodeFile } };
    expect(removeGatewayEntry(atomcodeAdapter).state).toBe('absent');
    if (process.platform === 'linux') {
      expect(ensureGatewayEntry(atomcodeAdapter).state).toBe('installed');
      expect(removeGatewayEntry(atomcodeAdapter).state).toBe('removed');
      expect(removeGatewayEntry(atomcodeAdapter).state).toBe('absent');
    }
  });

  it('keeps session-flag Claude adapters out of global JSON state during sync and removal (#5916)', () => {
    const statePath = join(home, '.claude.json');
    const adapter = {
      id: 'claude-code',
      mcpGateway: { format: 'claude-json' as const, delivery: 'session-flag' as const, configPath: statePath },
    };

    // Never creates or removes the global state file, whether or not an MCP
    // plugin is registered; managed sessions inject the gateway via --mcp-config.
    expect(syncGatewayEntry(adapter).state).toBe('configured');
    expect(syncGatewayEntry(adapter, { required: true }).state).toBe('configured');
    expect(removeGatewayEntry(adapter).state).toBe('configured');
    expect(inspectGatewayEntry(adapter).state).toBe('configured');
    expect(existsSync(statePath)).toBe(false);

    mkdirSync(dirname(statePath), { recursive: true });
    const existing = JSON.stringify({ mcpServers: { keep: { command: 'keep' } }, theme: 'dark' }, null, 2);
    writeFileSync(statePath, existing);
    expect(syncGatewayEntry(adapter).state).toBe('configured');
    expect(removeGatewayEntry(adapter).state).toBe('configured');
    expect(readFileSync(statePath, 'utf8')).toBe(existing);
  });

  // 源码结构护栏(K1)：编译态入口把 `mcp serve` 直连叶子模块以跳过 cli.js 整张模块图；
  // 行为用例在直连臂被禁用时会经 cli.ts 回退得到相同结果，只能核对入口分支位于回退之前并保留 Riff 排除条件。
  it('standalone-entry routes `botmux mcp serve` directly to the leaf gateway ahead of cli.js, excluding Riff host tools', () => {
    const entrySrc = readFileSync(join(process.cwd(), 'src', 'standalone-entry.ts'), 'utf8');
    const armMatch = entrySrc.match(/\} else if \(\s*process\.argv\[2\] === 'mcp'[\s\S]*?\) \{/);
    expect(armMatch, 'standalone-entry must declare a direct mcp serve else-if arm').not.toBeNull();
    const armHeader = armMatch![0];
    expect(armHeader).toContain("process.argv[3] === 'serve'");
    expect(armHeader).toContain('process.argv.length === 4');
    expect(armHeader).toContain("process.env.BOTMUX_RIFF_HOST_TOOLS !== '1'");

    const armAt = armMatch!.index!;
    const armEndRel = entrySrc.slice(armAt + armHeader.length).search(/\n\}\s*else\b/);
    const armBody = entrySrc.slice(armAt, armEndRel === -1 ? entrySrc.length : armAt + armHeader.length + armEndRel);
    expect(armBody).toContain("import('./core/data-dir.js')");
    expect(armBody).toContain('resolveBotmuxDataDir()');
    expect(armBody).toContain("import('./core/plugins/mcp/gateway.js')");
    expect(armBody).toContain('runMcpGateway()');
    expect(armBody).not.toContain('./cli.js');
    expect(entrySrc.indexOf("await import('./cli.js')")).toBeGreaterThan(armAt);
  });

});
