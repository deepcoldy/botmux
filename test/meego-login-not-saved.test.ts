/**
 * A Meego link the person approved whose login was not saved on this host.
 *
 * On macOS meegle saves through `security`; under a per-person HOME without a
 * keychain that command waits for a click nobody can make. botmux killed the
 * call after its deadline, the next poll found the link used up, and the person
 * was sent a new link, again and again. Three things are covered here: the login
 * goes to meegle's encrypted file where the keychain cannot work, a killed call
 * leaves no process behind, and a login the CLI reports it could not save is
 * reported as that instead of as an expired link.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderIdentityWrapper, writeSessionIdentity } from '../src/core/cli-identity.js';
import { ensureSessionTempDir } from '../src/core/session-temp.js';
import { ensureMeegoStore, meegoHomeFor } from '../src/services/bytedcli-home.js';
import * as auth from '../src/services/meego-auth.js';
import { meegoFileStoreEnv } from '../src/services/meego-file-store.js';
import { logger } from '../src/utils/logger.js';

const ALICE = 'ou_alice';
const TOKEN = 'stub-complete-token';
const STORE_ROOT = join(homedir(), '.botmux', 'data', 'meego-home');
const realSetTimeout = globalThis.setTimeout;

let dir: string;
let bin: string;
let savedPath: string | undefined;

function script(path: string, lines: string[]): void {
  writeFileSync(path, ['#!/bin/sh', ...lines, ''].join('\n'));
  chmodSync(path, 0o755);
}

async function waitUntil(predicate: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (predicate()) return;
    await new Promise(resolve => realSetTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for: ${what}`);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'botmux-meego-unsaved-'));
  bin = join(dir, 'bin');
  mkdirSync(bin);
  savedPath = process.env.PATH;
});
afterEach(() => {
  auth.stopAllMeegoPollers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  process.env.PATH = savedPath;
  delete process.env.STUB_DIR;
  rmSync(dir, { recursive: true, force: true });
  rmSync(STORE_ROOT, { recursive: true, force: true });
});

describe('file login store', () => {
  const home = () => join(dir, 'home');
  const keychain = (at: string) => {
    mkdirSync(join(at, 'Library', 'Keychains'), { recursive: true });
    writeFileSync(join(at, 'Library', 'Keychains', 'login.keychain-db'), 'x');
  };

  it('puts a `security` that cannot run first on PATH when HOME has no keychain', () => {
    mkdirSync(home());
    const { PATH } = meegoFileStoreEnv(home(), 'darwin', 501);
    const [first, ...rest] = PATH!.split(':');
    expect(rest.join(':')).toBe(process.env.PATH);
    const standIn = join(first!, 'security');
    const r = spawnSync(standIn, ['add-generic-password', '-X', 'x']);
    expect(r.error || r.status !== 0).toBeTruthy();
    expect(r.status).not.toBe(44); // "no such item": meegle would keep trusting the keychain
    // An interpreter line would let it start, with the login among its arguments.
    expect(readFileSync(standIn, 'utf8').startsWith('#!')).toBe(false);
  });

  it('leaves Linux, root and a HOME with a keychain alone', () => {
    mkdirSync(home());
    expect(meegoFileStoreEnv(home(), 'linux', 501)).toEqual({});
    expect(meegoFileStoreEnv(home(), 'darwin', 0)).toEqual({});
    keychain(home());
    expect(meegoFileStoreEnv(home(), 'darwin', 501)).toEqual({});
  });

  it('is what the daemon starts, completes and checks a login with', async () => {
    script(join(bin, 'bytedcli'), [
      `printf '%s %s\\n' "$3$4" "$(command -v security)" >> "${dir}/seen"`,
      'case "$3 $4" in',
      `  "login --begin") echo '{"status":"success","data":{"verification_uri_complete":"https://meego.example/device","complete_token":"${TOKEN}"}}' ;;`,
      '  "login --complete") echo \'{"status":"success","data":{"login_status":"success"}}\' ;;',
      '  *) echo \'{"status":"success","data":{"official_meegle_cli_authenticated":false}}\' ;;',
      'esac',
    ]);
    script(join(bin, 'security'), ['exit 0']);
    process.env.PATH = `${bin}:${savedPath}`;
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    vi.spyOn(process, 'getuid').mockReturnValue(501);
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
    try {
      await auth.requestMeegoLogin(ALICE);
      auth.stopAllMeegoPollers();
      await auth.requestMeegoLogin(ALICE);
      await auth.describeMeegoAuth(ALICE);
    } finally { Object.defineProperty(process, 'platform', platform); }
    const seen = readFileSync(join(dir, 'seen'), 'utf8').trim().split('\n');
    expect(new Set(seen.map(line => line.split(' ')[0]))).toEqual(new Set(['status', 'login--begin', 'login--complete']));
    const used = new Set(seen.map(line => line.split(' ').at(-1)));
    expect(used.size).toBe(1);
    expect([...used][0]!.startsWith(meegoHomeFor(ALICE))).toBe(true);
  });

  /** One wrapped call on a pretend host; prints which `security` the CLI would get. */
  function securitySeenBy(args: string[], opts: { os?: string; uid?: string; keychainIn?: 'store' | 'scratch' } = {}): string {
    const data = join(dir, 'data');
    const store = ensureMeegoStore(ALICE);
    writeFileSync(join(store, '.meegle', 'credentials-bytedcli.enc'), 'login');
    if (opts.keychainIn === 'store') keychain(store);
    script(join(bin, 'uname'), [`echo ${opts.os ?? 'Darwin'}`]);
    script(join(bin, 'id'), [`echo ${opts.uid ?? '501'}`]);
    script(join(bin, 'security'), ['exit 0']);
    const cli = join(dir, 'real-bytedcli');
    script(cli, ['command -v security']);
    const scratch = join(dir, 'scratch');
    if (opts.keychainIn === 'scratch') keychain(scratch);
    ensureSessionTempDir(data, 's1');
    const wrapper = join(dir, 'wrapper');
    writeFileSync(wrapper, renderIdentityWrapper('bytedcli', cli, 'single'));
    writeSessionIdentity(data, 's1', { tool: 'bytedcli', cloudJwt: 'jwt', openId: ALICE, home: scratch, meegoHome: store }, 'single');
    const r = spawnSync('/bin/sh', [wrapper, ...args], {
      encoding: 'utf8',
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, SESSION_DATA_DIR: data, BOTMUX_SESSION_ID: 's1', BOTMUX_CHAT_TYPE: 'group' },
    });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    return r.stdout.trim();
  }

  it('gives a session\'s Meego calls the same store, and nothing else it', () => {
    const seen = securitySeenBy(['-j', 'meego', 'user', 'me']);
    expect(seen).not.toBe(join(bin, 'security'));
    const r = spawnSync(seen, ['find-generic-password']);
    expect(r.error || r.status !== 0).toBeTruthy();
    expect(r.status).not.toBe(44);
    expect(readFileSync(seen, 'utf8').startsWith('#!')).toBe(false);
    expect(securitySeenBy(['aa', 'query'])).toBe(join(bin, 'security'));
  });

  it('goes by the person\'s Meego HOME alone, as the daemon does', () => {
    expect(securitySeenBy(['-j', 'meego', 'user', 'me'], { keychainIn: 'scratch' })).not.toBe(join(bin, 'security'));
  });

  it.each([[{ os: 'Linux' }], [{ uid: '0' }], [{ keychainIn: 'store' as const }]])(
    'leaves a session\'s Meego calls alone on %j', opts => {
      expect(securitySeenBy(['-j', 'meego', 'user', 'me'], opts)).toBe(join(bin, 'security'));
    });
});

describe('a login that was approved but not saved', () => {
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const mode = (value: string) => writeFileSync(join(dir, 'mode'), value);
  const begins = () => existsSync(join(dir, 'begins')) ? readFileSync(join(dir, 'begins'), 'utf8').length : 0;
  const helperPid = () => Number(readFileSync(join(dir, 'helper.pid'), 'utf8'));
  const helperStarted = () => existsSync(join(dir, 'helper.pid')) && helperPid() > 0;
  const bystanders: ChildProcess[] = [];

  beforeEach(() => {
    process.env.STUB_DIR = dir;
    process.env.PATH = `${bin}:${savedPath}`;
    script(join(bin, 'bytedcli'), [
      'store="$HOME/.meegle/credentials-bytedcli.enc"',
      'mode=$(cat "$STUB_DIR/mode" 2>/dev/null)',
      'case "$3 $4" in',
      '  "status ")',
      '    if [ -s "$store" ]; then a=true; else a=false; fi',
      '    printf \'{"status":"success","data":{"official_meegle_cli_authenticated":%s}}\\n\' "$a" ;;',
      '  "login --begin")',
      '    printf x >> "$STUB_DIR/begins"; n=$(wc -c < "$STUB_DIR/begins" | tr -d " ")',
      `    printf '{"status":"success","data":{"verification_uri_complete":"https://meego.example/device?code=%s","complete_token":"${TOKEN}"}}\\n' "$n" ;;`,
      '  "login --complete")',
      '    case "$mode" in',
      // What a stuck keychain looks like: the CLI waits for a helper of its own.
      '      stuck*)',
      '        [ "$mode" = stuck ] || echo login > "$store"',
      '        (trap "" TERM HUP; exec sleep 600) & echo $! > "$STUB_DIR/helper.tmp"; mv "$STUB_DIR/helper.tmp" "$STUB_DIR/helper.pid"; wait ;;',
      '      unreadable) echo \'{"status":"error","error":{"code":"MEEGLE_AUTH_LOGIN_FAILED","message":"Official meegle device-code login did not persist a usable profile session."}}\'; exit 1 ;;',
      '      network) echo \'{"status":"error","error":{"code":"MEEGLE_AUTH_LOGIN_FAILED","message":"Official meegle device-code polling failed."}}\'; exit 1 ;;',
      '      expired) echo \'{"status":"success","data":{"login_status":"expired"}}\' ;;',
      '      *) echo \'{"status":"error","error":{"code":"MEEGO_LOGIN_TIMEOUT"}}\'; exit 1 ;;',
      '    esac ;;',
      'esac',
    ]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(new Date('2026-12-24T08:00:00Z'));
  });
  afterEach(() => {
    for (const child of bystanders.splice(0)) child.kill('SIGKILL');
    if (helperStarted() && alive(helperPid())) process.kill(helperPid(), 'SIGKILL');
  });

  /** Ask while the CLI hangs, and let botmux's own deadline pass. */
  async function askUntilKilled(): Promise<auth.MeegoLoginRequest> {
    const asked = auth.requestMeegoLogin(ALICE);
    await waitUntil(helperStarted, 'the stuck helper');
    vi.advanceTimersByTime(30_000);
    return await asked;
  }

  it('kills what the stuck call started, and nothing outside it', async () => {
    await auth.requestMeegoLogin(ALICE);
    auth.stopAllMeegoPollers();
    const other = spawn('sleep', ['600'], { stdio: 'ignore' });
    bystanders.push(other);
    mode('stuck');
    expect((await askUntilKilled()).state).toBe('unavailable');
    await waitUntil(() => !alive(helperPid()), 'the helper to be killed');
    expect(alive(other.pid!)).toBe(true);
  });

  it('is reported as that, with no new link and one log line, until the person asks again', async () => {
    const warn = vi.spyOn(logger, 'warn');
    await auth.requestMeegoLogin(ALICE);
    auth.stopAllMeegoPollers();
    mode('unreadable');
    await auth.requestMeegoLogin(ALICE);
    auth.stopAllMeegoPollers();
    mode('expired');
    expect(await auth.requestMeegoLogin(ALICE)).toEqual({ state: 'not_saved' });
    expect(await auth.requestMeegoLogin(ALICE)).toEqual({ state: 'not_saved' });
    expect(begins()).toBe(1);
    const lines = warn.mock.calls.map(call => String(call[0]));
    expect(lines.filter(line => line.includes('was not saved'))).toHaveLength(1);
    expect(lines.join('\n')).not.toContain(TOKEN);
    // `/login meego` from the person is a fresh start.
    expect((await auth.requestMeegoLogin(ALICE, undefined, undefined, { retryNotSaved: true })).state).toBe('link');
    expect(begins()).toBe(2);
  });

  it('gives the person a link at once, also when their own request is what finds out', async () => {
    await auth.requestMeegoLogin(ALICE);
    auth.stopAllMeegoPollers();
    mode('unreadable');
    await auth.requestMeegoLogin(ALICE);
    auth.stopAllMeegoPollers();
    mode('expired');
    expect((await auth.requestMeegoLogin(ALICE, undefined, undefined, { retryNotSaved: true })).state).toBe('link');
    expect(begins()).toBe(2);
    auth.stopAllMeegoPollers();
    // Nothing of the lost login holds back the next one.
    expect((await auth.requestMeegoLogin(ALICE)).state).toBe('link');
  });

  it.each([['within seconds', 0], ['after the host slept', 15 * 60_000]])(
    'a call killed at the deadline does not prove an approval: the link expired %s', async (_when, slept) => {
      await auth.requestMeegoLogin(ALICE);
      auth.stopAllMeegoPollers();
      mode('stuck');
      const asked = auth.requestMeegoLogin(ALICE);
      await waitUntil(helperStarted, 'the stuck helper');
      vi.setSystemTime(Date.now() + slept);
      vi.advanceTimersByTime(30_000);
      expect((await asked).state).toBe('unavailable');
      auth.stopAllMeegoPollers();
      mode('expired');
      expect((await auth.requestMeegoLogin(ALICE)).state).toBe('link');
      expect(begins()).toBe(2);
    });

  it('asks again by itself once the hold is over', async () => {
    await auth.requestMeegoLogin(ALICE);
    auth.stopAllMeegoPollers();
    mode('unreadable');
    expect((await auth.requestMeegoLogin(ALICE)).state).toBe('unavailable');
    auth.stopAllMeegoPollers();
    mode('expired');
    expect((await auth.requestMeegoLogin(ALICE)).state).toBe('not_saved');
    vi.setSystemTime(Date.now() + auth.MEEGO_NOT_SAVED_HOLD_MS);
    expect((await auth.requestMeegoLogin(ALICE)).state).toBe('link');
  });

  it('is noticed by the background poll too', async () => {
    await auth.requestMeegoLogin(ALICE);
    const warn = vi.spyOn(logger, 'warn');
    mode('unreadable');
    const challenge = join(meegoHomeFor(ALICE), '.botmux-meego-challenge');
    vi.advanceTimersByTime(3_000);
    await waitUntil(() => existsSync(challenge) && readFileSync(challenge, 'utf8').includes('interruptedAt'), 'the broken-off poll');
    mode('expired');
    await waitUntil(() => { vi.advanceTimersByTime(1_000); return !existsSync(challenge); }, 'the used-up link to be retired');
    await waitUntil(() => warn.mock.calls.some(call => String(call[0]).includes('was not saved')), 'the log line');
    expect((await auth.requestMeegoLogin(ALICE)).state).toBe('not_saved');
    expect(begins()).toBe(1);
  });

  it('works when the killed call had saved the login after all', async () => {
    await auth.requestMeegoLogin(ALICE);
    auth.stopAllMeegoPollers();
    mode('stuck-after-saving');
    await askUntilKilled();
    auth.stopAllMeegoPollers();
    mode('expired');
    const warn = vi.spyOn(logger, 'warn');
    expect(await auth.requestMeegoLogin(ALICE)).toEqual({ state: 'ready' });
    expect(warn.mock.calls.some(call => String(call[0]).includes('was not saved'))).toBe(false);
  });

  it.each([
    ['nobody opened it', []],
    ['the provider was unreachable before', ['network']],
    ['a killed call was followed by "still waiting"', ['unreadable', 'waiting']],
  ] as const)('a link that really expired still gets a new one: %s', async (_why, before) => {
    await auth.requestMeegoLogin(ALICE);
    for (const step of [...before, 'expired']) {
      auth.stopAllMeegoPollers();
      mode(step);
      if (step !== 'expired') await auth.requestMeegoLogin(ALICE);
    }
    expect((await auth.requestMeegoLogin(ALICE)).state).toBe('link');
    expect(begins()).toBe(2);
  });

  it('a long gap after the broken-off call is not taken for a lost login', async () => {
    await auth.requestMeegoLogin(ALICE);
    auth.stopAllMeegoPollers();
    mode('unreadable');
    await auth.requestMeegoLogin(ALICE);
    auth.stopAllMeegoPollers();
    vi.setSystemTime(Date.now() + 10 * 60_000);
    mode('expired');
    expect((await auth.requestMeegoLogin(ALICE)).state).toBe('link');
  });
});
