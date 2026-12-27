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
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';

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
    'if [ "${BYTEDCLI_MEEGO_TENANT:-}" = dcar ]; then credential="$store/credentials-dcar.enc"; else credential="$store/credentials-bytedcli.enc"; fi',
    '[ "$1" = -j ] && shift; shift',
    'case "$1 $2" in',
    '  "status ")',
    '    if [ -s "$credential" ]; then a=true; else a=false; fi',
    '    printf \'{"status":"success","data":{"official_meegle_cli_authenticated":%s}}\\n\' "$a" ;;',
    '  "login --begin")',
    '    n=$(( $(cat "$STUB_DIR/begins" 2>/dev/null || echo 0) + 1 )); echo $n > "$STUB_DIR/begins"',
    '    printf \'{"status":"success","data":{"verification_uri_complete":"https://meego.example/device?code=%s","complete_token":"tok-%s"}}\\n\' "$who-$n" "$who" ;;',
    '  "login --complete")',
    '    if [ -f "$STUB_DIR/approved-$who" ]; then',
    '      mkdir -p "$store" && cp "$STUB_DIR/approved-$who" "$credential"',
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
  openIdCredential(openId, 'credentials-bytedcli.enc', credential, epoch, mtimeSec);
}

function openIdCredential(openId: string, file: string, credential: string, epoch = 0, mtimeSec?: number): void {
  const store = join(root(), openId, `epoch-${epoch}`, '.meegle');
  mkdirSync(store, { recursive: true });
  const path = join(store, file);
  writeFileSync(path, credential);
  if (mtimeSec !== undefined) utimesSync(path, mtimeSec, mtimeSec);
}

const credentialAt = (home: string) => readFileSync(join(home, '.meegle', 'credentials-bytedcli.enc'), 'utf8');

describe('one Meego login per person across bots', () => {
  it('a login made through one bot is the one the person\'s other bot uses, once they allow that bot', async () => {
    m.recordPerson(APP_A, ALICE_A, ALICE);
    m.recordPerson(APP_B, ALICE_B, ALICE);

    const link = await m.requestMeegoLogin(ALICE_A, undefined, APP_A);
    expect(link).toMatchObject({ state: 'link', authUrl: `https://meego.example/device?code=${ALICE}-1` });
    if (link.state !== 'link' || !link.deliveryId) throw new Error('expected a deliverable login link');
    m.confirmMeegoLoginLinkDelivery(link.deliveryId);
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

  // meegle encrypts a store's logins with the `.machine-key` beside them (random
  // per store): a credential file copied into another store stops
  // authenticating. The fixtures give each store its own key, and the person's
  // store must only ever hold credentials next to the key they came with.
  const machineKey = (openId: string, key: string) => writeFileSync(join(root(), openId, 'epoch-0', '.meegle', '.machine-key'), key);
  const keyAt = (home: string) => readFileSync(join(home, '.meegle', '.machine-key'), 'utf8');

  it('preserves a pending current dcar challenge across a qualifying .meegle replacement', async () => {
    m.recordPerson(APP_A, ALICE_A, ALICE);
    m.recordPerson(APP_B, ALICE_B, ALICE);
    const first = await m.requestMeegoLogin(ALICE_A, 'dcar', APP_A);
    if (first.state !== 'link' || !first.deliveryId) throw new Error('expected a delivered dcar proof');
    m.confirmMeegoLoginLinkDelivery(first.deliveryId);
    m.stopAllMeegoPollers();

    const home = m.meegoHomeFor(ALICE_A);
    const challenge = join(home, '.botmux-meego-challenge-dcar');
    expect(existsSync(challenge)).toBe(true);
    writeFileSync(join(home, '.meegle', '.machine-key'), 'key-current');
    writeFileSync(join(home, '.meegle', 'credentials-bytedcli.enc'), 'current-default');
    utimesSync(join(home, '.meegle', 'credentials-bytedcli.enc'), 1_800_000_000, 1_800_000_000);

    openIdLogin(ALICE_B, 'legacy-newer-default', 0, 1_900_000_000);
    machineKey(ALICE_B, 'key-legacy');
    m.meegoHomeFor(ALICE_B);

    expect(existsSync(challenge)).toBe(true);
    expect(keyAt(home)).toBe('key-legacy');
    expect(credentialAt(home)).toBe('legacy-newer-default');

    writeFileSync(join(dir, `approved-${ALICE}`), 'dcar-login');
    expect(await m.requestMeegoLogin(ALICE_A, 'dcar', APP_A)).toEqual({ state: 'ready' });
    expect(begins()).toBe(1);
    expect(readFileSync(join(home, '.meegle', 'credentials-dcar.enc'), 'utf8')).toBe('dcar-login');
    expect(m.sharedLoginConsented(APP_A, ALICE_A)).toBe(true);
    expect(m.sharedLoginConsented(APP_B, ALICE_B)).toBe(true);
  });

  it('moves a live legacy challenge so its original link completes at the person store', async () => {
    m.recordPerson(APP_A, ALICE_A, ALICE);
    const home = m.ensureMeegoStore(ALICE_A);
    writeFileSync(join(home, '.meegle', '.machine-key'), 'key-current');
    writeFileSync(join(home, '.meegle', 'credentials-bytedcli.enc'), 'current-default');

    // B starts before its mapping is known, so its pending challenge is under
    // the legacy open_id HOME and carries no shared-owner/requester fence.
    const first = await m.requestMeegoLogin(ALICE_B, 'dcar', APP_B);
    expect(first).toMatchObject({ state: 'link' });
    const legacyHome = join(root(), ALICE_B, 'epoch-0');
    const legacyChallenge = join(legacyHome, '.botmux-meego-challenge-dcar');
    const currentChallenge = join(home, '.botmux-meego-challenge-dcar');
    expect(existsSync(legacyChallenge)).toBe(true);
    m.stopAllMeegoPollers();

    m.recordPerson(APP_B, ALICE_B, ALICE);
    expect(m.meegoHomeFor(ALICE_B)).toBe(home);
    expect(existsSync(legacyChallenge)).toBe(false);
    expect(existsSync(currentChallenge)).toBe(true);
    expect(existsSync(join(root(), ALICE_B))).toBe(false);
    expect(keyAt(home)).toBe('key-current');
    expect(credentialAt(home)).toBe('current-default');

    writeFileSync(join(dir, `approved-${ALICE}`), 'legacy-dcar-login');
    expect(await m.requestMeegoLogin(ALICE_B, 'dcar', APP_B)).toEqual({ state: 'ready' });
    expect(begins()).toBe(1);
    expect(readFileSync(join(home, '.meegle', 'credentials-dcar.enc'), 'utf8')).toBe('legacy-dcar-login');
    // The old challenge had no persisted requester/epoch proof: completing it
    // must not mint consent for B. The card or an explicit /login can do that.
    expect(m.sharedLoginConsented(APP_B, ALICE_B)).toBe(false);
  });

  it('moves independent failure and retry state even when no challenge remains', async () => {
    m.recordPerson(APP_A, ALICE_A, ALICE);
    const home = m.ensureMeegoStore(ALICE_A);
    expect((await m.requestMeegoLogin(ALICE_B, 'dcar', APP_B)).state).toBe('link');
    m.stopAllMeegoPollers();
    const legacyHome = join(root(), ALICE_B, 'epoch-0');
    const now = Date.now();
    // Terminal state can outlive the challenge it retired. All three auxiliary
    // records must follow the union-id adoption, not just the challenge JSON.
    rmSync(join(legacyHome, '.botmux-meego-challenge-dcar'), { force: true });
    writeFileSync(join(legacyHome, '.botmux-meego-interrupted-dcar'), JSON.stringify({ token: 'legacy-token', at: now, generation: 2 }));
    writeFileSync(join(legacyHome, '.botmux-meego-not-saved-dcar'), JSON.stringify({ token: 'legacy-token', at: now, generation: 2 }));
    writeFileSync(join(legacyHome, '.botmux-meego-retry-generation-dcar'), JSON.stringify({ generation: 2 }));

    m.recordPerson(APP_B, ALICE_B, ALICE);
    expect(m.meegoHomeFor(ALICE_B)).toBe(home);
    expect(readFileSync(join(home, '.botmux-meego-interrupted-dcar'), 'utf8')).toContain('legacy-token');
    expect(readFileSync(join(home, '.botmux-meego-not-saved-dcar'), 'utf8')).toContain('legacy-token');
    expect(readFileSync(join(home, '.botmux-meego-retry-generation-dcar'), 'utf8')).toContain('2');
    expect(existsSync(join(root(), ALICE_B))).toBe(false);
    expect((await m.requestMeegoLogin(ALICE_B, 'dcar', APP_B)).state).toBe('not_saved');
  });

  it('replays a failed challenge migration without losing the legacy login consent', async () => {
    m.recordPerson(APP_A, ALICE_A, ALICE);
    const home = m.ensureMeegoStore(ALICE_A);
    expect((await m.requestMeegoLogin(ALICE_B, 'dcar', APP_B)).state).toBe('link');
    m.stopAllMeegoPollers();
    openIdLogin(ALICE_B, 'recoverable-legacy-login');
    machineKey(ALICE_B, 'key-legacy');
    const legacyStore = join(root(), ALICE_B, 'epoch-0', '.meegle');
    const challenge = join(home, '.botmux-meego-challenge-dcar');

    // A real directory at the target makes the challenge atomic write fail
    // with EISDIR. No credential rename may have committed before that failure.
    mkdirSync(challenge, { recursive: true });
    m.recordPerson(APP_B, ALICE_B, ALICE);
    expect(() => m.meegoHomeFor(ALICE_B)).toThrow();
    expect(existsSync(join(legacyStore, 'credentials-bytedcli.enc'))).toBe(true);
    expect(existsSync(join(home, '.meegle', 'credentials-bytedcli.enc'))).toBe(false);
    expect(m.sharedLoginConsented(APP_B, ALICE_B)).toBe(false);

    rmSync(challenge, { recursive: true, force: true });
    expect(m.meegoHomeFor(ALICE_B)).toBe(home);
    expect(existsSync(challenge)).toBe(true);
    expect(existsSync(join(root(), ALICE_B))).toBe(false);
    expect(credentialAt(home)).toBe('recoverable-legacy-login');
    expect(m.sharedLoginConsented(APP_B, ALICE_B)).toBe(true);

    writeFileSync(join(dir, `approved-${ALICE}`), 'recovered-dcar-login');
    expect(await m.requestMeegoLogin(ALICE_B, 'dcar', APP_B)).toEqual({ state: 'ready' });
    expect(begins()).toBe(1);
    expect(readFileSync(join(home, '.meegle', 'credentials-dcar.enc'), 'utf8')).toBe('recovered-dcar-login');
  });

  it('does not overwrite a newer current challenge with an older legacy token', async () => {
    const legacy = await m.requestMeegoLogin(ALICE_B, undefined, APP_B);
    const current = await m.requestMeegoLogin(ALICE_A, undefined, APP_A);
    if (legacy.state !== 'link' || current.state !== 'link') throw new Error('expected two pending challenges');
    m.stopAllMeegoPollers();
    const legacyPath = join(root(), ALICE_B, 'epoch-0', '.botmux-meego-challenge');
    const legacyRaw = JSON.parse(readFileSync(legacyPath, 'utf8'));
    legacyRaw.createdAt = Date.now() - 10_000;
    writeFileSync(legacyPath, JSON.stringify(legacyRaw));

    m.recordPerson(APP_A, ALICE_A, ALICE);
    const home = m.meegoHomeFor(ALICE_A);
    m.recordPerson(APP_B, ALICE_B, ALICE);
    m.meegoHomeFor(ALICE_B);
    const kept = JSON.parse(readFileSync(join(home, '.botmux-meego-challenge'), 'utf8'));
    expect(kept.authUrl).toBe(current.authUrl);
    expect(kept.token).not.toBe('tok-ou_alice_on_b');
    expect(existsSync(join(root(), ALICE_B))).toBe(false);

    writeFileSync(join(dir, `approved-${ALICE}`), 'newer-current-login');
    expect(await m.requestMeegoLogin(ALICE_A, undefined, APP_A)).toEqual({ state: 'ready' });
    expect(begins()).toBe(2);
  });

  it('drops an expired legacy challenge instead of extending its life through migration', async () => {
    const first = await m.requestMeegoLogin(ALICE_B, 'dcar', APP_B);
    expect(first.state).toBe('link');
    m.stopAllMeegoPollers();
    const legacyPath = join(root(), ALICE_B, 'epoch-0', '.botmux-meego-challenge-dcar');
    const expired = JSON.parse(readFileSync(legacyPath, 'utf8'));
    expired.createdAt = Date.now() - 26 * 60_000;
    writeFileSync(legacyPath, JSON.stringify(expired));

    m.recordPerson(APP_B, ALICE_B, ALICE);
    const home = m.meegoHomeFor(ALICE_B);
    expect(existsSync(join(home, '.botmux-meego-challenge-dcar'))).toBe(false);
    expect(existsSync(join(root(), ALICE_B))).toBe(false);

    // Approval of the expired URL cannot complete it; a fresh flow is required.
    writeFileSync(join(dir, `approved-${ALICE}`), 'expired-approval');
    expect(await m.requestMeegoLogin(ALICE_B, 'dcar', APP_B)).toMatchObject({ state: 'link' });
    expect(begins()).toBe(2);
  });

  it('keeps the person\'s store whole when another store has a tenant it lacks', async () => {
    openIdLogin(ALICE_A, 'default-login', 0, 1_800_000_000);
    machineKey(ALICE_A, 'key-a');
    m.recordPerson(APP_A, ALICE_A, ALICE);
    const home = m.meegoHomeFor(ALICE_A);

    openIdCredential(ALICE_B, 'credentials-dcar.enc', 'dcar-login', 0, 1_900_000_000);
    machineKey(ALICE_B, 'key-b');
    m.recordPerson(APP_B, ALICE_B, ALICE);
    m.meegoHomeFor(ALICE_B);

    expect(keyAt(home)).toBe('key-a');
    expect(readFileSync(join(home, '.meegle', 'credentials-bytedcli.enc'), 'utf8')).toBe('default-login');
    expect(existsSync(join(home, '.meegle', 'credentials-dcar.enc'))).toBe(false);
    expect(existsSync(join(root(), ALICE_B))).toBe(false);
  });

  it('a store with every tenant the person\'s has replaces it whole when newer on every shared profile', async () => {
    openIdLogin(ALICE_A, 'newer-default', 0, 1_800_000_000);
    openIdCredential(ALICE_A, 'credentials-dcar.enc', 'older-dcar', 0, 1_700_000_000);
    machineKey(ALICE_A, 'key-a');
    m.recordPerson(APP_A, ALICE_A, ALICE);
    const home = m.meegoHomeFor(ALICE_A);

    // The replacing store is at least as new on every shared profile and
    // strictly newer on both, so the whole-store swap never downgrades.
    openIdLogin(ALICE_B, 'older-default', 0, 1_800_000_100);
    openIdCredential(ALICE_B, 'credentials-dcar.enc', 'newer-dcar', 0, 1_800_000_001);
    machineKey(ALICE_B, 'key-b');
    m.recordPerson(APP_B, ALICE_B, ALICE);
    m.meegoHomeFor(ALICE_B);

    expect(keyAt(home)).toBe('key-b');
    expect(credentialAt(home)).toBe('older-default');
    expect(readFileSync(join(home, '.meegle', 'credentials-dcar.enc'), 'utf8')).toBe('newer-dcar');
  });

  it('keeps the newer person store when the legacy default is older despite an extra profile', async () => {
    // Kimi R5 probe: current default is newer; legacy has an older default plus
    // one extra older dcar. The old size/newest-OR rule let the legacy win and
    // downgrade the current default. The corrected predicate must keep the
    // person's whole store (and drop the un-mergeable legacy-only profile).
    openIdLogin(ALICE_A, 'CURRENT_NEWER_DEFAULT', 0, 1_800_000_000);
    machineKey(ALICE_A, 'key-a');
    m.recordPerson(APP_A, ALICE_A, ALICE);
    const home = m.meegoHomeFor(ALICE_A);

    openIdLogin(ALICE_B, 'LEGACY_OLDER_DEFAULT', 0, 1_700_000_000);
    openIdCredential(ALICE_B, 'credentials-dcar.enc', 'legacy-extra-dcar', 0, 1_600_000_000);
    machineKey(ALICE_B, 'key-b');
    m.recordPerson(APP_B, ALICE_B, ALICE);
    m.meegoHomeFor(ALICE_B);

    expect(keyAt(home)).toBe('key-a');
    expect(credentialAt(home)).toBe('CURRENT_NEWER_DEFAULT');
    expect(existsSync(join(home, '.meegle', 'credentials-dcar.enc'))).toBe(false);
    expect(existsSync(join(root(), ALICE_B))).toBe(false);
  });

  it('does not resurrect a revoked profile when another tenant has a post-logout login', async () => {
    openIdLogin(ALICE_A, 'pre-logout-default', 0, 1_700_000_000);
    m.bumpCliAuthEpoch(ALICE);
    openIdCredential(ALICE_A, 'credentials-dcar.enc', 'post-logout-dcar', 0, Date.now() / 1000 + 10);
    m.recordPerson(APP_A, ALICE_A, ALICE);

    const home = m.meegoHomeFor(ALICE_A);
    expect(home).toBe(join(root(), ALICE, 'epoch-1'));
    expect(existsSync(join(home, '.meegle', 'credentials-bytedcli.enc'))).toBe(false);
    expect(readFileSync(join(home, '.meegle', 'credentials-dcar.enc'), 'utf8')).toBe('post-logout-dcar');
  });

  it('drops revoked profiles, and keeps the person\'s live store over one lacking its tenant', async () => {
    openIdLogin(ALICE_A, 'person-default', 0, 1_800_000_000);
    m.recordPerson(APP_A, ALICE_A, ALICE);
    m.meegoHomeFor(ALICE_A);
    m.bumpCliAuthEpoch(ALICE);
    // Move the existing default credential into the person's current epoch
    // without changing its post-tombstone age.
    const liveHome = join(root(), ALICE, 'epoch-1', '.meegle');
    mkdirSync(liveHome, { recursive: true });
    writeFileSync(join(liveHome, 'credentials-bytedcli.enc'), 'person-current-default');
    utimesSync(join(liveHome, 'credentials-bytedcli.enc'), Date.now() / 1000 + 10, Date.now() / 1000 + 10);

    openIdLogin(ALICE_B, 'revoked-legacy-default', 0, 1_700_000_000);
    openIdCredential(ALICE_B, 'credentials-dcar.enc', 'live-legacy-dcar', 0, Date.now() / 1000 + 10);
    m.recordPerson(APP_B, ALICE_B, ALICE);
    m.meegoHomeFor(ALICE_B);

    const currentHome = m.meegoHomeFor(ALICE_A);
    expect(credentialAt(currentHome)).toBe('person-current-default');
    expect(existsSync(join(currentHome, '.meegle', 'credentials-dcar.enc'))).toBe(false);
  });

  it('a link a second bot also delivered counts as consent to both bots', async () => {
    m.recordPerson(APP_A, ALICE_A, ALICE);
    m.recordPerson(APP_B, ALICE_B, ALICE);
    const first = await m.requestMeegoLogin(ALICE_A, undefined, APP_A);
    if (first.state !== 'link' || !first.deliveryId) throw new Error('expected A delivery proof');
    m.confirmMeegoLoginLinkDelivery(first.deliveryId);
    const second = await m.requestMeegoLogin(ALICE_B, undefined, APP_B);
    expect(second).toMatchObject({ state: 'link', authUrl: first.authUrl });
    if (second.state !== 'link' || !second.deliveryId) throw new Error('expected B delivery proof');
    m.confirmMeegoLoginLinkDelivery(second.deliveryId);

    writeFileSync(join(dir, `approved-${ALICE}`), 'alice-login');
    expect(await m.requestMeegoLogin(ALICE_B, undefined, APP_B)).toEqual({ state: 'ready' });
    expect(m.sharedLoginConsented(APP_A, ALICE_A)).toBe(true);
    expect(m.sharedLoginConsented(APP_B, ALICE_B)).toBe(true);
  });

  it('a bot whose link delivery was never confirmed gets no consent from another bot\'s completion', async () => {
    m.recordPerson(APP_A, ALICE_A, ALICE);
    m.recordPerson(APP_B, ALICE_B, ALICE);
    const first = await m.requestMeegoLogin(ALICE_A, undefined, APP_A);
    if (first.state !== 'link' || !first.deliveryId) throw new Error('expected A delivery proof');
    m.confirmMeegoLoginLinkDelivery(first.deliveryId);
    const undelivered = await m.requestMeegoLogin(ALICE_B, undefined, APP_B);
    expect(undelivered).toMatchObject({ state: 'link', authUrl: first.authUrl });
    // No confirmMeegoLoginLinkDelivery for B: both private writes failed.

    writeFileSync(join(dir, `approved-${ALICE}`), 'alice-login');
    expect(await m.requestMeegoLogin(ALICE_A, undefined, APP_A)).toEqual({ state: 'ready' });
    expect(m.sharedLoginConsented(APP_A, ALICE_A)).toBe(true);
    expect(m.sharedLoginConsented(APP_B, ALICE_B)).toBe(false);
  });

  it('declining is remembered until the person consents', async () => {
    m.recordPerson(APP_B, ALICE_B, ALICE);
    m.declineSharedLoginConsent(APP_B, ALICE_B);
    expect(m.sharedLoginDeclined(APP_B, ALICE_B)).toBe(true);
    m.grantSharedLoginConsent(APP_B, ALICE_B);
    expect(m.sharedLoginDeclined(APP_B, ALICE_B)).toBe(false);
    expect(m.sharedLoginConsented(APP_B, ALICE_B)).toBe(true);
  });

  it('declining after allowing withdraws the existing consent', async () => {
    m.recordPerson(APP_B, ALICE_B, ALICE);
    m.grantSharedLoginConsent(APP_B, ALICE_B);
    expect(m.sharedLoginConsented(APP_B, ALICE_B)).toBe(true);

    m.declineSharedLoginConsent(APP_B, ALICE_B);
    expect(m.sharedLoginConsented(APP_B, ALICE_B)).toBe(false);
    expect(m.sharedLoginDeclined(APP_B, ALICE_B)).toBe(true);

    m.grantSharedLoginConsent(APP_B, ALICE_B);
    expect(m.sharedLoginConsented(APP_B, ALICE_B)).toBe(true);
    expect(m.sharedLoginDeclined(APP_B, ALICE_B)).toBe(false);
  });

  it('a person the directory does not know keeps a store of this bot\'s own that needs no consent', async () => {
    expect(m.meegoHomeFor(BOB_A)).toBe(join(root(), BOB_A, 'epoch-0'));
    expect(m.sharedLoginConsented(APP_A, BOB_A)).toBe(true);
  });

  it('first record wins across two daemons racing conflicting mappings', async () => {
    const moduleUrl = pathToFileURL(join(__dirname, '..', 'src', 'services', 'person-directory.ts')).href;
    const count = 40;
    const runDaemon = (side: string) => {
      const source = `
        import { existsSync, writeFileSync } from 'node:fs';
        import { recordPerson, personOf } from ${JSON.stringify(moduleUrl)};
        const dir = ${JSON.stringify(dir)};
        const side = ${JSON.stringify(side)};
        writeFileSync(dir + '/ready-' + side, '');
        const started = Date.now();
        while (!existsSync(dir + '/go') && Date.now() - started < 10000) {}
        const seen = {};
        for (let i = 0; i < ${count}; i++) {
          const openId = 'ou_race' + i;
          const unionId = 'on_union_' + side + '_' + i;
          recordPerson('cli_raceapp', openId, unionId);
          seen[openId] = personOf(openId)?.unionId;
        }
        console.log(JSON.stringify(seen));
      `;
      return new Promise<Record<string, string>>((resolve, reject) => {
        const child = spawnTsEvalWithRepoImports(source, { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout!.on('data', chunk => { stdout += chunk; });
        child.stderr!.on('data', chunk => { stderr += chunk; });
        child.on('error', reject);
        child.on('close', code => {
          if (code !== 0) { reject(new Error(`directory daemon ${side} exited ${code}: ${stderr}`)); return; }
          try { resolve(JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}')); } catch (error) { reject(error); }
        });
      });
    };

    const daemonA = runDaemon('a');
    const daemonB = runDaemon('b');
    for (let i = 0; i < 500 && !(existsSync(join(dir, 'ready-a')) && existsSync(join(dir, 'ready-b'))); i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    writeFileSync(join(dir, 'go'), '');
    const [a, b] = await Promise.all([daemonA, daemonB]);
    for (let i = 0; i < count; i++) {
      const openId = `ou_race${i}`;
      expect(a[openId]).toBe(b[openId]);
      expect(m.personOf(openId)?.unionId).toBe(a[openId]);
    }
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

  it('completing a shared challenge does not restore a bot that logged out', async () => {
    m.recordPerson(APP_A, ALICE_A, ALICE);
    m.recordPerson(APP_B, ALICE_B, ALICE);
    const first = await m.requestMeegoLogin(ALICE_A, undefined, APP_A);
    if (first.state !== 'link' || !first.deliveryId) throw new Error('expected A delivery proof');
    m.confirmMeegoLoginLinkDelivery(first.deliveryId);
    const second = await m.requestMeegoLogin(ALICE_B, undefined, APP_B);
    if (second.state !== 'link' || !second.deliveryId) throw new Error('expected B delivery proof');
    m.confirmMeegoLoginLinkDelivery(second.deliveryId);

    await m.revokeTriggerUserAuth({ openId: ALICE_A, appId: APP_A, brand: 'feishu', sessionDataDir: join(dir, 'data') });
    expect(m.sharedLoginConsented(APP_A, ALICE_A)).toBe(false);

    writeFileSync(join(dir, `approved-${ALICE}`), 'alice-login');
    expect(await m.requestMeegoLogin(ALICE_B, undefined, APP_B)).toEqual({ state: 'ready' });
    expect(m.sharedLoginConsented(APP_A, ALICE_A)).toBe(false);
    expect(m.sharedLoginConsented(APP_B, ALICE_B)).toBe(true);
  });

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
