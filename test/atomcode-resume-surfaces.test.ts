import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildClosedSessionCard } from '../src/core/closed-session-card.js';
import { localCliCommandForSession } from '../src/core/local-terminal-opener.js';
import type { DaemonSession } from '../src/core/types.js';
import { __testOnly_resetBotRegistry, registerBot } from '../src/bot-registry.js';
import { createSession, init as initSessionStore, updateSession } from '../src/services/session-store.js';
import { config } from '../src/config.js';

const APP_ID = 'cli_atom_resume';
const OWNER = 'ou_0123456789abcdef0123456789abcdef';
let root: string;
let previousDataDir: string | undefined;
let previousConfigDataDir: string;
let previousAtomcodeHome: string | undefined;

function writeIndex(dataDir: string, nativeId: string, workingDir: string): string {
  const bucket = join(dataDir, 'sessions', 'bucket-test');
  mkdirSync(bucket, { recursive: true });
  const path = join(bucket, `${nativeId}.index`);
  writeFileSync(path, JSON.stringify({ v: 1, id: nativeId, working_dir: workingDir, turn_stats: [] }));
  return path;
}

function makeDs(nativeId: string, opts: { assistant?: boolean; sandbox?: boolean } = {}) {
  const appId = opts.assistant ? `${APP_ID}_asst` : APP_ID;
  const botHome = join(root, 'bots', appId);
  const workingDir = opts.assistant
    ? join(botHome, 'users', OWNER, 'work')
    : join(root, 'work');
  mkdirSync(workingDir, { recursive: true });
  registerBot({
    larkAppId: appId, larkAppSecret: '', apiOnly: true, cliId: 'atomcode',
    cliPathOverride: '/bin/echo', allowedUsers: [], sandbox: opts.sandbox ?? true,
  });
  initSessionStore(appId, { owner: true });
  const stored = createSession(`oc_${nativeId}`, `om_${nativeId}`, 'AtomCode resume', 'group', 'thread');
  Object.assign(stored, {
    larkAppId: appId,
    cliId: 'atomcode',
    cliPathOverride: '/bin/echo',
    cliSessionId: `acp-${nativeId}`,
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
    initConfig: {
      cliId: 'atomcode', cliPathOverride: '/bin/echo', sandbox: opts.sandbox ?? true, backendType: 'pty',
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
  root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-resume-surfaces-'));
  previousDataDir = process.env.SESSION_DATA_DIR;
  previousConfigDataDir = config.session.dataDir;
  previousAtomcodeHome = process.env.ATOMCODE_HOME;
  process.env.SESSION_DATA_DIR = join(root, 'data');
  process.env.ATOMCODE_HOME = join(root, 'host-atomcode');
  config.session.dataDir = process.env.SESSION_DATA_DIR;
  __testOnly_resetBotRegistry();
});

afterEach(() => {
  try { initSessionStore('atomcode-resume-cleanup'); } catch { /* best effort */ }
  __testOnly_resetBotRegistry();
  if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
  else process.env.SESSION_DATA_DIR = previousDataDir;
  if (previousAtomcodeHome === undefined) delete process.env.ATOMCODE_HOME;
  else process.env.ATOMCODE_HOME = previousAtomcodeHome;
  config.session.dataDir = previousConfigDataDir;
  rmSync(root, { recursive: true, force: true });
});

describe('AtomCode local resume surfaces use the actual transcript home', () => {
  it('exports the isolated BOT_HOME on both the closed card and local terminal command', () => {
    const ds = makeDs('isolated-native');
    const isolatedHome = join(root, 'bots', APP_ID, 'atomcode');
    writeIndex(isolatedHome, 'isolated-native', ds.workingDir);
    const expected = `ATOMCODE_HOME='${realpathSync(isolatedHome)}'`;
    const { card, local } = commands(ds);
    expect(card).toContain(expected);
    expect(local).toContain(expected);
    expect(local).not.toContain('host-atomcode');
  });

  it('keeps a frozen sandbox session on BOT_HOME even when a host copy has a newer mtime', () => {
    const ds = makeDs('shared-native');
    const isolatedHome = join(root, 'bots', APP_ID, 'atomcode');
    writeIndex(isolatedHome, 'shared-native', ds.workingDir);
    const hostCopy = writeIndex(join(root, 'host-atomcode'), 'shared-native', ds.workingDir);
    const future = new Date(Date.now() + 20_000);
    utimesSync(hostCopy, future, future);
    const expected = `ATOMCODE_HOME='${realpathSync(isolatedHome)}'`;
    const { card, local } = commands(ds);
    expect(card).toContain(expected);
    expect(local).toContain(expected);
    expect(local).not.toContain('host-atomcode');
  });

  it('uses the assistant owner root and never a newer host copy', () => {
    const ds = makeDs('assistant-native', { assistant: true });
    const ownerHome = join(root, 'bots', `${APP_ID}_asst`, 'users', OWNER, 'atomcode');
    writeIndex(ownerHome, 'assistant-native', ds.workingDir);
    const hostCopy = writeIndex(join(root, 'host-atomcode'), 'assistant-native', ds.workingDir);
    const future = new Date(Date.now() + 10_000);
    utimesSync(hostCopy, future, future);
    const expected = `ATOMCODE_HOME='${realpathSync(ownerHome)}'`;
    const { card, local } = commands(ds);
    expect(card).toContain(expected);
    expect(local).toContain(expected);
    expect(local).not.toContain('host-atomcode');
  });

  it('keeps a non-sandbox session on its actual host home', () => {
    const ds = makeDs('host-native', { sandbox: false });
    const hostHome = join(root, 'host-atomcode');
    writeIndex(hostHome, 'host-native', ds.workingDir);
    const expected = `ATOMCODE_HOME='${realpathSync(hostHome)}'`;
    const { card, local } = commands(ds);
    expect(card).toContain(expected);
    expect(local).toContain(expected);
    expect(local).not.toContain(join(root, 'bots'));
  });
});
