import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildClosedSessionCard } from '../src/core/closed-session-card.js';
import { localCliCommandForSession } from '../src/core/local-terminal-opener.js';
import type { DaemonSession } from '../src/core/types.js';
import { __testOnly_resetBotRegistry, registerBot } from '../src/bot-registry.js';
import { createSession, init as initSessionStore, updateSession } from '../src/services/session-store.js';
import { config } from '../src/config.js';
import { qoderProjectSlug } from '../src/services/qoder-sessions.js';

const APP_ID = 'cli_qoder_resume';
const OWNER = 'ou_0123456789abcdef0123456789abcdef';
const NATIVE_ID = 'qoder-native-isolated-0001';
let root: string;
let previousDataDir: string | undefined;
let previousConfigDataDir: string;
let previousQoderConfigDir: string | undefined;

function writeTranscript(configDir: string, workingDir: string, nativeId = NATIVE_ID): void {
  const projectDir = join(configDir, 'projects', qoderProjectSlug(workingDir));
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(
    join(projectDir, `${nativeId}.jsonl`),
    `${JSON.stringify({ type: 'workspace-directories', directories: [workingDir] })}\n`,
    { mode: 0o600 },
  );
}

function makeDs(opts: { assistant?: boolean; sandbox?: boolean; readIsolation?: boolean; omitInitConfig?: boolean } = {}) {
  const appId = opts.assistant ? `${APP_ID}_asst` : APP_ID;
  const botHome = join(root, 'bots', appId);
  const workingDir = opts.assistant
    ? join(botHome, 'users', OWNER, 'work')
    : join(root, 'work');
  mkdirSync(workingDir, { recursive: true });
  registerBot({
    larkAppId: appId, larkAppSecret: '', apiOnly: true, cliId: 'qodercli',
    cliPathOverride: '/bin/echo', allowedUsers: [], sandbox: opts.sandbox ?? true,
    readIsolation: opts.readIsolation,
  });
  initSessionStore(appId, { owner: true });
  const stored = createSession(`oc_${NATIVE_ID}`, `om_${NATIVE_ID}`, 'Qoder resume', 'group', 'thread');
  Object.assign(stored, {
    larkAppId: appId,
    cliId: 'qodercli',
    cliPathOverride: '/bin/echo',
    cliSessionId: NATIVE_ID,
    workingDir,
    backendType: 'pty',
    sandbox: opts.sandbox ?? true,
    ...(opts.assistant ? { assistantOwnerOpenId: OWNER } : {}),
  });
  updateSession(stored);
  return {
    session: stored,
    worker: null, workerPort: null, workerToken: null,
    larkAppId: appId,
    chatId: stored.chatId,
    chatType: 'group', scope: 'thread', spawnedAt: 0, cliVersion: 'test', lastMessageAt: 0, hasHistory: true,
    workingDir,
    initConfig: opts.omitInitConfig ? undefined : {
      cliId: 'qodercli', cliPathOverride: '/bin/echo', sandbox: opts.sandbox ?? true, backendType: 'pty',
    } as DaemonSession['initConfig'],
  } as DaemonSession;
}

function commands(ds: DaemonSession): { card: string; local: string } {
  const cardJson = buildClosedSessionCard(ds, 'zh');
  const card = (JSON.parse(cardJson).elements as Array<{ tag: string; content?: string }>)
    .find(el => el.tag === 'markdown')?.content ?? '';
  const local = localCliCommandForSession(ds);
  expect(local.ok).toBe(true);
  return { card, local: local.ok ? local.command : '' };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'botmux-qoder-resume-surfaces-'));
  previousDataDir = process.env.SESSION_DATA_DIR;
  previousConfigDataDir = config.session.dataDir;
  previousQoderConfigDir = process.env.QODER_CONFIG_DIR;
  process.env.SESSION_DATA_DIR = join(root, 'data');
  process.env.QODER_CONFIG_DIR = join(root, 'host-qoder');
  mkdirSync(process.env.QODER_CONFIG_DIR, { recursive: true });
  config.session.dataDir = process.env.SESSION_DATA_DIR;
  __testOnly_resetBotRegistry();
});

afterEach(() => {
  try { initSessionStore('qoder-resume-cleanup'); } catch { /* best effort */ }
  __testOnly_resetBotRegistry();
  if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
  else process.env.SESSION_DATA_DIR = previousDataDir;
  if (previousQoderConfigDir === undefined) delete process.env.QODER_CONFIG_DIR;
  else process.env.QODER_CONFIG_DIR = previousQoderConfigDir;
  config.session.dataDir = previousConfigDataDir;
  rmSync(root, { recursive: true, force: true });
});

describe('Qoder local resume surfaces use the isolated BOT_HOME/qoder root', () => {
  it('exports the isolated QODER_CONFIG_DIR on both the closed card and local terminal command', () => {
    const ds = makeDs();
    const isolatedHome = join(root, 'bots', APP_ID, 'qoder');
    writeTranscript(isolatedHome, ds.workingDir);
    const expected = `QODER_CONFIG_DIR='${isolatedHome}'`;
    const { card, local } = commands(ds);
    expect(card).toContain(expected);
    expect(local).toContain(expected);
    // The stale ambient host root must not win, and no `env -u` strip may appear.
    expect(card).not.toContain('env -u QODER_CONFIG_DIR');
    expect(local).not.toContain('env -u QODER_CONFIG_DIR');
    expect(card).not.toContain(join(root, 'host-qoder'));
    expect(local).not.toContain(join(root, 'host-qoder'));
  });

  it('uses the assistant owner users/<openId>/qoder root', () => {
    const ds = makeDs({ assistant: true });
    const ownerHome = join(root, 'bots', `${APP_ID}_asst`, 'users', OWNER, 'qoder');
    writeTranscript(ownerHome, ds.workingDir);
    const expected = `QODER_CONFIG_DIR='${ownerHome}'`;
    const { card, local } = commands(ds);
    expect(card).toContain(expected);
    expect(local).toContain(expected);
    expect(card).not.toContain(join(root, 'host-qoder'));
  });

  it('keeps a non-sandbox session on the operator ambient Qoder root', () => {
    const ds = makeDs({ sandbox: false });
    const hostQoder = join(root, 'host-qoder');
    const expected = `QODER_CONFIG_DIR='${hostQoder}'`;
    const { card, local } = commands(ds);
    expect(card).toContain(expected);
    expect(local).toContain(expected);
    expect(card).not.toContain(join(root, 'bots'));
    expect(local).not.toContain(join(root, 'bots'));
  });

  it('uses a valid legacy host transcript when the isolated target is provably absent', () => {
    const ds = makeDs();
    const hostQoder = join(root, 'host-qoder');
    writeTranscript(hostQoder, ds.workingDir);
    const expected = `QODER_CONFIG_DIR='${hostQoder}'`;
    const { card, local } = commands(ds);
    expect(card).toContain(expected);
    expect(local).toContain(expected);
    expect(card).not.toContain(join(root, 'bots'));
    expect(local).not.toContain(join(root, 'bots'));
  });

  it('suppresses an exact-resume command when neither root has a valid target', () => {
    const ds = makeDs();
    const { card, local } = commands(ds);
    expect(card).not.toContain('qodercli --resume=');
    expect(card).not.toContain('QODER_CONFIG_DIR=');
    expect(local).not.toContain('--resume=');
  });

  it('forwards live readIsolation for restored rows without initConfig', () => {
    const ds = makeDs({ sandbox: false, readIsolation: true, omitInitConfig: true });
    ds.session.sandbox = undefined;
    const isolatedHome = join(root, 'bots', APP_ID, 'qoder');
    writeTranscript(isolatedHome, ds.workingDir);
    const expected = `QODER_CONFIG_DIR='${isolatedHome}'`;
    const { card, local } = commands(ds);
    expect(card).toContain(expected);
    expect(local).toContain(expected);
    expect(card).not.toContain(join(root, 'host-qoder'));
  });
});
