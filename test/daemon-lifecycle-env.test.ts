import { describe, expect, it } from 'vitest';
import { DAEMON_ENV_KEYS, resolveDaemonEnv } from '../src/cli/daemon-lifecycle-env.js';
import { DASHBOARD_H5_ENV_KEYS, DASHBOARD_H5_ENV_PREFIX } from '../src/utils/child-env.js';
import { resolveDashboardH5AuthConfig } from '../src/dashboard/h5-auth.js';
import { resolveWorktreeCreateTimeoutMs } from '../src/config.js';
import { BOT_LOOP_BREAKER_DEFAULT_LIMIT, resolveBotLoopLimit } from '../src/core/bot-loop-breaker-config.js';
import { runtimePluginSetting } from '../src/core/runtime-plugin-setting.js';
import { parseLarkToolProxyPorts } from '../src/core/lark-tool-proxy.js';

it('carries the runtime plugin through a session-origin restart and clears a removed one to off', () => {
  // The session's CLI never sees the plugin (the worker deletes it), so the
  // persisted file is the only source on this restart path.
  const fromSession = resolveDaemonEnv({ BOTMUX_SESSION_ID: 'session-1' }, 'BOTMUX_RUNTIME_PLUGIN=/opt/botmux/runtime.mjs');
  expect(runtimePluginSetting(fromSession)).toBe('/opt/botmux/runtime.mjs');
  const removed = resolveDaemonEnv({ BOTMUX_SESSION_ID: 'session-1', BOTMUX_RUNTIME_PLUGIN: '/opt/old.mjs' }, 'WEB_HOST=0.0.0.0');
  expect(removed.BOTMUX_RUNTIME_PLUGIN).toBe('');
  expect(runtimePluginSetting(removed)).toBeUndefined();
  // A shell start keeps an explicitly exported value.
  expect(runtimePluginSetting(resolveDaemonEnv({ BOTMUX_RUNTIME_PLUGIN: '/opt/shell.mjs' }, ''))).toBe('/opt/shell.mjs');
});

it('reloads the hosted-proxy port range on a session-origin restart and clears a removed value', () => {
  const inherited = {
    BOTMUX_SESSION_ID: 'session-1',
    BOTMUX_LARK_TOOL_PROXY_PORTS: '30000-30019',
  };
  const edited = resolveDaemonEnv(inherited, 'BOTMUX_LARK_TOOL_PROXY_PORTS=31000-31003');
  expect(edited).toMatchObject({ BOTMUX_LARK_TOOL_PROXY_PORTS: '31000-31003' });
  expect(parseLarkToolProxyPorts(edited.BOTMUX_LARK_TOOL_PROXY_PORTS)).toEqual([31000, 31001, 31002, 31003]);

  const removed = resolveDaemonEnv(inherited, 'WEB_HOST=0.0.0.0');
  expect(removed).toMatchObject({ BOTMUX_LARK_TOOL_PROXY_PORTS: '' });
  expect(parseLarkToolProxyPorts(removed.BOTMUX_LARK_TOOL_PROXY_PORTS)).toBeUndefined();
});

it('reloads final-output handoff and clears a removed switch on managed restart', () => {
  expect(resolveDaemonEnv({ BOTMUX_SESSION_ID: 'session-1', BOTMUX_FINAL_OUTPUT_HANDOFF: '0' }, 'BOTMUX_FINAL_OUTPUT_HANDOFF=1'))
    .toMatchObject({ BOTMUX_FINAL_OUTPUT_HANDOFF: '1' });
  expect(resolveDaemonEnv({ BOTMUX_SESSION_ID: 'session-1', BOTMUX_FINAL_OUTPUT_HANDOFF: '1' }, 'WEB_HOST=0.0.0.0'))
    .toMatchObject({ BOTMUX_FINAL_OUTPUT_HANDOFF: '' });
});

it('reloads preview-card hook paths from .env on a session-origin restart, including rollback', () => {
  const inherited = {
    BOTMUX_SESSION_ID: 'session-1',
    BOTMUX_PREVIEW_ACTION_HOOK: '/opt/old/action-hook',
    BOTMUX_ON_SESSION_CLOSE_HOOK: '/opt/old/close-hook',
  };
  expect(resolveDaemonEnv(inherited, [
    'BOTMUX_PREVIEW_ACTION_HOOK=/opt/new/action-hook',
    'BOTMUX_ON_SESSION_CLOSE_HOOK=/opt/new/close-hook',
  ].join('\n'))).toMatchObject({
    BOTMUX_PREVIEW_ACTION_HOOK: '/opt/new/action-hook',
    BOTMUX_ON_SESSION_CLOSE_HOOK: '/opt/new/close-hook',
  });
  // Keys removed from the file must resolve back to unset instead of keeping
  // the stale inherited executable path.
  expect(resolveDaemonEnv(inherited, 'WEB_HOST=0.0.0.0')).toMatchObject({
    BOTMUX_PREVIEW_ACTION_HOOK: '',
    BOTMUX_ON_SESSION_CLOSE_HOOK: '',
  });
});

it('reloads edited Oncall connection settings instead of inheriting an old session snapshot', () => {
  const resolved = resolveDaemonEnv({ BOTMUX_SESSION_ID: 'session-1', ONCALL_GROUP_ENDPOINT: 'https://old.example.test/chat/', ONCALL_EMAIL_DOMAIN: 'old.example.test' },
    'ONCALL_GROUP_ENDPOINT=https://new.example.test/chat/\nONCALL_EMAIL_DOMAIN=new.example.test');
  expect(resolved).toMatchObject({ ONCALL_GROUP_ENDPOINT: 'https://new.example.test/chat/', ONCALL_EMAIL_DOMAIN: 'new.example.test' });
  expect(resolveDaemonEnv({ ...resolved, BOTMUX_SESSION_ID: 'session-1' }, '')).toMatchObject({ ONCALL_GROUP_ENDPOINT: '', ONCALL_EMAIL_DOMAIN: '' });
});

/**
 * Every key resolves to '' unless a source sets it, except the terminal and
 * dashboard bind hosts whose historical defaults land in resolveDaemonEnv. Built from
 * DAEMON_ENV_KEYS so the exact-shape assertions below keep working (and keep
 * being exact) as the list grows.
 */
function expected(overrides: Partial<Record<string, string>> = {}): Record<string, string> {
  return {
    ...Object.fromEntries(DAEMON_ENV_KEYS.map(key => [key, ''])),
    WEB_HOST: '0.0.0.0',
    BOTMUX_WORKER_HTTP_HOST: '0.0.0.0',
    BOTMUX_WORKER_HOST: '',
    BOTMUX_DASHBOARD_HOST: '0.0.0.0',
    ...overrides,
  };
}

describe('resolveDaemonEnv()', () => {
  it('clears inherited settings when restart comes from a botmux session', () => {
    expect(resolveDaemonEnv({
      BOTMUX_SESSION_ID: 'session-1',
      WEB_HOST: '127.0.0.1',
      WEB_EXTERNAL_HOST: '10.255.64.131',
      WEB_EXTERNAL_PORT: '9000',
      BOTMUX_WEB_PROXY_BASE_PORT: '8800',
      BOTMUX_WORKER_HTTP_HOST: '0.0.0.0',
      BOTMUX_WORKER_HOST: '::',
      BOTMUX_DASHBOARD_EXTERNAL_HOST: '10.255.64.131',
      BOTMUX_DASHBOARD_HOST: '10.255.64.131',
      BOTMUX_DASHBOARD_PORT: '9999',
      BOTMUX_DAEMON_IPC_BASE_PORT: '9998',
      BOTMUX_DASHBOARD_PUBLIC_READONLY: 'false',
      BOTMUX_PUBLIC_URL: 'http://stale.proxy.example.com',
      GOFLAGS: '-p=99',
      BOTMUX_DASHBOARD_FEISHU_H5_ENABLED: 'true',
      BOTMUX_DASHBOARD_FEISHU_H5_APP_SECRET: 'stale-secret',
    })).toEqual(expected());
  });

  it('reloads explicit settings from .env for a session-origin restart', () => {
    expect(resolveDaemonEnv({
      BOTMUX_SESSION_ID: 'session-1',
      WEB_HOST: '127.0.0.1',
      WEB_EXTERNAL_HOST: 'stale.example.com',
      WEB_EXTERNAL_PORT: '9000',
      BOTMUX_WEB_PROXY_BASE_PORT: '8800',
      BOTMUX_WORKER_HTTP_HOST: '0.0.0.0',
      BOTMUX_WORKER_HOST: '::',
      BOTMUX_DASHBOARD_HOST: '0.0.0.0',
      BOTMUX_DASHBOARD_PORT: '7891',
    }, [
      'WEB_HOST=0.0.0.0',
      'WEB_EXTERNAL_HOST=relay.example.com',
      'WEB_EXTERNAL_PORT=9100',
      'BOTMUX_WEB_PROXY_BASE_PORT=8900',
      'BOTMUX_WORKER_HTTP_HOST=127.0.0.2',
      'BOTMUX_WORKER_HOST=::1',
      'BOTMUX_DASHBOARD_EXTERNAL_HOST=dashboard.example.com',
      'BOTMUX_DASHBOARD_HOST=127.0.0.1',
      'BOTMUX_DASHBOARD_PORT=7991',
      'BOTMUX_TERMINAL_ROUTE_HOST=10.0.0.8',
      'BOTMUX_TERMINAL_ROUTE_PORT=11419',
      'BOTMUX_DAEMON_IPC_BASE_PORT=7992',
      'BOTMUX_DASHBOARD_PUBLIC_READONLY=false',
      // The regression this pins: a bot session's pane wrapper unsets BOTMUX_*,
      // so a self-upgrade restart from inside a session has NO inherited value —
      // only the .env snapshot can keep web-terminal links on the proxy domain.
      'BOTMUX_PUBLIC_URL=http://botmux.example.com',
      // The same file-authority rule must apply to host build policy. A restart
      // launched inside a session may carry the old daemon's baked GOFLAGS.
      'GOFLAGS=-p=4',
    ].join('\n'))).toEqual(expected({
      WEB_HOST: '0.0.0.0',
      WEB_EXTERNAL_HOST: 'relay.example.com',
      WEB_EXTERNAL_PORT: '9100',
      BOTMUX_WEB_PROXY_BASE_PORT: '8900',
      BOTMUX_WORKER_HTTP_HOST: '127.0.0.2',
      BOTMUX_WORKER_HOST: '',
      BOTMUX_DASHBOARD_EXTERNAL_HOST: 'dashboard.example.com',
      BOTMUX_DASHBOARD_HOST: '127.0.0.1',
      BOTMUX_DASHBOARD_PORT: '7991',
      BOTMUX_TERMINAL_ROUTE_HOST: '10.0.0.8',
      BOTMUX_TERMINAL_ROUTE_PORT: '11419',
      BOTMUX_DAEMON_IPC_BASE_PORT: '7992',
      BOTMUX_DASHBOARD_PUBLIC_READONLY: 'false',
      BOTMUX_PUBLIC_URL: 'http://botmux.example.com',
      GOFLAGS: '-p=4',
    }));
  });

  it('keeps durable coordination bootstrap across a session-origin restart', () => {
    expect(resolveDaemonEnv({ BOTMUX_SESSION_ID: 'session-1' }, [
      'BOTMUX_COORDINATION_MODE=primary',
      'BOTMUX_COORDINATION_PROVIDER_BIN=/opt/botmux/provider',
      'BOTMUX_COORDINATION_PROVIDER_ARGS_JSON=["--config","/etc/botmux/provider.json"]',
      'BOTMUX_COORDINATION_PROVIDER_HANDSHAKE_TIMEOUT_MS=5000',
      'BOTMUX_COORDINATION_PROVIDER_REQUEST_TIMEOUT_MS=30000',
      'BOTMUX_FORWARD_FOLLOWUP_WAIT_MS=0',
      'BOTMUX_GLOBAL_CONFIG_FILE=/mnt/shared/global-config.json',
      'BOTMUX_GROUP_CONTEXT_SETTINGS_FILE=/mnt/shared/group-context-settings.json',
    ].join('\n'))).toMatchObject({
      BOTMUX_COORDINATION_MODE: 'primary',
      BOTMUX_COORDINATION_PROVIDER_BIN: '/opt/botmux/provider',
      BOTMUX_COORDINATION_PROVIDER_ARGS_JSON: '["--config","/etc/botmux/provider.json"]',
      BOTMUX_COORDINATION_PROVIDER_HANDSHAKE_TIMEOUT_MS: '5000',
      BOTMUX_COORDINATION_PROVIDER_REQUEST_TIMEOUT_MS: '30000',
      BOTMUX_FORWARD_FOLLOWUP_WAIT_MS: '0',
      BOTMUX_GLOBAL_CONFIG_FILE: '/mnt/shared/global-config.json',
      BOTMUX_GROUP_CONTEXT_SETTINGS_FILE: '/mnt/shared/group-context-settings.json',
    });
  });

  it('re-reads the sender resolve timeout from .env on a session-origin restart, including rollback', () => {
    // P2 regression: the CLI pane wrapper does not unset this key, so a
    // restart from inside a session (or a detached self-upgrade restart)
    // inherits the OLD daemon's value, and the daemon's dotenv load never
    // overrides an inherited key. The lifecycle snapshot must therefore
    // resolve it from the persisted file like the other machine-wide knobs —
    // otherwise editing it has no effect and, worse, deleting it from the
    // file can never restore the documented 800ms default.
    const inheritedWithStaleValue = {
      BOTMUX_SESSION_ID: 'session-1',
      BOTMUX_SENDER_RESOLVE_TIMEOUT_MS: '3000',
    };

    expect(resolveDaemonEnv(inheritedWithStaleValue, [
      'BOTMUX_SENDER_RESOLVE_TIMEOUT_MS=1500',
    ].join('\n'))).toMatchObject({
      BOTMUX_SENDER_RESOLVE_TIMEOUT_MS: '1500',
    });

    // Rollback: key removed from the file must resolve to '' so the consumer
    // falls back to its default instead of keeping the inherited stale value.
    expect(resolveDaemonEnv(inheritedWithStaleValue, [
      'BOTMUX_FORWARD_FOLLOWUP_WAIT_MS=1500',
    ].join('\n'))).toMatchObject({
      BOTMUX_SENDER_RESOLVE_TIMEOUT_MS: '',
    });
  });

  it('re-reads the worktree create timeout from .env on a session-origin restart, including rollback', () => {
    // Same lifecycle gap as the sender-resolve timeout above: this key is not
    // scrubbed at the CLI pane boundary, so a restart from inside a session
    // inherits the OLD daemon's value and the daemon's dotenv load never
    // overrides an inherited key. The lifecycle snapshot must resolve it from
    // the persisted file; otherwise editing ~/.botmux/.env has no effect and
    // deleting the key can never restore the documented 60s default.
    const inheritedWithStaleValue = {
      BOTMUX_SESSION_ID: 'session-1',
      BOTMUX_WORKTREE_CREATE_TIMEOUT_MS: '60000',
    };

    const edited = resolveDaemonEnv(inheritedWithStaleValue, [
      'BOTMUX_WORKTREE_CREATE_TIMEOUT_MS=90000',
    ].join('\n'));
    expect(edited).toMatchObject({ BOTMUX_WORKTREE_CREATE_TIMEOUT_MS: '90000' });
    // End-to-end consumption: the restarted daemon resolves the fresh budget.
    expect(resolveWorktreeCreateTimeoutMs(edited)).toBe(90_000);

    // Rollback: key removed from the file resolves to '' and the consumer
    // falls back to its 60s default instead of keeping the stale value.
    const removed = resolveDaemonEnv(inheritedWithStaleValue, [
      'BOTMUX_FORWARD_FOLLOWUP_WAIT_MS=1500',
    ].join('\n'));
    expect(removed).toMatchObject({ BOTMUX_WORKTREE_CREATE_TIMEOUT_MS: '' });
    expect(resolveWorktreeCreateTimeoutMs(removed)).toBe(60_000);
  });

  it('re-reads the bot-loop limit from .env on a session-origin restart, including rollback', () => {
    // Same lifecycle gap as the sender/worktree budgets: the breaker resolves
    // BOTMUX_BOT_LOOP_LIMIT inside the daemon, and a restart from inside a
    // session inherits the OLD daemon's value while dotenv never overrides an
    // inherited key. The snapshot must re-read the file so raising the cap
    // takes effect and deleting the key restores the new high default.
    const inheritedWithStaleValue = {
      BOTMUX_SESSION_ID: 'session-1',
      BOTMUX_BOT_LOOP_LIMIT: String(BOT_LOOP_BREAKER_DEFAULT_LIMIT),
    };

    const edited = resolveDaemonEnv(inheritedWithStaleValue, [
      'BOTMUX_BOT_LOOP_LIMIT=20',
    ].join('\n'));
    expect(edited).toMatchObject({ BOTMUX_BOT_LOOP_LIMIT: '20' });
    expect(resolveBotLoopLimit(edited)).toBe(20);

    const removed = resolveDaemonEnv(inheritedWithStaleValue, [
      'BOTMUX_FORWARD_FOLLOWUP_WAIT_MS=1500',
    ].join('\n'));
    expect(removed).toMatchObject({ BOTMUX_BOT_LOOP_LIMIT: '' });
    expect(resolveBotLoopLimit(removed)).toBe(BOT_LOOP_BREAKER_DEFAULT_LIMIT);
  });

  it('keeps ordinary shell overrides ahead of .env', () => {
    expect(resolveDaemonEnv({
      WEB_HOST: '127.0.0.2',
      WEB_EXTERNAL_HOST: 'shell.example.com',
      WEB_EXTERNAL_PORT: '9200',
      BOTMUX_WEB_PROXY_BASE_PORT: '8200',
      BOTMUX_WORKER_HTTP_HOST: '127.0.0.3',
      BOTMUX_WORKER_HOST: '::2',
      BOTMUX_DASHBOARD_HOST: '127.0.0.2',
      BOTMUX_DASHBOARD_PORT: '7992',
      BOTMUX_DAEMON_IPC_BASE_PORT: '7993',
      BOTMUX_DASHBOARD_PUBLIC_READONLY: 'false',
      BOTMUX_PUBLIC_URL: 'http://shell.proxy.example.com',
      GOFLAGS: '-p=8',
    }, [
      'WEB_HOST=0.0.0.0',
      'WEB_EXTERNAL_HOST=file.example.com',
      'WEB_EXTERNAL_PORT=9100',
      'BOTMUX_WEB_PROXY_BASE_PORT=8900',
      'BOTMUX_WORKER_HTTP_HOST=127.0.0.2',
      'BOTMUX_WORKER_HOST=::1',
      'BOTMUX_DASHBOARD_EXTERNAL_HOST=dashboard.example.com',
      'BOTMUX_DASHBOARD_HOST=127.0.0.1',
      'BOTMUX_DASHBOARD_PORT=7991',
      'BOTMUX_DAEMON_IPC_BASE_PORT=7992',
      'BOTMUX_DASHBOARD_PUBLIC_READONLY=true',
      'BOTMUX_PUBLIC_URL=http://file.proxy.example.com',
      'GOFLAGS=-p=4',
    ].join('\n'))).toEqual(expected({
      WEB_HOST: '127.0.0.2',
      WEB_EXTERNAL_HOST: 'shell.example.com',
      WEB_EXTERNAL_PORT: '9200',
      BOTMUX_WEB_PROXY_BASE_PORT: '8200',
      BOTMUX_WORKER_HTTP_HOST: '127.0.0.3',
      BOTMUX_WORKER_HOST: '',
      BOTMUX_DASHBOARD_EXTERNAL_HOST: 'dashboard.example.com',
      BOTMUX_DASHBOARD_HOST: '127.0.0.2',
      BOTMUX_DASHBOARD_PORT: '7992',
      BOTMUX_DAEMON_IPC_BASE_PORT: '7993',
      BOTMUX_DASHBOARD_PUBLIC_READONLY: 'false',
      BOTMUX_PUBLIC_URL: 'http://shell.proxy.example.com',
      GOFLAGS: '-p=8',
    }));
  });

  it('lets an ordinary shell explicitly clear persisted settings', () => {
    expect(resolveDaemonEnv({
      WEB_HOST: '',
      WEB_EXTERNAL_HOST: '',
      WEB_EXTERNAL_PORT: '',
      BOTMUX_WEB_PROXY_BASE_PORT: '   ',
      BOTMUX_WORKER_HTTP_HOST: '',
      BOTMUX_WORKER_HOST: '   ',
      BOTMUX_DASHBOARD_EXTERNAL_HOST: '   ',
      BOTMUX_DASHBOARD_HOST: '',
      BOTMUX_DASHBOARD_PORT: '   ',
      BOTMUX_DAEMON_IPC_BASE_PORT: '',
      BOTMUX_DASHBOARD_PUBLIC_READONLY: '',
      BOTMUX_PUBLIC_URL: '',
      GOFLAGS: '',
    }, [
      'WEB_HOST=0.0.0.0',
      'WEB_EXTERNAL_HOST=file.example.com',
      'WEB_EXTERNAL_PORT=9100',
      'BOTMUX_WEB_PROXY_BASE_PORT=8900',
      'BOTMUX_WORKER_HTTP_HOST=127.0.0.2',
      'BOTMUX_WORKER_HOST=::1',
      'BOTMUX_DASHBOARD_EXTERNAL_HOST=dashboard.example.com',
      'BOTMUX_DASHBOARD_HOST=127.0.0.1',
      'BOTMUX_DASHBOARD_PORT=7991',
      'BOTMUX_DAEMON_IPC_BASE_PORT=7992',
      'BOTMUX_DASHBOARD_PUBLIC_READONLY=false',
      'BOTMUX_PUBLIC_URL=http://file.proxy.example.com',
      'GOFLAGS=-p=4',
    ].join('\n'))).toEqual(expected());
  });

  it('normalizes the legacy worker host alias into the canonical fleet snapshot', () => {
    expect(resolveDaemonEnv({
      BOTMUX_SESSION_ID: 'session-1',
      BOTMUX_WORKER_HTTP_HOST: '0.0.0.0',
      BOTMUX_WORKER_HOST: '::',
    }, 'BOTMUX_WORKER_HOST=127.0.0.4')).toEqual(expected({
      BOTMUX_WORKER_HTTP_HOST: '127.0.0.4',
      BOTMUX_WORKER_HOST: '',
    }));
  });

  it.each([
    {
      name: 'keeps an inherited legacy alias ahead of the persisted legacy alias for a shell start',
      inherited: { BOTMUX_WORKER_HOST: '::2' },
      file: 'BOTMUX_WORKER_HOST=::1',
      want: '::2',
    },
    {
      name: 'lets an empty persisted canonical key shadow an inherited legacy alias for a shell start',
      inherited: { BOTMUX_WORKER_HOST: '::2' },
      file: 'BOTMUX_WORKER_HTTP_HOST=\nBOTMUX_WORKER_HOST=::1',
      want: '0.0.0.0',
    },
    {
      name: 'lets an empty persisted canonical key shadow the persisted legacy alias for a session restart',
      inherited: { BOTMUX_SESSION_ID: 'session-1', BOTMUX_WORKER_HOST: '::2' },
      file: 'BOTMUX_WORKER_HTTP_HOST=\nBOTMUX_WORKER_HOST=::1',
      want: '0.0.0.0',
    },
  ])('$name', ({ inherited, file, want }) => {
    const resolved = resolveDaemonEnv(inherited, file);

    expect(resolved.BOTMUX_WORKER_HTTP_HOST).toBe(want);
    expect(resolved.BOTMUX_WORKER_HOST).toBe('');
  });
});

describe('DAEMON_ENV_KEYS enforces fleet credential boundaries', () => {
  // `botmux-dashboard` is its own supervised member. Non-secret dashboard
  // settings reach it via the fleet env resolved from this list; the H5 family
  // (APP_SECRET included) deliberately does NOT — the dashboard entry point
  // (index-dashboard.ts) dotenv-loads ~/.botmux/.env itself, so the credential
  // never enters the SHARED env block that every bot daemon receives.
  it('excludes every H5 var — the family flows through index-dashboard.ts dotenv, not this block', () => {
    for (const key of DASHBOARD_H5_ENV_KEYS) {
      expect(DAEMON_ENV_KEYS as readonly string[], key).not.toContain(key);
    }
  });

  it('keeps every var resolveDashboardH5AuthConfig reads OFF the whitelist (drift guard)', () => {
    // Record what the single consumer actually reads: an H5 knob added to
    // h5-auth.ts and then "helpfully" whitelisted here would put a
    // credential-family key back into the shared fleet block. The only shared
    // key it may read is the non-secret public URL.
    const read = new Set<string>();
    const env = new Proxy({} as NodeJS.ProcessEnv, {
      get: (_target, key) => { if (typeof key === 'string') read.add(key); return undefined; },
    });
    resolveDashboardH5AuthConfig(env);
    expect([...read].filter(key => key.startsWith(DASHBOARD_H5_ENV_PREFIX)).length).toBeGreaterThan(0);
    const shared = [...read].filter(key => (DAEMON_ENV_KEYS as readonly string[]).includes(key));
    expect(shared).toEqual(['BOTMUX_PUBLIC_URL']);
    // Sweep the whole prefix so no future DAEMON_ENV_KEYS entry can smuggle the family in under a new name.
    for (const key of DAEMON_ENV_KEYS) {
      expect(key.startsWith(DASHBOARD_H5_ENV_PREFIX), key).toBe(false);
    }
  });

  it('emits no H5 key even when the inherited env AND .env are fully populated', () => {
    // The isolation red line: resolveDaemonEnv's output is merged into the env
    // shared by the supervisor, dashboard, and every bot daemon. Flood both
    // sources with the complete named family plus a future prefix knob; none
    // may surface, for a shell-origin or a session-origin restart alike.
    const floodedEnv = {
      ...Object.fromEntries(DASHBOARD_H5_ENV_KEYS.map(key => [key, 'secret-from-env'])),
      [`${DASHBOARD_H5_ENV_PREFIX}FUTURE_KNOB`]: 'secret-from-env',
    };
    const floodedFile = [
      ...DASHBOARD_H5_ENV_KEYS.map(key => `${key}=secret-from-file`),
      `${DASHBOARD_H5_ENV_PREFIX}FUTURE_KNOB=secret-from-file`,
    ].join('\n');
    for (const inherited of [floodedEnv, { ...floodedEnv, BOTMUX_SESSION_ID: 'session-1' }]) {
      const resolved = resolveDaemonEnv(inherited, floodedFile);
      const leaked = Object.keys(resolved).filter(key => key.startsWith(DASHBOARD_H5_ENV_PREFIX));
      expect(leaked).toEqual([]);
      expect(JSON.stringify(resolved)).not.toContain('secret-from');
    }
  });

  it('carries the companion startup binding so only the dashboard member can consume it', () => {
    const resolved = resolveDaemonEnv({}, [
      'BOTMUX_COMPANION_SECRET_FILE=/run/secrets/botmux/companion',
      'BOTMUX_COMPANION_BOT_APP_ID=local_test_bot',
    ].join('\n'));
    expect(resolved.BOTMUX_COMPANION_SECRET_FILE).toBe('/run/secrets/botmux/companion');
    expect(resolved.BOTMUX_COMPANION_BOT_APP_ID).toBe('local_test_bot');
  });

  it('preserves freshly supplied companion flags during session refresh', () => {
    const resolved = resolveDaemonEnv({
      BOTMUX_SESSION_ID: 'session-1',
      BOTMUX_COMPANION_SECRET_FILE: '/run/secrets/companion-new',
      BOTMUX_COMPANION_BOT_APP_ID: 'local_test_bot',
    }, [
      'BOTMUX_COMPANION_SECRET_FILE=/run/secrets/companion-old',
      'BOTMUX_COMPANION_BOT_APP_ID=old_bot',
    ].join('\n'));
    expect(resolved.BOTMUX_COMPANION_SECRET_FILE).toBe('/run/secrets/companion-new');
    expect(resolved.BOTMUX_COMPANION_BOT_APP_ID).toBe('local_test_bot');
  });

  it('includes the audit-path and terminal-lease settings from .env.example', () => {
    expect(DAEMON_ENV_KEYS as readonly string[]).toContain('BOTMUX_DASHBOARD_CONTROL_AUDIT_PATH');
    expect(DAEMON_ENV_KEYS as readonly string[]).toContain('BOTMUX_DASHBOARD_TERMINAL_CONTROL_TTL_MS');
  });

  it('includes the host-scoped Go build fanout policy', () => {
    expect(DAEMON_ENV_KEYS as readonly string[]).toContain('GOFLAGS');
  });

  it('resolves the non-secret dashboard settings from the .env snapshot end to end', () => {
    const resolved = resolveDaemonEnv({ BOTMUX_SESSION_ID: 'session-1' }, [
      // The H5 lines sit in the SAME file the audit/TTL settings come from —
      // they must stay out of the resolved block while their neighbors land.
      'BOTMUX_DASHBOARD_FEISHU_H5_ENABLED=true',
      'BOTMUX_DASHBOARD_FEISHU_H5_APP_SECRET=h5-secret',
      'BOTMUX_DASHBOARD_CONTROL_AUDIT_PATH=/var/lib/botmux/audit/dashboard-control.ndjson',
      'BOTMUX_DASHBOARD_TERMINAL_CONTROL_TTL_MS=300000',
    ].join('\n'));
    // expected() is derived from DAEMON_ENV_KEYS, so the exact-shape equality
    // doubles as "no H5 key in the output".
    expect(resolved).toEqual(expected({
      BOTMUX_DASHBOARD_CONTROL_AUDIT_PATH: '/var/lib/botmux/audit/dashboard-control.ndjson',
      BOTMUX_DASHBOARD_TERMINAL_CONTROL_TTL_MS: '300000',
    }));
  });
});
