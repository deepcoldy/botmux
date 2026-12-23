import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cliConfigDirEnvKey, cliSupportsConfigDir, normalizeCliConfigDir, resolveSessionCliConfigDir } from '../src/core/cli-config-dir.js';
import { createClaudeCodeAdapter } from '../src/adapters/cli/claude-code.js';
import { createCliAdapterSync } from '../src/adapters/cli/registry.js';
import { parseBotConfigsFromText } from '../src/bot-registry.js';

describe('normalizeCliConfigDir', () => {
  it('treats missing / blank as unset and trims a trailing slash', () => {
    expect(normalizeCliConfigDir(undefined)).toBeUndefined();
    expect(normalizeCliConfigDir(null)).toBeUndefined();
    expect(normalizeCliConfigDir('   ')).toBeUndefined();
    expect(normalizeCliConfigDir(' ~/.claude-api/ ')).toBe('~/.claude-api');
    expect(normalizeCliConfigDir('/opt/claude-profile')).toBe('/opt/claude-profile');
    expect(normalizeCliConfigDir('~')).toBe('~');
  });

  it('rejects values that cannot name a profile dir', () => {
    expect(() => normalizeCliConfigDir('relative/dir')).toThrow(/absolute path or start with ~\//);
    expect(() => normalizeCliConfigDir('~other/dir')).toThrow();
    expect(() => normalizeCliConfigDir(42)).toThrow(/string/);
    expect(() => normalizeCliConfigDir('/a\0b')).toThrow(/NUL/);
  });

  it('supports Claude Code and Codex without enabling unrelated CLIs', () => {
    expect(cliSupportsConfigDir('claude-code')).toBe(true);
    expect(cliSupportsConfigDir('codex')).toBe(true);
    expect(cliConfigDirEnvKey('codex')).toBe('CODEX_HOME');
    expect(cliSupportsConfigDir('relay')).toBe(false);
    expect(cliConfigDirEnvKey('claude-code')).toBe('CLAUDE_CONFIG_DIR');
  });
});

describe('Claude Code adapter with a config profile', () => {
  const profile = join(homedir(), '.claude-api');

  it('moves every data-root-derived path into the profile', () => {
    const adapter = createClaudeCodeAdapter(undefined, '~/.claude-api');
    expect(adapter.claudeDataDir).toBe(profile);
    expect(adapter.claudeStateJsonPath).toBe(join(profile, '.claude.json'));
    expect(adapter.spawnEnv).toEqual({ CLAUDE_CONFIG_DIR: profile });
    expect(adapter.hookInstall?.configPath).toBe(join(profile, 'settings.json'));
    expect(adapter.mcpGateway?.configPath).toBe(join(profile, '.claude.json'));
    expect(adapter.authPaths).toEqual([join(profile, '.credentials.json')]);
  });

  it('prints a resume command that reopens the same profile', () => {
    const adapter = createClaudeCodeAdapter(undefined, '~/.claude-api');
    expect(adapter.buildResumeCommand?.({ sessionId: 's1', cliSessionId: 'abc' } as any))
      .toBe(`CLAUDE_CONFIG_DIR='${profile}' claude --resume abc`);
  });

  it('leaves the default adapter byte-for-byte unchanged', () => {
    const adapter = createClaudeCodeAdapter();
    expect(adapter.claudeDataDir).toBe(join(homedir(), '.claude'));
    expect(adapter.claudeStateJsonPath).toBe(join(homedir(), '.claude.json'));
    expect(adapter.spawnEnv).toBeUndefined();
    expect(adapter.buildResumeCommand?.({ sessionId: 's1', cliSessionId: 'abc' } as any)).toBe('claude --resume abc');
  });

  it('is applied by the registry only for CLIs that support it', () => {
    expect(createCliAdapterSync('claude-code', undefined, { configDir: '~/.claude-api' }).claudeDataDir).toBe(profile);
    expect(createCliAdapterSync('claude-code', undefined, { configDir: '' }).claudeDataDir).toBe(join(homedir(), '.claude'));
    const relay = createCliAdapterSync('relay', undefined, { configDir: '~/.claude-api' });
    expect(relay.spawnEnv?.CLAUDE_CONFIG_DIR).not.toBe(profile);
  });
});

describe('bots.json cliConfigDir', () => {
  const entry = (extra: Record<string, unknown>) => JSON.stringify([{
    larkAppId: 'cli_profile_bot',
    larkAppSecret: 'secret',
    allowedUsers: ['tester@example.com'],
    ...extra,
  }]);

  it('keeps a valid profile for claude-code', () => {
    const [bot] = parseBotConfigsFromText(entry({ cliId: 'claude-code', cliConfigDir: '~/.claude-api/' }));
    expect(bot!.cliConfigDir).toBe('~/.claude-api');
  });

  it('drops it for a CLI without profile support, like other CLI-specific fields', () => {
    const [bot] = parseBotConfigsFromText(entry({ cliId: 'relay', cliConfigDir: '~/.claude-api' }));
    expect(bot!.cliConfigDir).toBeUndefined();
  });

  it('fails closed on a malformed value instead of silently using ~/.claude', () => {
    expect(() => parseBotConfigsFromText(entry({ cliId: 'claude-code', cliConfigDir: 'relative' })))
      .toThrow(/Bot config \[0\]: cliConfigDir must be an absolute path/);
  });
});

describe('resolveSessionCliConfigDir (daemon auxiliary entries)', () => {
  it('prefers the frozen session dir over the live Bot config', () => {
    expect(resolveSessionCliConfigDir({
      cliId: 'codex', agentFrozen: true, sessionCliConfigDir: '/frozen-a', botCliConfigDir: '/bot-b',
    })).toBe('/frozen-a');
  });

  it('falls back to a frozen Codex profile home before the Bot config dir', () => {
    expect(resolveSessionCliConfigDir({
      cliId: 'codex', codexProfileHome: '/profile-home', botCliConfigDir: '/bot-home',
    })).toBe('/profile-home');
    expect(resolveSessionCliConfigDir({
      cliId: 'claude-code', codexProfileHome: '/profile-home', botCliConfigDir: '/bot-home',
    })).toBe('/bot-home');
  });

  it('inherits the live Bot dir only for a never-frozen ordinary session', () => {
    expect(resolveSessionCliConfigDir({ cliId: 'codex', botCliConfigDir: '/bot-a' })).toBe('/bot-a');
    expect(resolveSessionCliConfigDir({ cliId: 'codex', agentFrozen: false, botCliConfigDir: '/bot-a' })).toBe('/bot-a');
  });

  it('keeps the CLI default for a frozen default-home session after the Bot gains a dir', () => {
    // R3 blocker: a session that froze with no explicit dir froze the DEFAULT
    // home; a later Bot cliConfigDir must not redirect slash discovery/local open.
    expect(resolveSessionCliConfigDir({
      cliId: 'codex', agentFrozen: true, botCliConfigDir: '/new-bot-home',
    })).toBeUndefined();
    // A frozen explicit dir still wins.
    expect(resolveSessionCliConfigDir({
      cliId: 'codex', agentFrozen: true, sessionCliConfigDir: '/old-home', botCliConfigDir: '/new-bot-home',
    })).toBe('/old-home');
  });

  it('uses an Entry-Agent snapshot own cliConfigDir as the frozen authority', () => {
    expect(resolveSessionCliConfigDir({
      cliId: 'codex',
      botCliConfigDir: '/bot-home',
      cliLaunchSnapshot: { cliConfigDir: '/entry-agent-home' },
    })).toBe('/entry-agent-home');
    // Snapshot dir outranks a session field in the auxiliary resolution.
    expect(resolveSessionCliConfigDir({
      cliId: 'codex',
      sessionCliConfigDir: '/session-home',
      cliLaunchSnapshot: { cliConfigDir: '/entry-agent-home' },
    })).toBe('/entry-agent-home');
  });

  it('treats an explicit snapshot null as no config dir and never inherits the Bot dir', () => {
    expect(resolveSessionCliConfigDir({
      cliId: 'codex',
      botCliConfigDir: '/bot-home',
      cliLaunchSnapshot: { cliConfigDir: null },
    })).toBeUndefined();
  });

  it('does not back-fill the Bot dir for a historical /cli snapshot without cliConfigDir', () => {
    expect(resolveSessionCliConfigDir({
      cliId: 'codex',
      agentFrozen: true,
      botCliConfigDir: '/bot-home',
      cliLaunchSnapshot: {},
    })).toBeUndefined();
    // The session's own frozen dir still applies for a historical snapshot.
    expect(resolveSessionCliConfigDir({
      cliId: 'codex',
      sessionCliConfigDir: '/session-home',
      cliLaunchSnapshot: {},
    })).toBe('/session-home');
  });

  it('prefers the bound Codex home over frozen/profile/Bot directories', () => {
    expect(resolveSessionCliConfigDir({
      cliId: 'codex',
      agentFrozen: true,
      sessionCliConfigDir: '/frozen-a',
      codexProfileHome: '/profile-a',
      botCliConfigDir: '/bot-a',
      cliInstanceBinding: { codexHome: "/pool home' with quote" },
    })).toBe("/pool home' with quote");
  });

  it('keeps the bound Codex home authoritative over a /cli launch snapshot', () => {
    // Worker spawn applies the adapter's snapshot-derived CODEX_HOME first and
    // then applyCodexInstanceEnv overrides it with the binding home, so the
    // auxiliary resume entries must resolve the same way.
    expect(resolveSessionCliConfigDir({
      cliId: 'codex',
      agentFrozen: true,
      cliLaunchSnapshot: { cliConfigDir: '/snapshot-dir' },
      cliInstanceBinding: { codexHome: '/pool-home' },
    })).toBe('/pool-home');
    // An explicit snapshot null means "CLI default" for a plain /cli choice,
    // but a pooled account binding still pins the account home.
    expect(resolveSessionCliConfigDir({
      cliId: 'codex',
      agentFrozen: true,
      cliLaunchSnapshot: { cliConfigDir: null },
      cliInstanceBinding: { codexHome: '/pool-home' },
    })).toBe('/pool-home');
  });

  it('does not let a synthesized legacy binding override the frozen custom home', () => {
    // legacyCodexInstanceBinding backfills source:'legacy' from the bot's
    // default home without reading the session's real frozen cliConfigDir.
    // A migrated custom-home session must keep its frozen dir so the resume
    // command still finds the home that owns its history.
    expect(resolveSessionCliConfigDir({
      cliId: 'codex',
      agentFrozen: true,
      sessionCliConfigDir: '/frozen-custom-home',
      cliInstanceBinding: { version: 1, source: 'legacy', instanceId: null, cliId: 'codex', codexHome: '/default-codex', authMode: 'global' },
    })).toBe('/frozen-custom-home');
    // The frozen Codex profile home keeps its historical precedence too.
    expect(resolveSessionCliConfigDir({
      cliId: 'codex',
      agentFrozen: true,
      codexProfileHome: '/profile-home',
      cliInstanceBinding: { version: 1, source: 'legacy', instanceId: null, cliId: 'codex', codexHome: '/default-codex', authMode: 'global' },
    })).toBe('/profile-home');
  });

  it('keeps the historical fallback for a legacy binding without a frozen dir', () => {
    // No frozen/profile dir: the pre-change resolver returned undefined (the
    // binding blocks the Bot-dir fallback); legacy stays on that path rather
    // than introducing a new top-priority home here.
    expect(resolveSessionCliConfigDir({
      cliId: 'codex',
      agentFrozen: true,
      cliInstanceBinding: { version: 1, source: 'legacy', instanceId: null, cliId: 'codex', codexHome: '/bot-home/codex', authMode: 'isolated' },
    })).toBeUndefined();
  });

  it('does not use a non-Codex binding as a config directory', () => {
    expect(resolveSessionCliConfigDir({
      cliId: 'claude-code',
      sessionCliConfigDir: '/frozen-a',
      cliInstanceBinding: { codexHome: '/pool' },
    })).toBe('/frozen-a');
  });

  it('does not inherit the Bot dir for instance bindings without a usable home', () => {
    expect(resolveSessionCliConfigDir({
      cliId: 'codex', botCliConfigDir: '/bot-a', cliInstanceBinding: {},
    })).toBeUndefined();
    expect(resolveSessionCliConfigDir({
      cliId: 'codex', sessionCliConfigDir: '/frozen', botCliConfigDir: '/bot-a', adoptedFrom: { pid: 1 },
    })).toBeUndefined();
  });

  it('returns undefined for CLIs that do not honor cliConfigDir', () => {
    expect(resolveSessionCliConfigDir({ cliId: 'relay', sessionCliConfigDir: '/x', botCliConfigDir: '/y' })).toBeUndefined();
    expect(resolveSessionCliConfigDir({ cliId: undefined, botCliConfigDir: '/y' })).toBeUndefined();
  });
});
