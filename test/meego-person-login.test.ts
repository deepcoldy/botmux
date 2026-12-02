/**
 * A person's Meego login is shared by all their bots on the host, and a bot
 * uses it only with the person's consent.
 *
 * open_id is per Feishu app, so a login stored under one bot's open_id was
 * invisible to the person's other bots: each bot asked them to log in again,
 * and a schedule created on a bot they had never logged in through failed on
 * its first run. Once the person's union_id is known the login is stored under
 * it; logins stored under their open_ids are moved there.
 *
 * `bytedcli` is a stub on PATH that keeps its login where meegle does
 * (`$HOME/.meegle`) and completes a challenge once the test approves it.
 *
 * The data roots are derived from `homedir()` at module load; the Vitest/Bun
 * fences give every test file a private HOME, and `resetDataRoots()` below
 * restores the empty-store state between cases (the same isolation the
 * `vi.resetModules()` dynamic-import harness used to provide, without the
 * module-registry API the Bun leg cannot run).
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import * as auth from '../src/services/meego-auth.js';
import * as home from '../src/services/bytedcli-home.js';
import * as epoch from '../src/services/cli-auth-epoch.js';
import * as directory from '../src/services/person-directory.js';
import * as consent from '../src/services/shared-login-consent.js';
import * as revoke from '../src/services/revoke-trigger-user-auth.js';

// One namespace over the singletons; every call site below reads through `m`.
const m = { ...auth, ...home, ...epoch, ...directory, ...consent, ...revoke };

const APP_A = 'cli_appaaaa';
const APP_B = 'cli_appbbbb';
const ALICE_A = 'ou_alice_on_a';
const ALICE_B = 'ou_alice_on_b';
const ALICE = 'on_alice';
const BOB_A = 'ou_bob_on_a';

let dir: string;
const saved: Record<string, string | undefined> = {};

/** Wipe the HOME-derived credential stores and in-memory caches between cases. */
function resetDataRoots(): void {
  m.stopAllMeegoPollers();
  const dataRoot = join(process.env.HOME!, '.botmux', 'data');
  for (const name of ['meego-home', 'shared-login-consent', 'cli-auth-epoch']) {
    rmSync(join(dataRoot, name), { recursive: true, force: true });
  }
  m.__resetPersonDirectoryForTest();
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'botmux-meego-person-'));
  for (const key of ['HOME', 'PATH', 'STUB_DIR']) saved[key] = process.env[key];
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'bytedcli'), [
    '#!/bin/sh',
    'store="$HOME/.meegle"',
    'who=$(basename "$(dirname "$HOME")")',
    '[ "$1" = -j ] && shift; shift',
    'case "$1 $2" in',
    '  "status ")',
    '    if [ -s "$store/credentials-bytedcli.enc" ]; then a=true; else a=false; fi',
    '    printf \'{"status":"success","data":{"official_meegle_cli_authenticated":%s}}\\n\' "$a" ;;',
    '  "login --begin")',
    '    n=$(( $(cat "$STUB_DIR/begins" 2>/dev/null || echo 0) + 1 )); echo $n > "$STUB_DIR/begins"',
    '    printf \'{"status":"success","data":{"verification_uri_complete":"https://meego.example/device?code=%s","complete_token":"tok"}}\\n\' "$who-$n" ;;',
    '  "login --complete")',
    '    if [ -f "$STUB_DIR/approved-$who" ]; then',
    '      mkdir -p "$store" && cp "$STUB_DIR/approved-$who" "$store/credentials-bytedcli.enc"',
    '      echo \'{"status":"success","data":{"login_status":"success"}}\'',
    '    else echo \'{"status":"error","error":{"code":"MEEGO_LOGIN_TIMEOUT"}}\'; exit 1; fi ;;',
    'esac',
    '',
  ].join('\n'));
  chmodSync(join(bin, 'bytedcli'), 0o755);
  process.env.PATH = `${bin}:${saved.PATH}`;
  process.env.STUB_DIR = dir;
  resetDataRoots();
});

afterEach(() => {
  m.stopAllMeegoPollers();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

const root = () => join(process.env.HOME!, '.botmux', 'data', 'meego-home');
const begins = () => existsSync(join(dir, 'begins')) ? Number(readFileSync(join(dir, 'begins'), 'utf8')) : 0;

/** A login made before logins were shared: stored under one bot's open_id. */
function openIdLogin(openId: string, credential: string, epoch = 0, mtimeSec?: number): void {
  const store = join(root(), openId, `epoch-${epoch}`, '.meegle');
  mkdirSync(store, { recursive: true });
  const file = join(store, 'credentials-bytedcli.enc');
  writeFileSync(file, credential);
  if (mtimeSec !== undefined) utimesSync(file, mtimeSec, mtimeSec);
}

const credentialAt = (home: string) => readFileSync(join(home, '.meegle', 'credentials-bytedcli.enc'), 'utf8');

describe('one Meego login per person across bots', () => {
  it('a login made through one bot is the one the person\'s other bot uses, once they allow that bot', async () => {
    m.recordPerson(APP_A, ALICE_A, ALICE);
    m.recordPerson(APP_B, ALICE_B, ALICE);

    expect(await m.requestMeegoLogin(ALICE_A, undefined, APP_A)).toEqual({ state: 'link', authUrl: `https://meego.example/device?code=${ALICE}-1` });
    writeFileSync(join(dir, `approved-${ALICE}`), 'alice-login');
    expect(await m.requestMeegoLogin(ALICE_A, undefined, APP_A)).toEqual({ state: 'ready' });

    // Completing the link bot A sent is consent to bot A, not to bot B.
    expect(m.sharedLoginConsented(APP_A, ALICE_A)).toBe(true);
    expect(m.sharedLoginConsented(APP_B, ALICE_B)).toBe(false);

    // Bot B finds the same login without a second device flow.
    expect(m.meegoHomeFor(ALICE_B)).toBe(m.meegoHomeFor(ALICE_A));
    expect(await m.requestMeegoLogin(ALICE_B, undefined, APP_B)).toEqual({ state: 'ready' });
    expect(begins()).toBe(1);

    m.grantSharedLoginConsent(APP_B, ALICE_B);
    expect(m.sharedLoginConsented(APP_B, ALICE_B)).toBe(true);
  });

  it('a login stored under an open_id moves to the person, and the bot it was made through keeps its consent', async () => {
    openIdLogin(ALICE_A, 'old-login');
    m.recordPerson(APP_A, ALICE_A, ALICE);

    const home = m.meegoHomeFor(ALICE_A);
    expect(home).toBe(join(root(), ALICE, 'epoch-0'));
    expect(credentialAt(home)).toBe('old-login');
    expect(existsSync(join(root(), ALICE_A))).toBe(false);
    expect(m.sharedLoginConsented(APP_A, ALICE_A)).toBe(true);
  });

  it('when two bots each held a login, the newer one is kept, the older deleted, and both bots keep their consent', async () => {
    openIdLogin(ALICE_A, 'older', 0, 1_700_000_000);
    openIdLogin(ALICE_B, 'newer', 0, 1_800_000_000);
    m.recordPerson(APP_A, ALICE_A, ALICE);
    m.recordPerson(APP_B, ALICE_B, ALICE);

    expect(credentialAt(m.meegoHomeFor(ALICE_A))).toBe('older');
    expect(credentialAt(m.meegoHomeFor(ALICE_B))).toBe('newer');
    expect(credentialAt(m.meegoHomeFor(ALICE_A))).toBe('newer');
    expect(readdirSync(root()).filter(name => !name.endsWith('.lock'))).toEqual([ALICE]);
    expect(m.sharedLoginConsented(APP_A, ALICE_A)).toBe(true);
    expect(m.sharedLoginConsented(APP_B, ALICE_B)).toBe(true);
  });

  it('only the open_id\'s current epoch moves, into the person\'s current epoch', async () => {
    openIdLogin(ALICE_A, 'revoked-login', 0);
    m.bumpCliAuthEpoch(ALICE_A);
    openIdLogin(ALICE_A, 'relogin', 1);
    m.recordPerson(APP_A, ALICE_A, ALICE);

    expect(m.meegoHomeFor(ALICE_A)).toBe(join(root(), ALICE, 'epoch-0'));
    expect(credentialAt(m.meegoHomeFor(ALICE_A))).toBe('relogin');
    expect(readdirSync(join(root(), ALICE))).toEqual(['epoch-0']);
  });

  it('a login older than the person\'s /logout all is deleted instead of moved, and grants no consent', async () => {
    m.recordPerson(APP_A, ALICE_A, ALICE);
    openIdLogin(ALICE_B, 'from-before-logout-all', 0, 1_700_000_000);
    m.bumpCliAuthEpoch(ALICE);
    m.recordPerson(APP_B, ALICE_B, ALICE);

    expect(m.hasMeegoLogin(ALICE_B)).toBe(false);
    expect(existsSync(join(root(), ALICE_B))).toBe(false);
    expect(m.sharedLoginConsented(APP_B, ALICE_B)).toBe(false);
  });

  it('a link a second bot also delivered counts as consent to both bots', async () => {
    m.recordPerson(APP_A, ALICE_A, ALICE);
    m.recordPerson(APP_B, ALICE_B, ALICE);
    const first = await m.requestMeegoLogin(ALICE_A, undefined, APP_A);
    expect(await m.requestMeegoLogin(ALICE_B, undefined, APP_B)).toEqual(first);
    writeFileSync(join(dir, `approved-${ALICE}`), 'alice-login');
    expect(await m.requestMeegoLogin(ALICE_B, undefined, APP_B)).toEqual({ state: 'ready' });
    expect(m.sharedLoginConsented(APP_A, ALICE_A)).toBe(true);
    expect(m.sharedLoginConsented(APP_B, ALICE_B)).toBe(true);
  });

  it('declining is remembered until the person consents', async () => {
    m.recordPerson(APP_B, ALICE_B, ALICE);
    m.declineSharedLoginConsent(APP_B, ALICE_B);
    expect(m.sharedLoginDeclined(APP_B, ALICE_B)).toBe(true);
    m.grantSharedLoginConsent(APP_B, ALICE_B);
    expect(m.sharedLoginDeclined(APP_B, ALICE_B)).toBe(false);
    expect(m.sharedLoginConsented(APP_B, ALICE_B)).toBe(true);
  });

  it('a person the directory does not know keeps a store of this bot\'s own that needs no consent', async () => {
    expect(m.meegoHomeFor(BOB_A)).toBe(join(root(), BOB_A, 'epoch-0'));
    expect(m.sharedLoginConsented(APP_A, BOB_A)).toBe(true);
  });

  it('an open_id never changes owner', async () => {
    m.recordPerson(APP_A, ALICE_A, ALICE);
    m.recordPerson(APP_A, ALICE_A, 'on_someone_else');
    expect(m.personOf(ALICE_A)).toEqual({ unionId: ALICE, appId: APP_A });
  });
});

describe('revoking a shared Meego login', () => {
  async function aliceLoggedInThroughBothBots() {
    openIdLogin(ALICE_A, 'alice-login');
    m.recordPerson(APP_A, ALICE_A, ALICE);
    m.recordPerson(APP_B, ALICE_B, ALICE);
    m.meegoHomeFor(ALICE_A);
    m.grantSharedLoginConsent(APP_B, ALICE_B);
    return m;
  }

  it('/logout on a bot whose login was never moved still revokes it for good', async () => {
    openIdLogin(ALICE_B, 'b-login');
    m.recordPerson(APP_B, ALICE_B, ALICE);
    await m.revokeTriggerUserAuth({ openId: ALICE_B, appId: APP_B, brand: 'feishu', sessionDataDir: join(dir, 'data') });
    expect(existsSync(join(root(), ALICE_B))).toBe(false);
    expect(m.sharedLoginConsented(APP_B, ALICE_B)).toBe(false);
    expect(m.hasMeegoLogin(ALICE_B)).toBe(true);
  });

  it('/logout on one bot withdraws only that bot; the login stays for the other', async () => {
    const m2 = await aliceLoggedInThroughBothBots();
    const result = await m2.revokeTriggerUserAuth({ openId: ALICE_B, appId: APP_B, brand: 'feishu', sessionDataDir: join(dir, 'data') });

    expect(result).toMatchObject({ ok: true, removed: { meego: true } });
    expect(m2.sharedLoginConsented(APP_B, ALICE_B)).toBe(false);
    expect(m2.sharedLoginConsented(APP_A, ALICE_A)).toBe(true);
    expect(credentialAt(m2.meegoHomeFor(ALICE_A))).toBe('alice-login');
  });

  it('/logout all removes the login and every bot\'s consent', async () => {
    const m2 = await aliceLoggedInThroughBothBots();
    const home = m2.meegoHomeFor(ALICE_A);
    const result = await m2.revokeAllTriggerUserAuth({
      openId: ALICE_B, appId: APP_B, brand: 'feishu', sessionDataDir: join(dir, 'data'), brandOf: () => 'feishu',
    });

    expect(result).toMatchObject({ ok: true, removed: { meego: true } });
    expect(existsSync(home)).toBe(false);
    expect(m2.meegoHomeFor(ALICE_A)).not.toBe(home);
    expect(m2.sharedLoginConsented(APP_A, ALICE_A)).toBe(false);
    expect(m2.sharedLoginConsented(APP_B, ALICE_B)).toBe(false);
  });
});

describe('one resolver decides where a person\'s Meego login lives', () => {
  const read = (path: string) => readFileSync(join(__dirname, '..', path), 'utf8');

  // 源码结构护栏(K4)：Meego 存储根路径只能由 services/bytedcli-home.ts 的 meegoPersonRoot 一处构造；
  // 全仓扫描守的是「不存在第二个拼 MEEGO_HOME_ROOT 的路径点」这一机器可校验一致性，行为测试覆盖不到全仓。
  it('only bytedcli-home.ts builds paths under the Meego root', () => {
    const src = join(__dirname, '..', 'src');
    const offenders = (readdirSync(src, { recursive: true }) as string[])
      .filter(path => path.endsWith('.ts') && path !== join('services', 'bytedcli-home.ts'))
      .filter(path => /join\(\s*MEEGO_HOME_ROOT/.test(readFileSync(join(src, path), 'utf8')));
    expect(offenders).toEqual([]);
  });

  // 源码结构护栏(K4)：共用后 Meego 轮询/围栏必须读 person（union_id）代次；
  // 断言 meego-auth.ts 不再出现 readCliAuthEpoch( 调用，守的是代次键不回退到 app 级 open_id。
  it('meego-auth.ts reads the person\'s epoch, never an open_id\'s', () => {
    expect(read('src/services/meego-auth.ts')).not.toMatch(/readCliAuthEpoch\(/);
  });
});
