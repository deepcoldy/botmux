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
import { atomcodeLocalResumeHomeForSession } from '../src/services/atomcode-launch-home.js';
import { buildLocalCliOpenCommand } from '../src/services/local-cli-opener.js';
import { createSession, init as initSessionStore, updateSession } from '../src/services/session-store.js';

const APP_ID = 'cli_atom_resume';
const OWNER = 'ou_0123456789abcdef0123456789abcdef';

let root: string;
let fakeHome: string;
let previousHome: string | undefined;
let previousDataDir: string | undefined;
let previousConfigDataDir: string;
let previousAtomcodeHome: string | undefined;
let previousBotmuxSandbox: string | undefined;

function writeIndex(dataDir: string, nativeId: string, workingDir: string, bucketName = 'bucket-test'): string {
  const bucket = join(dataDir, 'sessions', bucketName);
  mkdirSync(bucket, { recursive: true });
  const path = join(bucket, `${nativeId}.index`);
  writeFileSync(path, JSON.stringify({ v: 1, id: nativeId, working_dir: workingDir, turn_stats: [] }));
  return path;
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

  const effectiveSandbox = opts.sandbox;
  registerBot({
    larkAppId: appId,
    larkAppSecret: '',
    apiOnly: true,
    cliId: 'atomcode',
    cliPathOverride: opts.cliPathOverride ?? '/bin/echo',
    allowedUsers: [],
    ...(effectiveSandbox !== undefined ? { sandbox: effectiveSandbox } : {}),
    readIsolation: opts.botReadIsolation ?? opts.readIsolation,
    ...(opts.botEnv ? { env: opts.botEnv } : {}),
    ...(opts.botEnvUnset ? { envUnset: opts.botEnvUnset } : {}),
  });

  initSessionStore(appId, { owner: true });
  const stored = createSession(`oc_${nativeId}`, `om_${nativeId}`, 'AtomCode resume', 'group', 'thread');
  Object.assign(stored, {
    larkAppId: appId,
    cliId: 'atomcode',
    cliPathOverride: opts.cliPathOverride ?? '/bin/echo',
    cliSessionId: `acp-${nativeId}`,
    workingDir,
    backendType: 'pty',
    ...(effectiveSandbox !== undefined ? { sandbox: effectiveSandbox } : {}),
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
    cliVersion: '5.2.9',
    lastMessageAt: 0,
    hasHistory: true,
    workingDir,
    ...(opts.omitInitConfig
      ? {}
      : {
          initConfig: {
            cliId: 'atomcode',
            cliPathOverride: opts.cliPathOverride ?? '/bin/echo',
            backendType: 'pty',
            ...(effectiveSandbox !== undefined ? { sandbox: effectiveSandbox } : {}),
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

function expectAllSurfacesSuppress(ds: DaemonSession, nativeId: string, forbiddenSubstrings: string[] = []): void {
  const card = cardFullText(ds);
  const terminal = localCliCommandForSession(ds);
  const opener = buildLocalCliOpenCommand(ds, { mode: 'resume' });

  expect(card).not.toContain(`resume '${nativeId}'`);
  expect(card).not.toContain('ATOMCODE_HOME=');
  expect(terminal.ok).toBe(true);
  if (terminal.ok) {
    expect(terminal.mode).toBe('launch');
    expect(terminal.command).not.toContain(`resume '${nativeId}'`);
    expect(terminal.command).not.toContain('ATOMCODE_HOME=');
  }
  expect(opener.ok).toBe(false);
  if (!opener.ok) expect(opener.error).toBe('missing_resume_id');

  for (const forbidden of forbiddenSubstrings) {
    expect(card).not.toContain(forbidden);
    if (terminal.ok) expect(terminal.command).not.toContain(forbidden);
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-resume-surfaces-'));
  fakeHome = join(root, 'home');
  mkdirSync(fakeHome, { recursive: true });
  previousHome = process.env.HOME;
  previousDataDir = process.env.SESSION_DATA_DIR;
  previousConfigDataDir = config.session.dataDir;
  previousAtomcodeHome = process.env.ATOMCODE_HOME;
  previousBotmuxSandbox = process.env.BOTMUX_SANDBOX;

  process.env.HOME = fakeHome;
  process.env.SESSION_DATA_DIR = join(root, 'data');
  config.session.dataDir = process.env.SESSION_DATA_DIR;
  delete process.env.ATOMCODE_HOME;
  delete process.env.BOTMUX_SANDBOX;
  __testOnly_resetBotRegistry();
});

afterEach(() => {
  try { initSessionStore('atomcode-resume-cleanup'); } catch { /* best effort */ }
  __testOnly_resetBotRegistry();
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
  else process.env.SESSION_DATA_DIR = previousDataDir;
  config.session.dataDir = previousConfigDataDir;
  if (previousAtomcodeHome === undefined) delete process.env.ATOMCODE_HOME;
  else process.env.ATOMCODE_HOME = previousAtomcodeHome;
  if (previousBotmuxSandbox === undefined) delete process.env.BOTMUX_SANDBOX;
  else process.env.BOTMUX_SANDBOX = previousBotmuxSandbox;
  rmSync(root, { recursive: true, force: true });
});

describe('AtomCode local resume surfaces (closed card, local terminal, local CLI opener)', () => {
  it('skips ATOMCODE_HOME when a non-sandbox session lives in default ~/.atomcode', () => {
    const ds = makeDs('atom-default-1', { sandbox: false, readIsolation: false });
    writeIndex(join(fakeHome, '.atomcode'), 'atom-default-1', ds.workingDir);

    const { card, terminal, opener } = allSurfaces(ds);
    expect(card).toContain("resume 'atom-default-1'");
    expect(card).not.toContain('ATOMCODE_HOME');
    expect(terminal).toContain("resume 'atom-default-1'");
    expect(terminal).not.toContain('ATOMCODE_HOME');
    expect(opener).toBe(`cd '${ds.workingDir}' && atomcode resume 'atom-default-1'`);
    expect(opener).not.toContain('ATOMCODE_HOME');
  });

  it('skips ATOMCODE_HOME under a symlinked $HOME when session lives in default ~/.atomcode', () => {
    const linkHome = join(root, 'link-home');
    symlinkSync(fakeHome, linkHome);
    process.env.HOME = linkHome;

    const ds = makeDs('atom-symlink-home', { sandbox: false, readIsolation: false });
    writeIndex(join(fakeHome, '.atomcode'), 'atom-symlink-home', ds.workingDir);

    const resolved = atomcodeLocalResumeHomeForSession({
      larkAppId: ds.larkAppId,
      session: ds.session,
      sessionDataDir: process.env.SESSION_DATA_DIR,
    });
    expect(resolved).toBeUndefined();
    const { card, terminal, opener } = allSurfaces(ds);
    expect(card).not.toContain('ATOMCODE_HOME');
    expect(terminal).not.toContain('ATOMCODE_HOME');
    expect(opener).not.toContain('ATOMCODE_HOME');
  });

  it('exports the isolated BOT_HOME on all three surfaces and keeps it off a newer host copy without leaking auth.toml', () => {
    const hostHome = join(root, 'host-atomcode');
    process.env.ATOMCODE_HOME = hostHome;

    const ds = makeDs('shared-native', { sandbox: true });
    const isolatedHome = join(root, 'bots', APP_ID, 'atomcode');
    writeIndex(isolatedHome, 'shared-native', ds.workingDir);
    const hostCopy = writeIndex(hostHome, 'shared-native', ds.workingDir);
    const future = new Date(Date.now() + 20_000);
    utimesSync(hostCopy, future, future);

    // Plant an auth.toml secret inside the isolated home to prove auth files/contents never enter commands.
    writeFileSync(join(isolatedHome, 'auth.toml'), 'token = "atom-secret-pat-value"\n', { mode: 0o600 });

    const expected = `ATOMCODE_HOME='${realpathSync(isolatedHome)}'`;
    const { card, terminal, opener } = allSurfaces(ds);
    expect(card).toContain(expected);
    expect(terminal).toContain(expected);
    expect(opener).toContain(expected);
    for (const output of [card, terminal, opener]) {
      expect(output).not.toContain('host-atomcode');
      expect(output).not.toContain('auth.toml');
      expect(output).not.toContain('atom-secret-pat-value');
    }
  });

  it('uses the assistant owner root on all three surfaces (and persisted Session) and never a newer host copy', () => {
    const hostHome = join(root, 'host-atomcode');
    process.env.ATOMCODE_HOME = hostHome;

    const ds = makeDs('assistant-native', { assistant: true, sandbox: true });
    const ownerHome = join(root, 'bots', `${APP_ID}_asst`, 'users', OWNER, 'atomcode');
    writeIndex(ownerHome, 'assistant-native', ds.workingDir);
    const hostCopy = writeIndex(hostHome, 'assistant-native', ds.workingDir);
    const future = new Date(Date.now() + 10_000);
    utimesSync(hostCopy, future, future);

    const expected = `ATOMCODE_HOME='${realpathSync(ownerHome)}'`;
    const { card, terminal, opener } = allSurfaces(ds);
    expect(card).toContain(expected);
    expect(terminal).toContain(expected);
    expect(opener).toContain(expected);
    for (const output of [card, terminal, opener]) {
      expect(output).not.toContain('host-atomcode');
    }

    // Persisted closed Session (no live initConfig) resolves the same owner home.
    const persistedCard = cardMarkdown(ds.session);
    expect(persistedCard).toContain(expected);
  });

  it('keeps a non-sandbox session on its actual explicit host home across all three surfaces', () => {
    const hostHome = join(root, 'host-atomcode');
    process.env.ATOMCODE_HOME = hostHome;

    const ds = makeDs('host-native', { sandbox: false, readIsolation: false });
    writeIndex(hostHome, 'host-native', ds.workingDir);
    const expected = `ATOMCODE_HOME='${realpathSync(hostHome)}'`;
    const { card, terminal, opener } = allSurfaces(ds);
    expect(card).toContain(expected);
    expect(terminal).toContain(expected);
    expect(opener).toContain(expected);
    for (const output of [card, terminal, opener]) {
      expect(output).not.toContain(join(root, 'bots'));
    }
  });

  it('injects explicit botCfg.env.ATOMCODE_HOME without leaking PAT or other secrets', () => {
    const customDir = join(root, "custom atomcode's home");
    mkdirSync(customDir, { recursive: true });
    const ds = makeDs('atom-explicit-env', {
      sandbox: false,
      readIsolation: false,
      omitInitConfig: true,
      botEnv: {
        ATOMCODE_HOME: customDir,
        ATOMCODE_API_KEY: 'pat-super-secret',
        SECRET_TOKEN: 'do-not-leak',
      },
    });
    writeIndex(customDir, 'atom-explicit-env', ds.workingDir);

    const escaped = realpathSync(customDir).replace(/'/g, "'\\''");
    const expected = `ATOMCODE_HOME='${escaped}'`;
    const { card, terminal, opener } = allSurfaces(ds);
    expect(card).toContain(expected);
    expect(terminal).toContain(expected);
    expect(opener).toContain(expected);
    for (const output of [card, terminal, opener]) {
      expect(output).not.toContain('pat-super-secret');
      expect(output).not.toContain('do-not-leak');
    }
  });

  it('emits env -u ATOMCODE_HOME when envUnset removes an ambient ATOMCODE_HOME', () => {
    process.env.ATOMCODE_HOME = join(root, 'ambient-atomcode');
    const ds = makeDs('atom-env-unset', {
      sandbox: false,
      readIsolation: false,
      initEnv: {},
      initEnvUnset: ['ATOMCODE_HOME'],
    });
    writeIndex(join(fakeHome, '.atomcode'), 'atom-env-unset', ds.workingDir);

    const { card, terminal, opener } = allSurfaces(ds);
    expect(card).toContain('env -u ATOMCODE_HOME');
    expect(card).not.toContain('ambient-atomcode');
    expect(terminal).toContain('exec env -u ATOMCODE_HOME');
    expect(terminal).not.toContain('ambient-atomcode');
    expect(opener).toContain("env -u ATOMCODE_HOME atomcode resume 'atom-env-unset'");
    expect(opener).not.toContain('ambient-atomcode');
  });

  it('does not reapply botCfg.env.ATOMCODE_HOME when skipBotSet applies (cliLaunchSnapshot or cliInstanceBinding)', () => {
    const customDir = join(root, 'bot-default-atomcode');
    const snapshotDs = makeDs('atom-skip-snapshot', {
      sandbox: false,
      readIsolation: false,
      omitInitConfig: true,
      botEnv: { ATOMCODE_HOME: customDir },
      cliLaunchSnapshot: { version: 1, state: 'resolved', entryId: 'atomcode', cliId: 'atomcode' },
    });
    writeIndex(customDir, 'atom-skip-snapshot', snapshotDs.workingDir);
    const snapshotSurfaces = allSurfaces(snapshotDs);
    for (const output of [snapshotSurfaces.card, snapshotSurfaces.terminal, snapshotSurfaces.opener]) {
      expect(output).not.toContain('ATOMCODE_HOME');
      expect(output).not.toContain('bot-default-atomcode');
    }

    const bindingDs = makeDs('atom-skip-binding', {
      appId: `${APP_ID}_binding`,
      sandbox: true,
      omitInitConfig: true,
      botEnv: { ATOMCODE_HOME: customDir },
      cliInstanceBinding: {
        version: 1,
        source: 'pool',
        instanceId: 'inst-1',
        cliId: 'atomcode',
        codexHome: '/pool/atomcode',
        authMode: 'isolated',
      },
    });
    const bindingSurfaces = allSurfaces(bindingDs);
    for (const output of [bindingSurfaces.card, bindingSurfaces.terminal, bindingSurfaces.opener]) {
      expect(output).not.toContain('ATOMCODE_HOME');
      expect(output).not.toContain('bot-default-atomcode');
      expect(output).not.toContain(join(root, 'bots'));
    }
  });

  it('discovers a persisted non-sandbox session stored only in <BOT_HOME>/atomcode and breaks ties by mtime', () => {
    const ds = makeDs('atom-disk-fallback', {
      sandbox: false,
      readIsolation: false,
      omitInitConfig: true,
    });
    const botAtom = join(root, 'bots', APP_ID, 'atomcode');
    const botCopy = writeIndex(botAtom, 'atom-disk-fallback', ds.workingDir);

    const expected = `ATOMCODE_HOME='${realpathSync(botAtom)}'`;
    expect(cardMarkdown(ds.session)).toContain(expected);
    const { terminal, opener } = allSurfaces(ds);
    expect(terminal).toContain(expected);
    expect(opener).toContain(expected);

    // Add default ~/.atomcode copy and verify mtime tie-break.
    const hostCopy = writeIndex(join(fakeHome, '.atomcode'), 'atom-disk-fallback', ds.workingDir);
    const resolveRoot = () => atomcodeLocalResumeHomeForSession({
      larkAppId: ds.larkAppId,
      session: ds.session,
      sessionDataDir: process.env.SESSION_DATA_DIR,
    });

    const older = new Date(Date.now() - 10_000);
    const newer = new Date(Date.now() + 10_000);
    utimesSync(hostCopy, older, older);
    utimesSync(botCopy, newer, newer);
    expect(resolveRoot()).toBe(realpathSync(botAtom));

    utimesSync(botCopy, older, older);
    utimesSync(hostCopy, newer, newer);
    expect(resolveRoot()).toBeUndefined();
  });

  it('reaches all three surfaces via live botReadIsolation fallback and honors explicit initConfig.readIsolation: false', () => {
    // Shape 1: initConfig exists without readIsolation; live bot has readIsolation=true.
    const ds1 = makeDs('atom-live-ri-1', { botReadIsolation: true });
    const isolated1 = join(root, 'bots', APP_ID, 'atomcode');
    writeIndex(isolated1, 'atom-live-ri-1', ds1.workingDir);
    const expected1 = `ATOMCODE_HOME='${realpathSync(isolated1)}'`;
    const s1 = allSurfaces(ds1);
    expect(s1.card).toContain(expected1);
    expect(s1.terminal).toContain(expected1);
    expect(s1.opener).toContain(expected1);

    // Shape 2: no initConfig + sandbox=false + live bot readIsolation=true.
    const ds2 = makeDs('atom-live-ri-2', {
      appId: `${APP_ID}_ri2`,
      sandbox: false,
      botReadIsolation: true,
      omitInitConfig: true,
    });
    const isolated2 = join(root, 'bots', `${APP_ID}_ri2`, 'atomcode');
    writeIndex(isolated2, 'atom-live-ri-2', ds2.workingDir);
    const expected2 = `ATOMCODE_HOME='${realpathSync(isolated2)}'`;
    const s2 = allSurfaces(ds2);
    expect(s2.card).toContain(expected2);
    expect(s2.terminal).toContain(expected2);
    expect(s2.opener).toContain(expected2);

    // Explicit initConfig.readIsolation: false overrides live botReadIsolation: true.
    const ds3 = makeDs('atom-live-ri-off', {
      appId: `${APP_ID}_ri_off`,
      readIsolation: false,
      botReadIsolation: true,
    });
    writeIndex(join(fakeHome, '.atomcode'), 'atom-live-ri-off', ds3.workingDir);
    const s3 = allSurfaces(ds3);
    for (const output of [s3.card, s3.terminal, s3.opener]) {
      expect(output).not.toContain('ATOMCODE_HOME');
      expect(output).not.toContain(join(root, 'bots'));
    }
  });

  describe.skipIf(process.platform === 'win32')('untrusted symlink / non-directory chain fail-closed guard', () => {
    it('positive control: real directory chain succeeds on all three surfaces', () => {
      const ds = makeDs('atom-chain-real', { readIsolation: true });
      const isolatedHome = join(root, 'bots', APP_ID, 'atomcode');
      writeIndex(isolatedHome, 'atom-chain-real', ds.workingDir);

      const expected = `ATOMCODE_HOME='${realpathSync(isolatedHome)}'`;
      const { card, terminal, opener } = allSurfaces(ds);
      expect(card).toContain(expected);
      expect(terminal).toContain(expected);
      expect(opener).toContain(expected);
    });

    it('suppresses exact-resume on all three surfaces when <BOT_HOME>/atomcode is a symlink (even with valid host copy)', () => {
      const ds = makeDs('atom-sym-leaf', { readIsolation: true });
      const botHome = join(root, 'bots', APP_ID);
      const outsideTarget = join(root, 'outside-secret');
      mkdirSync(botHome, { recursive: true });
      mkdirSync(outsideTarget, { recursive: true });
      writeIndex(outsideTarget, 'atom-sym-leaf', ds.workingDir);
      symlinkSync(outsideTarget, join(botHome, 'atomcode'));
      // Valid host copy MUST NOT become a silent fallback.
      writeIndex(join(fakeHome, '.atomcode'), 'atom-sym-leaf', ds.workingDir);
      process.env.ATOMCODE_HOME = join(root, 'host-fallback');
      writeIndex(process.env.ATOMCODE_HOME, 'atom-sym-leaf', ds.workingDir);

      const resolved = atomcodeLocalResumeHomeForSession({
        larkAppId: ds.larkAppId,
        session: ds.session,
        initConfig: ds.initConfig,
        botReadIsolation: true,
        sessionDataDir: process.env.SESSION_DATA_DIR,
      });
      expect(resolved).toBeNull();
      expectAllSurfacesSuppress(ds, 'atom-sym-leaf', ['outside-secret', 'host-fallback']);
    });

    it('suppresses exact-resume on all three surfaces when <BOT_HOME>/atomcode is a regular file (non-directory)', () => {
      const ds = makeDs('atom-non-dir', { readIsolation: true });
      const botHome = join(root, 'bots', APP_ID);
      mkdirSync(botHome, { recursive: true });
      writeFileSync(join(botHome, 'atomcode'), 'not-a-directory');
      writeIndex(join(fakeHome, '.atomcode'), 'atom-non-dir', ds.workingDir);

      expectAllSurfacesSuppress(ds, 'atom-non-dir');
    });

    it('suppresses exact-resume on all three surfaces when <BOT_HOME> itself is a symlink', () => {
      const appId = `${APP_ID}_sym_bot`;
      const ds = makeDs('atom-sym-bot', { appId, readIsolation: true });
      const botsRoot = join(root, 'bots');
      const outsideBot = join(root, 'outside-bot');
      mkdirSync(botsRoot, { recursive: true });
      writeIndex(join(outsideBot, 'atomcode'), 'atom-sym-bot', ds.workingDir);
      symlinkSync(outsideBot, join(botsRoot, appId));
      writeIndex(join(fakeHome, '.atomcode'), 'atom-sym-bot', ds.workingDir);

      expectAllSurfacesSuppress(ds, 'atom-sym-bot', ['outside-bot']);
    });

    it('suppresses exact-resume on all three surfaces when <BOT_HOME>/atomcode/sessions is a symlink', () => {
      const appId = `${APP_ID}_sym_sess`;
      const ds = makeDs('atom-sym-sess', { appId, readIsolation: true });
      const outsideAtom = join(root, 'outside-sessions-home');
      writeIndex(outsideAtom, 'atom-sym-sess', ds.workingDir);
      const botAtom = join(root, 'bots', appId, 'atomcode');
      mkdirSync(botAtom, { recursive: true });
      symlinkSync(join(outsideAtom, 'sessions'), join(botAtom, 'sessions'));

      expectAllSurfacesSuppress(ds, 'atom-sym-sess', ['outside-sessions-home']);
    });

    it.each(['users', 'owner', 'leaf'] as const)(
      'suppresses exact-resume on all three surfaces in assistantMode when %s segment is a symlink',
      (segment) => {
        const appId = `${APP_ID}_asst_sym_${segment}`;
        const ds = makeDs(`atom-asst-sym-${segment}`, { appId, assistant: true, readIsolation: true });
        const botHome = join(root, 'bots', appId);
        const usersDir = join(botHome, 'users');
        const ownerHome = join(usersDir, OWNER);
        const atomDir = join(ownerHome, 'atomcode');
        const outside = join(root, `outside-asst-${segment}`);
        writeIndex(
          segment === 'users'
            ? join(outside, OWNER, 'atomcode')
            : segment === 'owner'
              ? join(outside, 'atomcode')
              : outside,
          `atom-asst-sym-${segment}`,
          ds.workingDir,
        );

        // Positive control first: real directories succeed.
        mkdirSync(atomDir, { recursive: true });
        const before = allSurfaces(ds);
        expect(before.opener).toContain(`ATOMCODE_HOME='${realpathSync(atomDir)}'`);

        // Now plant the symlink at the targeted segment.
        if (segment === 'leaf') {
          rmSync(atomDir, { recursive: true, force: true });
          symlinkSync(outside, atomDir);
        } else if (segment === 'owner') {
          rmSync(ownerHome, { recursive: true, force: true });
          symlinkSync(outside, ownerHome);
        } else {
          rmSync(usersDir, { recursive: true, force: true });
          symlinkSync(outside, usersDir);
        }

        // Valid host copy MUST NOT become a fallback.
        writeIndex(join(fakeHome, '.atomcode'), `atom-asst-sym-${segment}`, ds.workingDir);
        expectAllSurfacesSuppress(ds, `atom-asst-sym-${segment}`, [`outside-asst-${segment}`]);
      },
    );
  });

  it('uses adopt-aware native id in opener and live cwd in terminal', () => {
    // Adopt-aware native id in opener (non-redirected disk discovery selects the root holding the adopted transcript).
    const ds = makeDs('stale-prior-native', { sandbox: false, readIsolation: false, omitInitConfig: true });
    const adoptId = 'current-adopt-native';
    ds.adoptedFrom = { sessionId: `acp-${adoptId}`, cwd: ds.workingDir } as DaemonSession['adoptedFrom'];
    ds.session.adoptedFrom = { sessionId: `acp-${adoptId}`, cwd: ds.workingDir } as DaemonSession['session']['adoptedFrom'];
    const botAtom = join(root, 'bots', APP_ID, 'atomcode');
    writeIndex(botAtom, adoptId, ds.workingDir);
    writeIndex(join(fakeHome, '.atomcode'), 'stale-prior-native', ds.workingDir);

    const opener = buildLocalCliOpenCommand(ds, { mode: 'resume' });
    expect(opener.ok).toBe(true);
    if (opener.ok) {
      expect(opener.command).toContain(`atomcode resume '${adoptId}'`);
      expect(opener.command).toContain(`ATOMCODE_HOME='${realpathSync(botAtom)}'`);
      expect(opener.command).not.toContain('stale-prior-native');
    }

    // Live cwd in terminal: probes the live cwd (not stale session.workingDir).
    const dsCwd = makeDs('atom-live-cwd', {
      appId: `${APP_ID}_cwd`,
      sandbox: true,
    });
    const oldCwd = join(root, 'old-work');
    const newCwd = join(root, 'new-work');
    mkdirSync(oldCwd, { recursive: true });
    mkdirSync(newCwd, { recursive: true });
    dsCwd.session.workingDir = oldCwd;
    dsCwd.workingDir = newCwd;
    const isolatedCwd = join(root, 'bots', `${APP_ID}_cwd`, 'atomcode');
    writeIndex(isolatedCwd, 'atom-live-cwd', newCwd);

    const terminal = localCliCommandForSession(dsCwd);
    expect(terminal.ok).toBe(true);
    if (terminal.ok) {
      expect(terminal.command).toContain(`cd '${newCwd}'`);
      expect(terminal.command).toContain(`ATOMCODE_HOME='${realpathSync(isolatedCwd)}'`);
    }
  });

  it('executes generated terminal and macOS opener resume commands in real /bin/sh and verifies ATOMCODE_HOME and argv', () => {
    const binDir = join(root, 'bin');
    mkdirSync(binDir, { recursive: true });
    const fakeAtomcode = join(binDir, 'atomcode');
    writeFileSync(
      fakeAtomcode,
      `#!/bin/sh
if [ "\${ATOMCODE_HOME+x}" = x ]; then
  printf 'ATOMCODE_HOME=%s|PWD=%s|ARGV=%s\\n' "$ATOMCODE_HOME" "$(pwd -P)" "$*"
else
  printf 'ATOMCODE_HOME_UNSET|PWD=%s|ARGV=%s\\n' "$(pwd -P)" "$*"
fi
`,
      { mode: 0o700 },
    );
    chmodSync(fakeAtomcode, 0o700);

    const ambient = join(root, 'ambient-atomcode');
    const explicit = join(root, 'explicit-atomcode');

    // 1. Isolated BOT_HOME/atomcode via BOTH local-terminal-opener and local-cli-opener
    const isoDs = makeDs('shell-isolated', {
      appId: `${APP_ID}_sh_iso`,
      readIsolation: true,
      cliPathOverride: fakeAtomcode,
    });
    const isoHome = join(root, 'bots', `${APP_ID}_sh_iso`, 'atomcode');
    writeIndex(isoHome, 'shell-isolated', isoDs.workingDir);
    const expectedIsoHome = realpathSync(isoHome);
    const expectedPwd = realpathSync(isoDs.workingDir);

    const isoTerminal = localCliCommandForSession(isoDs);
    expect(isoTerminal.ok).toBe(true);
    const isoTerminalOut = spawnSync('/bin/sh', ['-c', isoTerminal.ok ? isoTerminal.command : ''], {
      env: { ...process.env, ATOMCODE_HOME: ambient },
      encoding: 'utf8',
    });
    expect(isoTerminalOut.status).toBe(0);
    expect(isoTerminalOut.stdout.trim()).toBe(
      `ATOMCODE_HOME=${expectedIsoHome}|PWD=${expectedPwd}|ARGV=resume shell-isolated`,
    );

    const isoOpener = buildLocalCliOpenCommand(isoDs, { mode: 'resume' });
    expect(isoOpener.ok).toBe(true);
    const isoOpenerOut = spawnSync('/bin/sh', ['-c', isoOpener.ok ? isoOpener.command : ''], {
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}`, ATOMCODE_HOME: ambient },
      encoding: 'utf8',
    });
    expect(isoOpenerOut.status).toBe(0);
    expect(isoOpenerOut.stdout.trim()).toBe(
      `ATOMCODE_HOME=${expectedIsoHome}|PWD=${expectedPwd}|ARGV=resume shell-isolated`,
    );

    // 2. envUnset removes ambient ATOMCODE_HOME in real /bin/sh (opener surface)
    const unsetDs = makeDs('shell-unset', {
      appId: `${APP_ID}_sh_unset`,
      sandbox: false,
      readIsolation: false,
      cliPathOverride: fakeAtomcode,
      initEnv: {},
      initEnvUnset: ['ATOMCODE_HOME'],
    });
    const unsetOpener = buildLocalCliOpenCommand(unsetDs, { mode: 'resume' });
    expect(unsetOpener.ok).toBe(true);
    const unsetOut = spawnSync('/bin/sh', ['-c', unsetOpener.ok ? unsetOpener.command : ''], {
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}`, ATOMCODE_HOME: ambient },
      encoding: 'utf8',
    });
    expect(unsetOut.status).toBe(0);
    expect(unsetOut.stdout.trim()).toBe(
      `ATOMCODE_HOME_UNSET|PWD=${realpathSync(unsetDs.workingDir)}|ARGV=resume shell-unset`,
    );

    // 3. Explicit ATOMCODE_HOME wins over ambient and envUnset in real /bin/sh (opener surface)
    const explicitDs = makeDs('shell-explicit', {
      appId: `${APP_ID}_sh_explicit`,
      sandbox: false,
      readIsolation: false,
      cliPathOverride: fakeAtomcode,
      initEnv: { ATOMCODE_HOME: explicit },
      initEnvUnset: ['ATOMCODE_HOME'],
    });
    const explicitOpener = buildLocalCliOpenCommand(explicitDs, { mode: 'resume' });
    expect(explicitOpener.ok).toBe(true);
    const explicitOut = spawnSync('/bin/sh', ['-c', explicitOpener.ok ? explicitOpener.command : ''], {
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}`, ATOMCODE_HOME: ambient },
      encoding: 'utf8',
    });
    expect(explicitOut.status).toBe(0);
    expect(explicitOut.stdout.trim()).toBe(
      `ATOMCODE_HOME=${explicit}|PWD=${realpathSync(explicitDs.workingDir)}|ARGV=resume shell-explicit`,
    );
  });
});
