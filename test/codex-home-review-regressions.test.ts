import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createCodexAdapter } from '../src/adapters/cli/codex.js';
import { __testOnly_resetBotRegistry, registerBot, type BotConfig } from '../src/bot-registry.js';
import { sessionModelChoices } from '../src/im/lark/session-model-picker.js';
import type { DaemonSession } from '../src/core/types.js';
import { shellQuote } from '../src/core/cli-launch-mode.js';
import { clearCodexServiceTierCatalogCache } from '../src/services/codex-service-tier-catalog.js';
import { buildLocalCliOpenCommand } from '../src/services/local-cli-opener.js';

let root: string;
let homeA: string;
let homeB: string;
let binary: string;
let log: string;
let gate: string;
let started: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'codex-home-catalog-'));
  homeA = join(root, 'account A');
  homeB = join(root, 'account B');
  log = join(root, 'observed-homes');
  gate = join(root, 'hold-catalog');
  started = join(root, 'catalog-started');
  binary = join(root, 'codex');
  for (const [home, model] of [[homeA, 'review-account-a'], [homeB, 'review-account-b']]) {
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'models.json'), JSON.stringify({
      models: [{ slug: model, visibility: 'list', service_tiers: [] }],
    }));
  }
  // The production adapter launches this executable. The filesystem gate lets
  // the test edit Bot configuration while the real catalogue call is in flight.
  writeFileSync(binary, `#!/bin/sh
if [ "$1" = "--version" ]; then printf 'codex-cli 0.174.0\\n'; exit 0; fi
printf '%s\\n' "$CODEX_HOME" >> ${shellQuote(log)}
touch ${shellQuote(started)}
while [ -f ${shellQuote(gate)} ]; do sleep 0.01; done
cat "$CODEX_HOME/models.json"
`, { mode: 0o700 });
  clearCodexServiceTierCatalogCache();
});

afterEach(() => {
  vi.unstubAllEnvs();
  __testOnly_resetBotRegistry();
  clearCodexServiceTierCatalogCache();
  rmSync(root, { recursive: true, force: true });
});

function bot(home = homeA): BotConfig {
  return { larkAppId: `home-${root}`, larkAppSecret: '', apiOnly: true, cliId: 'codex',
    backendType: 'tmux', cliPathOverride: binary, cliConfigDir: home } as BotConfig;
}

function session(cfg: BotConfig): DaemonSession {
  return { larkAppId: cfg.larkAppId, session: {
    sessionId: 'frozen-catalog-session', cliId: 'codex', cliConfigDir: homeA,
    cliPathOverride: binary, agentFrozen: true, backendType: 'tmux',
  } } as DaemonSession;
}

describe('Codex config home across catalogue boundaries', () => {
  it('executes the iTerm resume command with the frozen home after a Bot edit', () => {
    vi.stubEnv('CODEX_HOME', homeB);
    const cfg = bot();
    registerBot(bot(homeB));
    const ds = session(cfg);
    ds.workingDir = root;
    ds.session.cliSessionId = '11111111-1111-4111-8111-111111111111';
    const opened = buildLocalCliOpenCommand(ds, { mode: 'resume' });
    expect(opened.ok).toBe(true);
    if (!opened.ok) throw new Error(opened.error);
    const stdout = execFileSync('/bin/sh', ['-c', opened.command], { encoding: 'utf8' });
    expect(JSON.parse(stdout).models[0].slug).toBe('review-account-a');
    expect(readFileSync(log, 'utf8').trim()).toBe(homeA);
  });

  it('executes direct adapter probes in the selected home despite inherited and supplied env', async () => {
    vi.stubEnv('CODEX_HOME', homeB);
    const adapter = createCodexAdapter(binary, homeA);
    expect(await adapter.detectModels!()).toEqual(['review-account-a']);
    clearCodexServiceTierCatalogCache();
    expect(await adapter.detectModelCapabilities!({ env: { ...process.env, CODEX_HOME: homeB } }))
      .toMatchObject([{ slug: 'review-account-a' }]);
    expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual([homeA, homeA]);
    expect(process.env.CODEX_HOME).toBe(homeB);
  });

  it('offers the live catalogue from the frozen home through the session picker', async () => {
    vi.stubEnv('CODEX_HOME', homeB);
    const cfg = bot();
    registerBot(cfg);
    expect(await sessionModelChoices(session(cfg))).toEqual(['review-account-a']);
    expect(readFileSync(log, 'utf8').trim()).toBe(homeA);
  });

  it('discards an in-flight catalogue after a Bot home edit without probing the new account for the old session', async () => {
    const cfg = bot();
    registerBot(cfg);
    const ds = session(cfg);
    writeFileSync(gate, 'hold');
    const pending = sessionModelChoices(ds);
    let choices: readonly string[] = [];
    try {
      await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 5000 });
      registerBot(bot(homeB));
    } finally {
      rmSync(gate, { force: true });
      choices = await pending;
    }
    expect(choices).not.toContain('review-account-a');
    expect(choices).not.toContain('review-account-b');
    expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual([homeA]);
    expect(ds.session.cliConfigDir).toBe(homeA);
  });
});
