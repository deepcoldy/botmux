import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildClosedSessionCard } from '../src/core/closed-session-card.js';
import { localCliCommandForSession } from '../src/core/local-terminal-opener.js';
import type { DaemonSession } from '../src/core/types.js';
import { __testOnly_resetBotRegistry, registerBot } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import { buildLocalCliOpenCommand } from '../src/services/local-cli-opener.js';
import {
  isolatedQoderHomeForSession,
  qoderLocalResumeConfigDirForSession,
} from '../src/services/qoder-launch-home.js';
import { qoderProjectSlug } from '../src/services/qoder-sessions.js';
import { createSession, init as initSessionStore, updateSession } from '../src/services/session-store.js';

const APP_ID = 'cli_qoder_resume';
const OWNER = 'ou_0123456789abcdef0123456789abcdef';

let root: string;
let fakeHome: string;
let previousHome: string | undefined;
let previousDataDir: string | undefined;
let previousConfigDataDir: string;
let previousQoderConfigDir: string | undefined;
let previousBotmuxSandbox: string | undefined;

function writeQoderJsonl(configDir: string, sessionId: string, workingDir: string): string {
  const projectDir = join(configDir, 'projects', qoderProjectSlug(workingDir));
  mkdirSync(projectDir, { recursive: true });
  const filePath = join(projectDir, `${sessionId}.jsonl`);
  writeFileSync(
    filePath,
    `${JSON.stringify({ type: 'workspace-directories', directories: [workingDir] })}\n`
    + `${JSON.stringify({ type: 'user', cwd: workingDir, message: { role: 'user', content: 'hello qoder' } })}\n`,
    'utf8',
  );
  return filePath;
}

function makeDs(
  nativeId: string,
  opts: {
    appId?: string;
    assistant?: boolean;
    sandbox?: boolean | 'off' | 'oncall' | 'scratch';
    readIsolation?: boolean;
    botReadIsolation?: boolean;
    botEnv?: Record<string, string>;
    botEnvUnset?: string[];
    initEnv?: Record<string, string>;
    initEnvUnset?: string[];
    omitInitConfig?: boolean;
    cliLaunchSnapshot?: DaemonSession['session']['cliLaunchSnapshot'];
    cliInstanceBinding?: DaemonSession['session']['cliInstanceBinding'];
    cliPathOverride?: string;
  } = {},
): DaemonSession {
  const appId = opts.appId ?? (opts.assistant ? `${APP_ID}_asst` : APP_ID);
  const botHome = join(root, 'bots', appId);
  const workingDir = opts.assistant
    ? join(botHome, 'users', OWNER, 'work')
    : join(root, 'work');
  mkdirSync(workingDir, { recursive: true });

  registerBot({
    larkAppId: appId,
    larkAppSecret: '',
    apiOnly: true,
    cliId: 'qodercli',
    cliPathOverride: opts.cliPathOverride ?? '/bin/echo',
    allowedUsers: [],
    sandbox: opts.sandbox,
    readIsolation: opts.botReadIsolation ?? opts.readIsolation,
    ...(opts.botEnv ? { env: opts.botEnv } : {}),
    ...(opts.botEnvUnset ? { envUnset: opts.botEnvUnset } : {}),
  });

  initSessionStore(appId, { owner: true });
  const stored = createSession(`oc_${nativeId}`, `om_${nativeId}`, 'Qoder resume', 'group', 'thread');
  Object.assign(stored, {
    larkAppId: appId,
    cliId: 'qodercli',
    cliPathOverride: opts.cliPathOverride ?? '/bin/echo',
    cliSessionId: nativeId,
    workingDir,
    backendType: 'pty',
    ...(opts.sandbox !== undefined ? { sandbox: opts.sandbox } : {}),
    ...(opts.assistant ? { assistantOwnerOpenId: OWNER } : {}),
    ...(opts.cliLaunchSnapshot ? { cliLaunchSnapshot: opts.cliLaunchSnapshot } : {}),
    ...(opts.cliInstanceBinding ? { cliInstanceBinding: opts.cliInstanceBinding } : {}),
  });
  updateSession(stored);

  return {
    session: stored,
    worker: null,
    workerPort: null,
    workerToken: null,
    larkAppId: appId,
    chatId: stored.chatId,
    chatType: 'group',
    scope: 'thread',
    spawnedAt: 0,
    cliVersion: '1.1.103',
    lastMessageAt: 0,
    hasHistory: true,
    workingDir,
    ...(opts.omitInitConfig
      ? {}
      : {
          initConfig: {
            cliId: 'qodercli',
            cliPathOverride: opts.cliPathOverride ?? '/bin/echo',
            backendType: 'pty',
            ...(opts.sandbox !== undefined ? { sandbox: opts.sandbox } : {}),
            ...(opts.readIsolation !== undefined ? { readIsolation: opts.readIsolation } : {}),
            ...(opts.initEnv !== undefined ? { env: opts.initEnv } : {}),
            ...(opts.initEnvUnset !== undefined ? { envUnset: opts.initEnvUnset } : {}),
          } as DaemonSession['initConfig'],
        }),
  } as DaemonSession;
}

function cardMarkdown(source: DaemonSession | DaemonSession['session']): string {
  const cardJson = buildClosedSessionCard(source, 'en');
  const parsed = JSON.parse(cardJson) as { elements: Array<{ tag: string; content?: string }> };
  return parsed.elements.find(el => el.tag === 'markdown')?.content ?? '';
}

/** Raw card JSON: negative assertions must cover every element, not only the first markdown block. */
function cardFullText(source: DaemonSession | DaemonSession['session']): string {
  return buildClosedSessionCard(source, 'en');
}

function allSurfaces(ds: DaemonSession): { card: string; terminal: string; opener: string } {
  const card = cardMarkdown(ds);
  const terminal = localCliCommandForSession(ds);
  expect(terminal.ok).toBe(true);
  const opener = buildLocalCliOpenCommand(ds, { mode: 'resume' });
  expect(opener.ok).toBe(true);
  return {
    card,
    terminal: terminal.ok ? terminal.command : '',
    opener: opener.ok ? opener.command : '',
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'botmux-qoder-resume-surfaces-'));
  fakeHome = join(root, 'home');
  mkdirSync(fakeHome, { recursive: true });
  previousHome = process.env.HOME;
  previousDataDir = process.env.SESSION_DATA_DIR;
  previousConfigDataDir = config.session.dataDir;
  previousQoderConfigDir = process.env.QODER_CONFIG_DIR;
  previousBotmuxSandbox = process.env.BOTMUX_SANDBOX;

  process.env.HOME = fakeHome;
  process.env.SESSION_DATA_DIR = join(root, 'data');
  config.session.dataDir = process.env.SESSION_DATA_DIR;
  delete process.env.QODER_CONFIG_DIR;
  delete process.env.BOTMUX_SANDBOX;
  __testOnly_resetBotRegistry();
});

afterEach(() => {
  try { initSessionStore('qoder-resume-cleanup'); } catch { /* best effort */ }
  __testOnly_resetBotRegistry();
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
  else process.env.SESSION_DATA_DIR = previousDataDir;
  config.session.dataDir = previousConfigDataDir;
  if (previousQoderConfigDir === undefined) delete process.env.QODER_CONFIG_DIR;
  else process.env.QODER_CONFIG_DIR = previousQoderConfigDir;
  if (previousBotmuxSandbox === undefined) delete process.env.BOTMUX_SANDBOX;
  else process.env.BOTMUX_SANDBOX = previousBotmuxSandbox;
  rmSync(root, { recursive: true, force: true });
});

describe('isolatedQoderHomeForSession', () => {
  function resolveHome(overrides: {
    larkAppId?: string;
    session?: Partial<DaemonSession['session']>;
    initConfig?: Partial<DaemonSession['initConfig']>;
    botReadIsolation?: boolean;
    botWrapperCli?: string;
    sessionDataDir?: string;
  } = {}): string | undefined {
    return isolatedQoderHomeForSession({
      larkAppId: overrides.larkAppId ?? 'cli_qoder',
      session: {
        cliId: 'qodercli',
        sandbox: true,
        backendType: 'pty',
        ...overrides.session,
      } as DaemonSession['session'],
      initConfig: overrides.initConfig as DaemonSession['initConfig'],
      cliId: 'qodercli',
      botReadIsolation: overrides.botReadIsolation,
      botWrapperCli: overrides.botWrapperCli,
      sessionDataDir: overrides.sessionDataDir ?? '/srv/bm/data',
      envSandbox: '',
    });
  }

  it('derives regular and assistant BOT_HOME qoder roots from launch facts', () => {
    expect(resolveHome()).toBe('/srv/bm/bots/cli_qoder/qoder');
    expect(resolveHome({ session: { sandbox: 'oncall' } })).toBe('/srv/bm/bots/cli_qoder/qoder');
    expect(resolveHome({
      session: { assistantOwnerOpenId: OWNER },
    })).toBe(`/srv/bm/bots/cli_qoder/users/${OWNER}/qoder`);
    expect(resolveHome({
      session: { sandbox: undefined },
      initConfig: { backendType: 'pty', readIsolation: true },
    })).toBe('/srv/bm/bots/cli_qoder/qoder');
    expect(resolveHome({
      session: { sandbox: undefined },
      botReadIsolation: true,
    })).toBe('/srv/bm/bots/cli_qoder/qoder');
  });

  it('respects explicit readIsolation: false over live botReadIsolation', () => {
    expect(resolveHome({
      session: { sandbox: undefined },
      initConfig: { backendType: 'pty', readIsolation: false },
      botReadIsolation: true,
    })).toBeUndefined();
  });

  it('returns undefined for non-sandbox, scratch, wrapper, remote, non-legacy binding, or unsafe ids', () => {
    expect(resolveHome({ session: { sandbox: false } })).toBeUndefined();
    expect(resolveHome({ session: { sandbox: 'off' } })).toBeUndefined();
    expect(resolveHome({ session: { sandbox: 'scratch' } })).toBeUndefined();
    expect(resolveHome({ botWrapperCli: 'shim' })).toBeUndefined();
    expect(resolveHome({ session: { backendType: 'riff' } })).toBeUndefined();
    expect(resolveHome({
      session: {
        cliInstanceBinding: {
          version: 1,
          source: 'pool',
          instanceId: 'i',
          cliId: 'codex',
          codexHome: '/pool',
          authMode: 'isolated',
        },
      },
    })).toBeUndefined();
    expect(resolveHome({ sessionDataDir: '' })).toBeUndefined();
    expect(resolveHome({ session: { cliId: 'codex' } })).toBeUndefined();
    expect(resolveHome({ session: { assistantOwnerOpenId: '../escape' } })).toBeUndefined();
    expect(resolveHome({ larkAppId: '../escape' })).toBeUndefined();
  });
});

describe('Qoder CLI local resume surfaces (closed card, local terminal, local CLI opener)', () => {
  it('skips QODER_CONFIG_DIR when the closed session lives in default ~/.qoder', () => {
    const ds = makeDs('qoder-default-1', { sandbox: false, readIsolation: false });
    writeQoderJsonl(join(fakeHome, '.qoder'), 'qoder-default-1', ds.workingDir);

    const { card, terminal, opener } = allSurfaces(ds);
    expect(card).toContain("--resume='qoder-default-1'");
    expect(card).not.toContain('QODER_CONFIG_DIR');
    expect(terminal).toContain("--resume='qoder-default-1'");
    expect(terminal).not.toContain('QODER_CONFIG_DIR');
    expect(opener).toBe(`cd '${ds.workingDir}' && qodercli --resume='qoder-default-1'`);
    expect(opener).not.toContain('QODER_CONFIG_DIR');
  });

  it('skips QODER_CONFIG_DIR under a symlinked $HOME when session lives in default ~/.qoder', () => {
    const linkHome = join(root, 'link-home');
    symlinkSync(fakeHome, linkHome);
    process.env.HOME = linkHome;

    const ds = makeDs('qoder-symlink-home', { sandbox: false, readIsolation: false });
    writeQoderJsonl(join(fakeHome, '.qoder'), 'qoder-symlink-home', ds.workingDir);

    const resolved = qoderLocalResumeConfigDirForSession({
      larkAppId: ds.larkAppId,
      session: ds.session,
      sessionDataDir: process.env.SESSION_DATA_DIR,
    });
    // Non-redirect default-host session: no resolver injection (the adapter
    // resolves the symlinked HOME itself).
    expect(resolved).toBeUndefined();
    const { card, terminal, opener } = allSurfaces(ds);
    expect(card).not.toContain('QODER_CONFIG_DIR');
    expect(terminal).not.toContain('QODER_CONFIG_DIR');
    expect(opener).not.toContain('QODER_CONFIG_DIR');
  });

  it('injects QODER_CONFIG_DIR=<BOT_HOME>/qoder for a readIsolation session and keeps it off host ~/.qoder', () => {
    const ds = makeDs('qoder-isolated-1', { readIsolation: true });
    const isolatedHome = join(root, 'bots', APP_ID, 'qoder');
    writeQoderJsonl(isolatedHome, 'qoder-isolated-1', ds.workingDir);
    // Even if a newer host copy exists in ~/.qoder, frozen isolation stays on BOT_HOME/qoder.
    const hostCopy = writeQoderJsonl(join(fakeHome, '.qoder'), 'qoder-isolated-1', ds.workingDir);
    const future = new Date(Date.now() + 20_000);
    utimesSync(hostCopy, future, future);
    // Plant a host auth file to verify auth paths/contents never enter resume commands.
    mkdirSync(join(isolatedHome, '.auth'), { recursive: true });
    writeFileSync(join(isolatedHome, '.auth', 'user'), 'opaque-secret-auth-blob', { mode: 0o600 });

    const expected = `QODER_CONFIG_DIR='${realpathSync(isolatedHome)}'`;
    const { card, terminal, opener } = allSurfaces(ds);
    expect(card).toContain(expected);
    expect(terminal).toContain(expected);
    expect(opener).toContain(expected);
    for (const output of [card, terminal, opener]) {
      expect(output).not.toContain('.auth');
      expect(output).not.toContain('opaque-secret-auth-blob');
    }
  });

  it('injects QODER_CONFIG_DIR=<BOT_HOME>/users/<owner>/qoder for assistantOwnerOpenId sessions', () => {
    const ds = makeDs('qoder-assistant-1', { assistant: true, readIsolation: true });
    const ownerHome = join(root, 'bots', `${APP_ID}_asst`, 'users', OWNER, 'qoder');
    writeQoderJsonl(ownerHome, 'qoder-assistant-1', ds.workingDir);
    const hostCopy = writeQoderJsonl(join(fakeHome, '.qoder'), 'qoder-assistant-1', ds.workingDir);
    const future = new Date(Date.now() + 10_000);
    utimesSync(hostCopy, future, future);

    const expected = `QODER_CONFIG_DIR='${realpathSync(ownerHome)}'`;
    const { card, terminal, opener } = allSurfaces(ds);
    expect(card).toContain(expected);
    expect(terminal).toContain(expected);
    expect(opener).toContain(expected);

    // Persisted closed Session (no live initConfig) resolves the same owner home.
    const persistedCard = cardMarkdown(ds.session);
    expect(persistedCard).toContain(expected);
  });

  it('injects explicit botCfg.env.QODER_CONFIG_DIR without leaking PAT or other secrets', () => {
    const customDir = join(root, "custom qoder's home");
    mkdirSync(customDir, { recursive: true });
    const ds = makeDs('qoder-explicit-env', {
      sandbox: false,
      readIsolation: false,
      omitInitConfig: true,
      botEnv: {
        QODER_CONFIG_DIR: customDir,
        QODER_PERSONAL_ACCESS_TOKEN: 'pat-super-secret',
        SECRET_TOKEN: 'do-not-leak',
      },
    });
    writeQoderJsonl(customDir, 'qoder-explicit-env', ds.workingDir);

    const escaped = realpathSync(customDir).replace(/'/g, "'\\''");
    const expected = `QODER_CONFIG_DIR='${escaped}'`;
    const { card, terminal, opener } = allSurfaces(ds);
    expect(card).toContain(expected);
    expect(terminal).toContain(expected);
    expect(opener).toContain(expected);
    for (const output of [card, terminal, opener]) {
      expect(output).not.toContain('pat-super-secret');
      expect(output).not.toContain('do-not-leak');
    }
  });

  it('emits env -u QODER_CONFIG_DIR when envUnset removes an ambient QODER_CONFIG_DIR', () => {
    process.env.QODER_CONFIG_DIR = join(root, 'ambient-qoder');
    const ds = makeDs('qoder-env-unset', {
      sandbox: false,
      readIsolation: false,
      initEnv: {},
      initEnvUnset: ['QODER_CONFIG_DIR'],
    });
    writeQoderJsonl(join(fakeHome, '.qoder'), 'qoder-env-unset', ds.workingDir);

    const { card, terminal, opener } = allSurfaces(ds);
    expect(card).toContain('env -u QODER_CONFIG_DIR');
    expect(card).not.toContain('ambient-qoder');
    expect(terminal).toContain('exec env -u QODER_CONFIG_DIR');
    expect(terminal).not.toContain('ambient-qoder');
    expect(opener).toContain("env -u QODER_CONFIG_DIR qodercli --resume='qoder-env-unset'");
    expect(opener).not.toContain('ambient-qoder');
  });

  it('does not reapply botCfg.env.QODER_CONFIG_DIR when skipBotSet applies (cliLaunchSnapshot or cliInstanceBinding)', () => {
    const customDir = join(root, 'bot-default-qoder');
    const snapshotDs = makeDs('qoder-skip-snapshot', {
      sandbox: false,
      readIsolation: false,
      omitInitConfig: true,
      botEnv: { QODER_CONFIG_DIR: customDir },
      cliLaunchSnapshot: { version: 1, state: 'resolved', entryId: 'qodercli', cliId: 'qodercli' },
    });
    const snapshotSurfaces = allSurfaces(snapshotDs);
    for (const output of [snapshotSurfaces.card, snapshotSurfaces.terminal, snapshotSurfaces.opener]) {
      expect(output).not.toContain('QODER_CONFIG_DIR');
      expect(output).not.toContain('bot-default-qoder');
    }

    const bindingDs = makeDs('qoder-skip-binding', {
      appId: `${APP_ID}_binding`,
      sandbox: true,
      omitInitConfig: true,
      botEnv: { QODER_CONFIG_DIR: customDir },
      cliInstanceBinding: {
        version: 1,
        source: 'pool',
        instanceId: 'inst-1',
        cliId: 'qodercli',
        codexHome: '/pool/qoder',
        authMode: 'isolated',
      },
    });
    const bindingSurfaces = allSurfaces(bindingDs);
    for (const output of [bindingSurfaces.card, bindingSurfaces.terminal, bindingSurfaces.opener]) {
      expect(output).not.toContain('QODER_CONFIG_DIR');
      expect(output).not.toContain('bot-default-qoder');
      expect(output).not.toContain(join(root, 'bots'));
    }
  });

  it('discovers a persisted session stored only in <BOT_HOME>/qoder via qoderResumeTargetExists fallback', () => {
    const ds = makeDs('qoder-disk-fallback', {
      sandbox: false,
      readIsolation: false,
      omitInitConfig: true,
    });
    const botQoder = join(root, 'bots', APP_ID, 'qoder');
    writeQoderJsonl(botQoder, 'qoder-disk-fallback', ds.workingDir);

    const expected = `QODER_CONFIG_DIR='${realpathSync(botQoder)}'`;
    expect(cardMarkdown(ds.session)).toContain(expected);
    const { terminal, opener } = allSurfaces(ds);
    expect(terminal).toContain(expected);
    expect(opener).toContain(expected);
  });

  it('breaks ties between <BOT_HOME>/qoder and default ~/.qoder by newest mtime on non-frozen rows', () => {
    const ds = makeDs('qoder-mtime-tie', {
      sandbox: false,
      readIsolation: false,
      omitInitConfig: true,
    });
    const botQoder = join(root, 'bots', APP_ID, 'qoder');
    const hostCopy = writeQoderJsonl(join(fakeHome, '.qoder'), 'qoder-mtime-tie', ds.workingDir);
    const botCopy = writeQoderJsonl(botQoder, 'qoder-mtime-tie', ds.workingDir);

    const resolveRoot = () => qoderLocalResumeConfigDirForSession({
      larkAppId: ds.larkAppId,
      session: ds.session,
      sessionDataDir: process.env.SESSION_DATA_DIR,
    });
    // Bot copy strictly newer -> selects <BOT_HOME>/qoder.
    const older = new Date(Date.now() - 10_000);
    const newer = new Date(Date.now() + 10_000);
    utimesSync(hostCopy, older, older);
    utimesSync(botCopy, newer, newer);
    expect(resolveRoot()).toBe(realpathSync(botQoder));

    // Host default ~/.qoder strictly newer -> no resolver injection (undefined;
    // the adapter keeps the default host root).
    utimesSync(botCopy, older, older);
    utimesSync(hostCopy, newer, newer);
    expect(resolveRoot()).toBeUndefined();
  });

  it('P2-2: suppresses exact-resume on all three surfaces when the isolated chain is a symlink', () => {
    const ds = makeDs('qoder-symlink-attack', { readIsolation: true });
    const botHome = join(root, 'bots', APP_ID);
    const outsideTarget = join(root, 'outside-secret');
    mkdirSync(botHome, { recursive: true });
    mkdirSync(outsideTarget, { recursive: true });
    writeQoderJsonl(outsideTarget, 'qoder-symlink-attack', ds.workingDir);
    symlinkSync(outsideTarget, join(botHome, 'qoder'));
    // A valid host copy exists too; it must NOT become the silent fallback.
    writeQoderJsonl(join(fakeHome, '.qoder'), 'qoder-symlink-attack', ds.workingDir);

    const resolved = qoderLocalResumeConfigDirForSession({
      larkAppId: ds.larkAppId,
      session: ds.session,
      initConfig: ds.initConfig,
      botReadIsolation: true,
      sessionDataDir: process.env.SESSION_DATA_DIR,
    });
    expect(resolved).toBeNull();

    const card = cardMarkdown(ds);
    const terminal = localCliCommandForSession(ds);
    const opener = buildLocalCliOpenCommand(ds, { mode: 'resume' });

    // The card must not offer the executable exact resume at all.
    expect(card).not.toContain("--resume='qoder-symlink-attack'");
    expect(card).not.toContain('outside-secret');
    expect(card).not.toContain('QODER_CONFIG_DIR=');
    // The terminal surface falls back to an ordinary launch command (no exact resume).
    expect(terminal.ok).toBe(true);
    if (terminal.ok) expect(terminal.command).not.toContain('--resume=');
    // The macOS opener returns an explicit suppression error.
    expect(opener.ok).toBe(false);
    if (!opener.ok) expect(opener.error).toBe('missing_resume_id');
  });

  it('P2-1: redirected session with only a legacy host transcript resumes from the verified host root', () => {
    const ds = makeDs('qoder-legacy-fallback', { readIsolation: true });
    // No <BOT_HOME>/qoder transcript; the pre-isolation session lives in the host root.
    writeQoderJsonl(join(fakeHome, '.qoder'), 'qoder-legacy-fallback', ds.workingDir);
    const expected = `QODER_CONFIG_DIR='${realpathSync(join(fakeHome, '.qoder'))}'`;
    const { card, terminal, opener } = allSurfaces(ds);
    expect(card).toContain(expected);
    expect(terminal).toContain(expected);
    expect(opener).toContain(expected);
    expect(card).not.toContain(join(root, 'bots'));
  });

  it('suppresses exact-resume on all surfaces when a redirected session has no valid target anywhere', () => {
    const ds = makeDs('qoder-no-target', { readIsolation: true });
    const card = cardMarkdown(ds);
    const terminal = localCliCommandForSession(ds);
    const opener = buildLocalCliOpenCommand(ds, { mode: 'resume' });
    expect(card).not.toContain("--resume='qoder-no-target'");
    expect(card).not.toContain('QODER_CONFIG_DIR=');
    expect(terminal.ok).toBe(true);
    if (terminal.ok) expect(terminal.command).not.toContain('--resume=');
    expect(opener.ok).toBe(false);
    if (!opener.ok) expect(opener.error).toBe('missing_resume_id');
  });

  it('executes the built local terminal resume command in /bin/sh with envUnset and explicit QODER_CONFIG_DIR', () => {
    const execDir = join(root, 'bin');
    mkdirSync(execDir, { recursive: true });
    const fakeQoder = join(execDir, 'qodercli');
    writeFileSync(
      fakeQoder,
      `#!/bin/sh
if [ "\${QODER_CONFIG_DIR+x}" = x ]; then
  printf 'QODER_CONFIG_DIR=%s|ARGS=%s\\n' "$QODER_CONFIG_DIR" "$*"
else
  printf 'QODER_CONFIG_DIR_UNSET|ARGS=%s\\n' "$*"
fi
`,
      { mode: 0o700 },
    );
    chmodSync(fakeQoder, 0o700);

    const ambient = join(root, 'ambient');
    const explicit = join(root, 'explicit');

    const unsetDs = makeDs('qoder-shell-unset', {
      appId: `${APP_ID}_sh_unset`,
      sandbox: false,
      readIsolation: false,
      cliPathOverride: fakeQoder,
      initEnv: {},
      initEnvUnset: ['QODER_CONFIG_DIR'],
    });
    const unsetCmd = localCliCommandForSession(unsetDs);
    expect(unsetCmd.ok).toBe(true);
    const unsetOut = spawnSync('/bin/sh', ['-c', unsetCmd.ok ? unsetCmd.command : ''], {
      env: { ...process.env, QODER_CONFIG_DIR: ambient },
      encoding: 'utf8',
    });
    expect(unsetOut.status).toBe(0);
    expect(unsetOut.stdout.trim()).toBe('QODER_CONFIG_DIR_UNSET|ARGS=--resume=qoder-shell-unset');

    const explicitDs = makeDs('qoder-shell-explicit', {
      appId: `${APP_ID}_sh_explicit`,
      sandbox: false,
      readIsolation: false,
      cliPathOverride: fakeQoder,
      initEnv: { QODER_CONFIG_DIR: explicit },
      initEnvUnset: ['QODER_CONFIG_DIR'],
    });
    const explicitCmd = localCliCommandForSession(explicitDs);
    expect(explicitCmd.ok).toBe(true);
    const explicitOut = spawnSync('/bin/sh', ['-c', explicitCmd.ok ? explicitCmd.command : ''], {
      env: { ...process.env, QODER_CONFIG_DIR: ambient },
      encoding: 'utf8',
    });
    expect(explicitOut.status).toBe(0);
    expect(explicitOut.stdout.trim()).toBe(`QODER_CONFIG_DIR=${explicit}|ARGS=--resume=qoder-shell-explicit`);
  });

  function expectAllSurfacesSuppress(ds: DaemonSession, nativeId: string): void {
    const card = cardFullText(ds);
    const terminal = localCliCommandForSession(ds);
    const opener = buildLocalCliOpenCommand(ds, { mode: 'resume' });
    // Prefix-agnostic: the card may rewrite the executable token to the frozen path.
    expect(card).not.toContain(`--resume='${nativeId}'`);
    expect(card).not.toContain('QODER_CONFIG_DIR=');
    expect(terminal.ok).toBe(true);
    if (terminal.ok) expect(terminal.command).not.toContain('--resume=');
    expect(opener.ok).toBe(false);
    if (!opener.ok) expect(opener.error).toBe('missing_resume_id');
  }

  it('P2-B shape 1: initConfig without readIsolation + live bot readIsolation suppresses on all surfaces', () => {
    // initConfig object exists but does not freeze readIsolation; the live bot
    // has readIsolation=true; neither root holds a transcript.
    const ds = makeDs('p2b-shape1', { botReadIsolation: true });
    expect(ds.initConfig).toBeDefined();
    expect(ds.initConfig?.readIsolation).toBeUndefined();
    expectAllSurfacesSuppress(ds, 'p2b-shape1');
  });

  it('P2-B shape 2: no initConfig + session.sandbox=false + live bot readIsolation suppresses on all surfaces', () => {
    const ds = makeDs('p2b-shape2', { sandbox: false, botReadIsolation: true, omitInitConfig: true });
    expect(ds.initConfig).toBeUndefined();
    expect(ds.session.sandbox).toBe(false);
    expectAllSurfacesSuppress(ds, 'p2b-shape2');
  });

  it('P2-B positive: live bot readIsolation reaches all surfaces for a sandbox-off no-initConfig session with an isolated transcript', () => {
    const ds = makeDs('p2b-positive', { sandbox: false, botReadIsolation: true, omitInitConfig: true });
    const isolatedHome = join(root, 'bots', APP_ID, 'qoder');
    writeQoderJsonl(isolatedHome, 'p2b-positive', ds.workingDir);
    const expected = `QODER_CONFIG_DIR='${realpathSync(isolatedHome)}'`;
    const { card, terminal, opener } = allSurfaces(ds);
    expect(card).toContain(expected);
    expect(terminal).toContain(expected);
    expect(opener).toContain(expected);
  });

  it('P2-A adopt: opener uses the adopt-aware native id and selects the root holding that transcript', () => {
    const ds = makeDs('stale-prior-native', { readIsolation: true });
    const adoptId = 'current-adopt-native';
    ds.adoptedFrom = { sessionId: adoptId, cwd: ds.workingDir } as DaemonSession['adoptedFrom'];
    ds.session.adoptedFrom = { sessionId: adoptId, cwd: ds.workingDir } as DaemonSession['session']['adoptedFrom'];
    const botQoder = join(root, 'bots', APP_ID, 'qoder');
    writeQoderJsonl(botQoder, 'stale-prior-native', ds.workingDir);
    const hostQoder = join(fakeHome, '.qoder');
    writeQoderJsonl(hostQoder, adoptId, ds.workingDir);

    const opener = buildLocalCliOpenCommand(ds, { mode: 'resume' });
    expect(opener.ok).toBe(true);
    if (opener.ok) {
      expect(opener.command).toContain(`--resume='${adoptId}'`);
      expect(opener.command).toContain(`QODER_CONFIG_DIR='${realpathSync(hostQoder)}'`);
      expect(opener.command).not.toContain('stale-prior-native');
      expect(opener.command).not.toContain(join(root, 'bots'));
    }
  });

  it('P2-A live cwd: terminal probes the live cwd and selects the root with the current-cwd transcript', () => {
    const ds = makeDs('qoder-live-cwd', { readIsolation: true });
    const oldCwd = join(root, 'old-work');
    const newCwd = join(root, 'new-work');
    mkdirSync(oldCwd, { recursive: true });
    mkdirSync(newCwd, { recursive: true });
    ds.session.workingDir = oldCwd;
    ds.workingDir = newCwd;
    const botQoder = join(root, 'bots', APP_ID, 'qoder');
    writeQoderJsonl(botQoder, 'qoder-live-cwd', oldCwd);
    const hostQoder = join(fakeHome, '.qoder');
    writeQoderJsonl(hostQoder, 'qoder-live-cwd', newCwd);

    const terminal = localCliCommandForSession(ds);
    expect(terminal.ok).toBe(true);
    if (terminal.ok) {
      expect(terminal.command).toContain(newCwd);
      expect(terminal.command).toContain(`QODER_CONFIG_DIR='${realpathSync(hostQoder)}'`);
      expect(terminal.command).not.toContain(realpathSync(botQoder));
    }
  });
});
