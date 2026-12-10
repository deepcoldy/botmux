import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const botConfig = {
  cliId: 'codex' as const,
  cliRuntime: {
    id: 'current-codex',
    displayName: 'Current Codex',
    executable: '/opt/current-codex',
    update: { provider: 'none' as const },
  },
  cliPathOverride: '/opt/current-codex',
  wrapperCli: undefined as string | undefined,
  cliLaunchMode: undefined as 'forge-traex' | undefined,
  model: undefined as string | undefined,
  env: undefined as Record<string, string> | undefined,
  envUnset: undefined as string[] | undefined,
  envPolicy: undefined as import('../src/core/env-policy.js').EnvPolicy | undefined,
};

vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(() => ({
    config: {
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
      ...botConfig,
    },
  })),
}));
vi.mock('../src/services/ttadk-model-catalog.js', () => ({
  cachedTtadkDefaultModelFlag: vi.fn(() => undefined),
  probeTtadkDefaultModelFlag: vi.fn(async () => true),
}));

import { buildClosedSessionCard, buildClosedSessionCardAsync, cachedClosedCardTtadkDefaultModelFlag } from '../src/core/closed-session-card.js';
import { cachedTtadkDefaultModelFlag, probeTtadkDefaultModelFlag } from '../src/services/ttadk-model-catalog.js';
import type { DaemonSession } from '../src/core/types.js';

function makeSession(): DaemonSession {
  return {
    session: {
      sessionId: 'botmux-session',
      cliSessionId: 'codex-thread',
      rootMessageId: 'om_root',
      chatId: 'oc_chat',
      chatType: 'group',
      title: 'Frozen work',
      status: 'active',
      createdAt: '2026-08-03T00:00:00.000Z',
      workingDir: '/repo',
      cliId: 'codex',
      agentFrozen: true,
    },
    worker: null,
    workerPort: null,
    workerToken: null,
    larkAppId: 'app_test',
    chatId: 'oc_chat',
    chatType: 'group',
    scope: 'thread',
    spawnedAt: 0,
    cliVersion: '1.0.0',
    lastMessageAt: 0,
    hasHistory: true,
    workingDir: '/repo',
  } as DaemonSession;
}

function markdown(cardJson: string): string {
  const card = JSON.parse(cardJson) as { elements: Array<{ tag: string; content?: string }> };
  return card.elements.find((element) => element.tag === 'markdown')?.content ?? '';
}

describe('buildClosedSessionCard — frozen runtime resume identity', () => {
  it('keeps the frozen Codex Home when decorating a custom resume executable', () => {
    const ds = makeSession();
    ds.session.cliConfigDir = '/profiles/old home';
    ds.session.cliPathOverride = '/opt/frozen-codex';
    const content = markdown(buildClosedSessionCard(ds, 'zh'));
    expect(content).toContain("CODEX_HOME='/profiles/old home' '/opt/frozen-codex' resume codex-thread");
    expect(content).not.toContain('/opt/current-codex');
  });

  it('builds and executes the instance-bound Codex Home in the closed-card resume command', () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-closed-card-bound-home-'));
    try {
      const bin = join(root, 'codex fixture');
      writeFileSync(bin, '#!/bin/sh\nprintf "%s|%s" "$CODEX_HOME" "$*"\n', { mode: 0o700 });
      const home = join(root, "pool home' with quote");
      const ds = makeSession();
      ds.session.cliPathOverride = bin;
      ds.session.cliConfigDir = '/frozen-wrong-home';
      ds.session.codexProfileHome = '/profile-wrong-home';
      ds.session.cliInstanceBinding = {
        version: 1,
        source: 'pool',
        instanceId: 'instance-a',
        cliId: 'codex',
        codexHome: home,
        authMode: 'isolated',
      };
      const cardJson = buildClosedSessionCard(ds, 'en');
      const content = markdown(cardJson);
      expect(content).toContain(String.raw`CODEX_HOME='${home.replace(/'/g, `'\\''`)}' '${bin.replace(/'/g, `'\\''`)}' resume codex-thread`);
      expect(content).not.toContain('/frozen-wrong-home');
      expect(content).not.toContain('/profile-wrong-home');
      const command = content.split('\n').find(line => line.includes('CODEX_HOME=') && line.includes('resume codex-thread'))?.trim();
      expect(command).toBeTruthy();
      const output = execFileSync('/bin/sh', ['-c', command!], {
        encoding: 'utf8',
        env: { ...process.env, CODEX_HOME: '/wrong-ambient-home' },
      });
      expect(output).toBe(`${home}|resume codex-thread`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps the frozen custom Home for a migrated legacy binding', () => {
    // P2: legacyCodexInstanceBinding backfills a default home without reading
    // the session's frozen cliConfigDir. The card must keep the frozen home
    // (where the session history lives) instead of the synthesized one.
    const root = mkdtempSync(join(tmpdir(), 'botmux-closed-card-legacy-home-'));
    try {
      const bin = join(root, 'codex fixture');
      writeFileSync(bin, '#!/bin/sh\nprintf "%s|%s" "$CODEX_HOME" "$*"\n', { mode: 0o700 });
      const frozenHome = join(root, "frozen custom' home");
      const legacyHome = join(root, 'synthesized-default-codex');
      const ds = makeSession();
      ds.session.cliPathOverride = bin;
      ds.session.cliConfigDir = frozenHome;
      ds.session.cliInstanceBinding = {
        version: 1,
        source: 'legacy',
        instanceId: null,
        cliId: 'codex',
        codexHome: legacyHome,
        authMode: 'global',
      };
      const content = markdown(buildClosedSessionCard(ds, 'en'));
      expect(content).toContain(String.raw`CODEX_HOME='${frozenHome.replace(/'/g, `'\\''`)}'`);
      expect(content).not.toContain(legacyHome);
      const command = content.split('\n').find(line => line.includes('CODEX_HOME=') && line.includes('resume codex-thread'))?.trim();
      expect(command).toBeTruthy();
      const output = execFileSync('/bin/sh', ['-c', command!], {
        encoding: 'utf8',
        env: { ...process.env, CODEX_HOME: '/wrong-ambient-home' },
      });
      expect(output).toBe(`${frozenHome}|resume codex-thread`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  beforeEach(() => {
    botConfig.cliRuntime = {
      id: 'current-codex',
      displayName: 'Current Codex',
      executable: '/opt/current-codex',
      update: { provider: 'none' },
    };
    botConfig.cliPathOverride = '/opt/current-codex';
    botConfig.wrapperCli = undefined;
    botConfig.cliLaunchMode = undefined;
    botConfig.model = undefined;
    botConfig.env = undefined;
    botConfig.envUnset = undefined;
    botConfig.envPolicy = undefined;
    vi.mocked(probeTtadkDefaultModelFlag).mockReset().mockResolvedValue(true);
  });

  it('uses the session-frozen executable and display after the bot runtime changes', () => {
    const ds = makeSession();
    ds.session.cliRuntime = {
      id: 'frozen-codex',
      displayName: 'Frozen Codex',
      executable: '/opt/frozen codex',
      source: 'configured',
      update: { provider: 'self' },
    };
    ds.session.cliPathOverride = '/opt/frozen codex';

    const content = markdown(buildClosedSessionCard(ds, 'zh'));

    expect(content).toContain('Frozen Codex');
    expect(content).toContain("'/opt/frozen codex' resume codex-thread");
    expect(content).not.toContain('Current Codex');
    expect(content).not.toContain('/opt/current-codex');
  });

  it('rebuilds the Resume button from a persisted closed Session after rollback', () => {
    const ds = makeSession();
    ds.session.status = 'closed';
    ds.session.closedAt = '2026-10-10T00:00:00.000Z';
    ds.session.larkAppId = 'app_test';

    const card = JSON.parse(buildClosedSessionCard(ds.session, 'zh')) as {
      elements: Array<{
        tag: string;
        actions?: Array<{ value?: Record<string, unknown> }>;
      }>;
    };
    const resume = card.elements
      .find(element => element.tag === 'action')
      ?.actions?.[0]?.value;

    expect(resume).toMatchObject({
      action: 'resume',
      session_id: 'botmux-session',
      root_id: 'om_root',
    });
  });

  it('keeps legacy product copy while using the session-frozen executable', () => {
    const ds = makeSession();
    ds.session.cliPathOverride = '/opt/legacy/vendor-codex';

    const content = markdown(buildClosedSessionCard(ds, 'en'));

    expect(content).toContain('Codex');
    expect(content).toContain("'/opt/legacy/vendor-codex' resume codex-thread");
    expect(content).not.toContain('Current Codex');
  });

  // The printed ttadk resume command carries `-m <model>`, and the model is NOT
  // frozen onto the session (it follows the live bot config at every spawn), so
  // this surface has to read the live config too. Reading `session.model` alone
  // yields undefined for every frozen session, which silently degrades the
  // pasted command to ttadk's built-in default model instead of the bot's.
  it('puts the live bot model into the ttadk resume command of a frozen session', () => {
    botConfig.model = 'glm-5.9-pro';         // ≠ TTADK_DEFAULT_MODEL
    const ds = makeSession();
    ds.session.wrapperCli = 'ttadk codex';   // frozen with the session

    const content = markdown(buildClosedSessionCard(ds, 'en'));

    expect(content).toContain('ttadk');
    expect(content).toContain('-m glm-5.9-pro');
  });

  it('uses the probed default-model capability for a model-less TTADK resume command', async () => {
    const ds = makeSession();
    ds.session.wrapperCli = 'ttadk codex';

    vi.mocked(cachedTtadkDefaultModelFlag).mockReturnValueOnce(undefined);
    expect(cachedClosedCardTtadkDefaultModelFlag(ds)).toBeUndefined();

    vi.mocked(cachedTtadkDefaultModelFlag).mockReturnValueOnce(true);
    expect(cachedClosedCardTtadkDefaultModelFlag(ds)).toBe(true);

    const content = markdown(await buildClosedSessionCardAsync(ds, 'en'));
    expect(content).toContain('ttadk codex --default-model --skip-check resume codex-thread');
    expect(content).not.toContain('-m glm-5.1');
    expect(probeTtadkDefaultModelFlag).toHaveBeenCalledWith('ttadk codex', undefined, expect.any(Object));

    vi.mocked(probeTtadkDefaultModelFlag).mockResolvedValue(false);
    const fallback = markdown(await buildClosedSessionCardAsync(ds, 'en'));
    expect(fallback).toContain('ttadk codex -m glm-5.1 --skip-check resume codex-thread');
  });

  it.each(['wrapper', 'PATH'] as const)('does not apply a stale capability after %s changes during the probe', async change => {
    let answer!: (supported: boolean) => void;
    vi.mocked(probeTtadkDefaultModelFlag).mockImplementation(
      () => new Promise<boolean>(resolve => { answer = resolve; }),
    );
    const ds = makeSession();
    ds.session.wrapperCli = 'ttadk codex';
    const pending = buildClosedSessionCardAsync(ds, 'en');
    if (change === 'wrapper') ds.session.wrapperCli = '/opt/old/ttadk codex';
    else botConfig.env = { PATH: '/opt/stable/bin' };
    answer(true);

    const content = markdown(await pending);
    expect(content).not.toContain('--default-model');
    expect(content).toContain('-m glm-5.1');
  });

  it('does not inherit host secrets into the TTADK help probe under strict env policy', async () => {
    const key = 'TTADK_ADVERSARIAL_HOST_SECRET';
    process.env[key] = 'host-secret';
    botConfig.envPolicy = { mode: 'strict' };
    botConfig.env = { PATH: '/bot/gateway/bin' };
    const ds = makeSession();
    ds.session.wrapperCli = 'ttadk codex';
    try {
      await buildClosedSessionCardAsync(ds, 'en');
      const probeEnv = vi.mocked(probeTtadkDefaultModelFlag).mock.calls[0]?.[2];
      expect(probeEnv?.PATH).toBe('/bot/gateway/bin');
      expect(probeEnv?.[key]).toBeUndefined();
    } finally {
      delete process.env[key];
    }
  });

  it('keeps an explicit TTADK model when building the resume command asynchronously', async () => {
    botConfig.model = 'gateway/explicit';
    const ds = makeSession();
    ds.session.wrapperCli = 'ttadk codex';

    const content = markdown(await buildClosedSessionCardAsync(ds, 'en'));
    expect(content).toContain('ttadk codex -m gateway/explicit --skip-check resume codex-thread');
    expect(content).not.toContain('--default-model');
  });

  it('hides an unprobed model-less TTADK resume command for an immediate progress card', () => {
    const ds = makeSession();
    ds.session.wrapperCli = 'ttadk codex';
    const content = markdown(buildClosedSessionCard(ds, 'en', undefined, { suppressUnprobedTtadkResume: true }));
    expect(content).not.toContain('glm-5.1');
    expect(content).not.toContain('--default-model');
    expect(content).not.toContain('resume codex-thread');

    botConfig.model = 'gateway/explicit';
    const explicit = markdown(buildClosedSessionCard(ds, 'en', undefined, { suppressUnprobedTtadkResume: true }));
    expect(explicit).toContain('-m gateway/explicit');
  });

  it('does not inherit a new bot wrapper, model, or runtime into an old frozen official session', () => {
    botConfig.wrapperCli = 'ttadk codex';
    botConfig.model = 'new-model';
    const ds = makeSession();

    const content = markdown(buildClosedSessionCard(ds, 'en'));

    expect(content).toContain('Codex');
    expect(content).toContain('\ncodex resume codex-thread\n');
    expect(content).not.toContain('Current Codex');
    expect(content).not.toContain('ttadk');
    expect(content).not.toContain('new-model');
  });

  it('pins the custom AtomCode data home on the closed-card resume command', () => {
    const ds = makeSession();
    ds.session.cliId = 'atomcode';
    ds.session.cliRuntime = undefined;
    ds.session.cliPathOverride = undefined;
    ds.session.cliSessionId = 'acp-atomcode-native';
    ds.initConfig = {
      cliId: 'atomcode',
      env: { ATOMCODE_HOME: '/srv/atomcode-bot', SECRET_TOKEN: 'do-not-leak' },
    } as DaemonSession['initConfig'];

    const content = markdown(buildClosedSessionCard(ds, 'en'));

    expect(content).toContain("ATOMCODE_HOME='/srv/atomcode-bot' atomcode resume 'atomcode-native'");
    expect(content).not.toContain('do-not-leak');
  });

  it('does not export an ambient AtomCode home removed by envUnset on the closed card', () => {
    vi.stubEnv('ATOMCODE_HOME', '/srv/ambient-atomcode');
    try {
      const ds = makeSession();
      ds.session.cliId = 'atomcode';
      ds.session.cliRuntime = undefined;
      ds.session.cliPathOverride = undefined;
      ds.session.cliSessionId = 'acp-atomcode-native';
      ds.initConfig = { cliId: 'atomcode', env: {}, envUnset: ['ATOMCODE_HOME'] } as DaemonSession['initConfig'];

      const content = markdown(buildClosedSessionCard(ds, 'en'));

      expect(content).toContain("env -u ATOMCODE_HOME atomcode resume 'atomcode-native'");
      expect(content).not.toContain('ATOMCODE_HOME=');
      expect(content).not.toContain('/srv/ambient-atomcode');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('does not reapply the bot AtomCode home to a closed /cli-selected session', () => {
    botConfig.env = { ATOMCODE_HOME: '/srv/bot-default-atomcode' };
    vi.stubEnv('ATOMCODE_HOME', undefined);
    try {
      const ds = makeSession();
      ds.session.cliId = 'atomcode';
      ds.session.cliRuntime = undefined;
      ds.session.cliPathOverride = undefined;
      ds.session.cliSessionId = 'acp-cli-home';
      ds.session.cliLaunchSnapshot = { version: 1, state: 'resolved', entryId: 'atomcode', cliId: 'atomcode' };

      const content = markdown(buildClosedSessionCard(ds, 'en'));

      expect(content).toContain("atomcode resume 'cli-home'");
      expect(content).not.toContain('ATOMCODE_HOME=');
      expect(content).not.toContain('/srv/bot-default-atomcode');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('prints Forge x TraeX resume command for a frozen Forge launch session', () => {
    const ds = makeSession();
    ds.session.cliId = 'traex';
    ds.session.cliRuntime = undefined;
    ds.session.cliPathOverride = undefined;
    ds.session.cliLaunchMode = 'forge-traex';
    ds.session.cliSessionId = 'trae-thread-1';

    const content = markdown(buildClosedSessionCard(ds, 'en'));

    expect(content).toContain("forge run --agent traex --agent-args 'resume trae-thread-1'");
    expect(content).not.toContain('traex resume trae-thread-1');
  });
});
