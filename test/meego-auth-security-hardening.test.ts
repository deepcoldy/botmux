/**
 * Behavioral security hardening tests for src/services/meego-auth.ts:
 * - Fail-closed delivery proof validation & revocation fencing
 * - Scoped QR cleanup path/symlink containment & no-symlink challenge writes
 * - Generation anti-replay across concurrent retries & cross-bot person isolation
 * - Strict HTTPS authUrl validation, redacted warning logs, and bounded caches
 */
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as auth from '../src/services/meego-auth.js';
import * as home from '../src/services/bytedcli-home.js';
import * as epoch from '../src/services/cli-auth-epoch.js';
import * as directory from '../src/services/person-directory.js';
import { logger } from '../src/utils/logger.js';

const APP_A = 'cli_sec_appa';
const APP_B = 'cli_sec_appb';
const ALICE_A = 'ou_sec_alice_a';
const ALICE_B = 'ou_sec_alice_b';
const ALICE_UNION = 'on_sec_alice_union';
const SOLO = 'ou_sec_solo';

const realSetTimeout = globalThis.setTimeout;

let dir: string;
let bin: string;
let savedPath: string | undefined;
let savedStubDir: string | undefined;

function resetDataRoots(): void {
  auth.stopAllMeegoPollers();
  const dataRoot = join(homedir(), '.botmux', 'data');
  for (const name of ['meego-home', 'shared-login-consent', 'cli-auth-epoch']) {
    rmSync(join(dataRoot, name), { recursive: true, force: true });
  }
  directory.__resetPersonDirectoryForTest();
}

function writeStubBytedcli(): void {
  writeFileSync(join(bin, 'bytedcli'), [
    '#!/bin/sh',
    'store="$HOME/.meegle"',
    'who=$(basename "$(dirname "$HOME")")',
    'printf "%s\\t%s\\n" "$HOME" "$*" >> "$STUB_DIR/cli.log"',
    '[ "$1" = -j ] && shift; shift',
    'if [ "$1" = login ] && [ "$2" = --begin ] && [ -f "$STUB_DIR/hold-begin" ]; then',
    '  printf "x\\n" >> "$STUB_DIR/begin-held"',
    '  i=0; while [ ! -f "$STUB_DIR/release-begin" ] && [ $i -lt 400 ]; do sleep 0.025; i=$((i + 1)); done',
    'fi',
    'case "$1 $2" in',
    '  "status ")',
    '    if [ -s "$store/credentials-bytedcli.enc" ]; then a=true; else a=false; fi',
    '    printf \'{"status":"success","data":{"official_meegle_cli_authenticated":%s}}\\n\' "$a" ;;',
    '  "login --begin")',
    '    n=$(( $(cat "$STUB_DIR/begins" 2>/dev/null || echo 0) + 1 )); echo $n > "$STUB_DIR/begins"',
    '    if [ -f "$STUB_DIR/custom-begin-url" ]; then',
    '      url=$(cat "$STUB_DIR/custom-begin-url")',
    '    else',
    '      url="https://meego.example/device?code=$who-$n"',
    '    fi',
    '    if [ -f "$STUB_DIR/custom-begin-token" ]; then',
    '      tok=$(cat "$STUB_DIR/custom-begin-token")',
    '    else',
    '      tok="tok-$who-$n"',
    '    fi',
    '    if [ -f "$STUB_DIR/custom-qr-path" ]; then',
    '      qr=$(cat "$STUB_DIR/custom-qr-path")',
    '      printf \'{"status":"success","data":{"verification_uri_complete":"%s","complete_token":"%s","qr_image_path":"%s"}}\\n\' "$url" "$tok" "$qr"',
    '    else',
    '      printf \'{"status":"success","data":{"verification_uri_complete":"%s","complete_token":"%s"}}\\n\' "$url" "$tok"',
    '    fi ;;',
    '  "login --complete")',
    '    mode=$(cat "$STUB_DIR/complete-mode" 2>/dev/null || echo timeout)',
    '    case "$mode" in',
    '      expired) printf \'%s\\n\' \'{"status":"success","data":{"login_status":"expired"}}\' ;;',
    '      unreadable) printf \'%s\\n\' \'{"status":"error","error":{"code":"MEEGLE_AUTH_LOGIN_FAILED","message":"Official meegle device-code login did not persist a usable profile session."}}\'; exit 1 ;;',
    '      success)',
    '        mkdir -p "$store" && printf "cred" > "$store/credentials-bytedcli.enc"',
    '        printf \'%s\\n\' \'{"status":"success","data":{"login_status":"success"}}\' ;;',
    '      *) printf \'%s\\n\' \'{"status":"error","error":{"code":"MEEGO_LOGIN_TIMEOUT"}}\'; exit 1 ;;',
    '    esac ;;',
    'esac',
    '',
  ].join('\n'));
  chmodSync(join(bin, 'bytedcli'), 0o755);
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!predicate()) {
    if (performance.now() > deadline) throw new Error('waitUntil timed out');
    await new Promise<void>(resolve => realSetTimeout(resolve, 15));
  }
}

async function settleRealIo(ms = 60): Promise<void> {
  await new Promise<void>(resolve => realSetTimeout(resolve, ms));
}

function cliCalls(): Array<{ home: string; args: string }> {
  const log = join(dir, 'cli.log');
  if (!existsSync(log)) return [];
  return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => {
    const [h, args] = line.split('\t');
    return { home: h!, args: args! };
  });
}

function beginsCount(): number {
  const file = join(dir, 'begins');
  return existsSync(file) ? Number(readFileSync(file, 'utf8').trim()) : 0;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'botmux-meego-hardening-'));
  bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  savedPath = process.env.PATH;
  savedStubDir = process.env.STUB_DIR;
  writeStubBytedcli();
  process.env.PATH = `${bin}:${savedPath}`;
  process.env.STUB_DIR = dir;
  resetDataRoots();
});

afterEach(() => {
  auth.__testOnly_setMeegoCacheLimits(null);
  auth.stopAllMeegoPollers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
  if (savedStubDir === undefined) delete process.env.STUB_DIR; else process.env.STUB_DIR = savedStubDir;
  rmSync(dir, { recursive: true, force: true });
  resetDataRoots();
});

describe('revocation fencing and fail-closed delivery validation', () => {
  it('fails closed for unknown, revoked, stopped, expired, retried, epoch-bumped, replaced, or corrupt delivery proofs', async () => {
    expect(auth.meegoLoginLinkStillCurrent('')).toBe(false);
    expect(auth.meegoLoginLinkStillCurrent('nonexistent-proof-id')).toBe(false);

    directory.recordPerson(APP_A, ALICE_A, ALICE_UNION);
    const first = await auth.requestMeegoLogin(ALICE_A, undefined, APP_A);
    if (first.state !== 'link' || !first.deliveryId) throw new Error('expected link with deliveryId');
    expect(auth.meegoLoginLinkStillCurrent(first.deliveryId)).toBe(true);

    // 1. Revocation via stopMeegoPollersForUser must immediately fail closed.
    auth.stopMeegoPollersForUser(ALICE_A);
    expect(auth.meegoLoginLinkStillCurrent(first.deliveryId)).toBe(false);

    // 2. Revocation via clearMeegoAuth must immediately fail closed.
    const second = await auth.requestMeegoLogin(ALICE_A, undefined, APP_A);
    if (second.state !== 'link' || !second.deliveryId) throw new Error('expected second link');
    expect(auth.meegoLoginLinkStillCurrent(second.deliveryId)).toBe(true);
    auth.clearMeegoAuth(ALICE_A);
    expect(auth.meegoLoginLinkStillCurrent(second.deliveryId)).toBe(false);

    // 3. Process teardown via stopAllMeegoPollers must fail closed.
    const third = await auth.requestMeegoLogin(ALICE_A, undefined, APP_A);
    if (third.state !== 'link' || !third.deliveryId) throw new Error('expected third link');
    expect(auth.meegoLoginLinkStillCurrent(third.deliveryId)).toBe(true);
    auth.stopAllMeegoPollers();
    expect(auth.meegoLoginLinkStillCurrent(third.deliveryId)).toBe(false);

    // 4. Explicit retry advancing generation invalidates old deliveryId even without not_saved marker.
    const fourth = await auth.requestMeegoLogin(ALICE_A, undefined, APP_A);
    if (fourth.state !== 'link' || !fourth.deliveryId) throw new Error('expected fourth link');
    expect(auth.meegoLoginLinkStillCurrent(fourth.deliveryId)).toBe(true);
    const retried = await auth.requestMeegoLogin(ALICE_A, undefined, APP_A, { retryNotSaved: true });
    if (retried.state !== 'link' || !retried.deliveryId) throw new Error('expected retried link');
    expect(auth.meegoLoginLinkStillCurrent(fourth.deliveryId)).toBe(false);
    expect(auth.meegoLoginLinkStillCurrent(retried.deliveryId)).toBe(true);

    // 5. Corrupt generation file fails closed (returns false, never throws).
    const genPath = join(home.meegoHomeFor(ALICE_A), '.botmux-meego-retry-generation');
    writeFileSync(genPath, '{corrupt-json');
    expect(auth.meegoLoginLinkStillCurrent(retried.deliveryId)).toBe(false);
    expect(auth.meegoLoginUrlStillCurrent(ALICE_A, undefined, retried.authUrl)).toBe(false);
    writeFileSync(genPath, JSON.stringify({ generation: 1 }));
    expect(auth.meegoLoginLinkStillCurrent(retried.deliveryId)).toBe(true);

    // 6. On-disk challenge replaced with a different token invalidates old proof.
    const challengePath = join(home.meegoHomeFor(ALICE_A), '.botmux-meego-challenge');
    const savedChallenge = JSON.parse(readFileSync(challengePath, 'utf8'));
    writeFileSync(challengePath, JSON.stringify({ ...savedChallenge, token: 'replaced-token' }));
    expect(auth.meegoLoginLinkStillCurrent(retried.deliveryId)).toBe(false);
    writeFileSync(challengePath, JSON.stringify(savedChallenge));
    expect(auth.meegoLoginLinkStillCurrent(retried.deliveryId)).toBe(true);

    // 7. Cross-process app-scoped openId epoch bump invalidates proof without local stop.
    epoch.bumpCliAuthEpoch(ALICE_A);
    expect(auth.meegoLoginLinkStillCurrent(retried.deliveryId)).toBe(false);

    // 8. Cross-process unionId epoch bump invalidates proof without local stop.
    const fifth = await auth.requestMeegoLogin(ALICE_A, undefined, APP_A);
    if (fifth.state !== 'link' || !fifth.deliveryId) throw new Error('expected fifth link');
    expect(auth.meegoLoginLinkStillCurrent(fifth.deliveryId)).toBe(true);
    epoch.bumpCliAuthEpoch(ALICE_UNION);
    expect(auth.meegoLoginLinkStillCurrent(fifth.deliveryId)).toBe(false);
    expect(auth.meegoLoginUrlStillCurrent(ALICE_A, undefined, fifth.authUrl)).toBe(false);
  });

  it('expires delivery proof once challenge TTL passes and keeps post-confirm checks accurate', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = new Date('2026-12-24T10:00:00Z').getTime();
    vi.setSystemTime(t0);

    directory.recordPerson(APP_A, ALICE_A, ALICE_UNION);
    const link = await auth.requestMeegoLogin(ALICE_A, undefined, APP_A);
    if (link.state !== 'link' || !link.deliveryId) throw new Error('expected link');

    // Confirming delivery records requestedBy once and keeps post-delivery
    // currentness valid while the challenge itself is still live and unrevoked.
    auth.confirmMeegoLoginLinkDelivery(link.deliveryId);
    const challengePath = join(home.meegoHomeFor(ALICE_A), '.botmux-meego-challenge');
    const afterConfirm = JSON.parse(readFileSync(challengePath, 'utf8'));
    expect(afterConfirm.requestedBy).toHaveLength(1);
    expect(auth.meegoLoginLinkStillCurrent(link.deliveryId)).toBe(true);

    // Confirmation is strictly one-shot: a second call cannot replay requestedBy.
    writeFileSync(challengePath, JSON.stringify({ ...afterConfirm, requestedBy: [] }));
    auth.confirmMeegoLoginLinkDelivery(link.deliveryId);
    const afterReplay = JSON.parse(readFileSync(challengePath, 'utf8'));
    expect(afterReplay.requestedBy).toEqual([]);

    // Once TTL passes, meegoLoginLinkStillCurrent fails closed.
    vi.setSystemTime(t0 + 26 * 60_000);
    expect(auth.meegoLoginLinkStillCurrent(link.deliveryId)).toBe(false);
  });

  it('blocks late confirmMeegoLoginLinkDelivery writes after cross-process revoke or retry generation advance', async () => {
    directory.recordPerson(APP_A, ALICE_A, ALICE_UNION);

    // Case A: cross-process openId epoch bump before confirmation.
    const linkA = await auth.requestMeegoLogin(ALICE_A, undefined, APP_A);
    if (linkA.state !== 'link' || !linkA.deliveryId) throw new Error('expected linkA');
    const challengePathA = join(home.meegoHomeFor(ALICE_A), '.botmux-meego-challenge');
    epoch.bumpCliAuthEpoch(ALICE_A);
    auth.confirmMeegoLoginLinkDelivery(linkA.deliveryId);
    expect(JSON.parse(readFileSync(challengePathA, 'utf8')).requestedBy).toBeUndefined();

    // Case B: cross-process unionId epoch bump before confirmation.
    const linkB = await auth.requestMeegoLogin(ALICE_A, undefined, APP_A);
    if (linkB.state !== 'link' || !linkB.deliveryId) throw new Error('expected linkB');
    const challengePathB = join(home.meegoHomeFor(ALICE_A), '.botmux-meego-challenge');
    epoch.bumpCliAuthEpoch(ALICE_UNION);
    auth.confirmMeegoLoginLinkDelivery(linkB.deliveryId);
    expect(JSON.parse(readFileSync(challengePathB, 'utf8')).requestedBy).toBeUndefined();

    // Case C: retry generation bumped on disk before confirmation.
    const linkC = await auth.requestMeegoLogin(ALICE_A, undefined, APP_A);
    if (linkC.state !== 'link' || !linkC.deliveryId) throw new Error('expected linkC');
    const homeC = home.meegoHomeFor(ALICE_A);
    const challengePathC = join(homeC, '.botmux-meego-challenge');
    writeFileSync(join(homeC, '.botmux-meego-retry-generation'), JSON.stringify({ generation: 2 }));
    auth.confirmMeegoLoginLinkDelivery(linkC.deliveryId);
    expect(JSON.parse(readFileSync(challengePathC, 'utf8')).requestedBy).toBeUndefined();
  });

  it('rejects a tampered challenge whose ownerEpoch disagrees with current meegoAuthEpoch in meegoLoginUrlStillCurrent', async () => {
    directory.recordPerson(APP_A, ALICE_A, ALICE_UNION);
    const link = await auth.requestMeegoLogin(ALICE_A, undefined, APP_A);
    if (link.state !== 'link') throw new Error('expected link');
    expect(auth.meegoLoginUrlStillCurrent(ALICE_A, undefined, link.authUrl)).toBe(true);

    const challengePath = join(home.meegoHomeFor(ALICE_A), '.botmux-meego-challenge');
    const raw = JSON.parse(readFileSync(challengePath, 'utf8'));
    writeFileSync(challengePath, JSON.stringify({ ...raw, ownerEpoch: raw.ownerEpoch + 1 }));
    expect(auth.meegoLoginUrlStillCurrent(ALICE_A, undefined, link.authUrl)).toBe(false);
    expect(auth.meegoLoginUrlStillCurrent(ALICE_A, 'unknown' as never, link.authUrl)).toBe(false);
    expect(auth.meegoLoginUrlStillCurrent(ALICE_A, undefined, 'javascript:alert(1)')).toBe(false);
  });
});

describe('QR artifact path containment and symlink protection', () => {
  it('never deletes HOME, .tmp itself, sibling-prefix paths, traversal targets, or symlink escapes', async () => {
    const userHome = home.ensureMeegoStore(SOLO);
    const tmpDir = join(userHome, '.tmp');
    mkdirSync(tmpDir, { recursive: true });
    const keepInTmp = join(tmpDir, 'keep-sibling.txt');
    writeFileSync(keepInTmp, 'keep');

    const credentialSentinel = join(userHome, '.meegle', 'sentinel.txt');
    writeFileSync(credentialSentinel, 'do-not-delete');

    const siblingEvilDir = join(userHome, '.tmp-evil');
    mkdirSync(siblingEvilDir, { recursive: true });
    const siblingEvilFile = join(siblingEvilDir, 'qr.png');
    writeFileSync(siblingEvilFile, 'sibling-data');

    const outsideVictimDir = join(dir, 'outside-victim');
    mkdirSync(outsideVictimDir, { recursive: true });
    const outsideVictimFile = join(outsideVictimDir, 'precious.txt');
    writeFileSync(outsideVictimFile, 'precious');

    const escapedSymlinkDir = join(tmpDir, 'escaped-link');
    symlinkSync(outsideVictimDir, escapedSymlinkDir);

    const adversarialPaths = [
      // Exact .tmp path (dirname would be userHome!)
      tmpDir,
      // Parent traversal inside .tmp
      join(tmpDir, '..', 'sentinel-dir', 'qr.png'),
      // Deep traversal to outside dir
      join(tmpDir, '..', '..', '..', 'outside-victim', 'qr.png'),
      // Sibling prefix matching naive startsWith
      siblingEvilFile,
      // Symlink subdirectory escaping .tmp
      join(escapedSymlinkDir, 'qr.png'),
    ];

    for (const badQrPath of adversarialPaths) {
      rmSync(join(userHome, '.botmux-meego-challenge'), { force: true });
      writeFileSync(join(dir, 'custom-qr-path'), badQrPath);
      const res = await auth.requestMeegoLogin(SOLO);
      expect(res.state).toBe('link');
      auth.stopAllMeegoPollers();

      expect(existsSync(credentialSentinel)).toBe(true);
      expect(readFileSync(credentialSentinel, 'utf8')).toBe('do-not-delete');
      expect(existsSync(tmpDir)).toBe(true);
      expect(existsSync(keepInTmp)).toBe(true);
      expect(existsSync(siblingEvilFile)).toBe(true);
      expect(existsSync(outsideVictimFile)).toBe(true);
    }

    // Direct child file under .tmp removes only that file, keeping .tmp and sibling files.
    const directQr = join(tmpDir, 'direct-qr.png');
    writeFileSync(directQr, 'png');
    rmSync(join(userHome, '.botmux-meego-challenge'), { force: true });
    writeFileSync(join(dir, 'custom-qr-path'), directQr);
    expect((await auth.requestMeegoLogin(SOLO)).state).toBe('link');
    auth.stopAllMeegoPollers();
    expect(existsSync(directQr)).toBe(false);
    expect(existsSync(tmpDir)).toBe(true);
    expect(existsSync(keepInTmp)).toBe(true);

    // Legitimate strict subdirectory under .tmp is cleaned up normally.
    const legitDir = join(tmpDir, 'bytedcli', 'meego-login-42');
    mkdirSync(legitDir, { recursive: true });
    const legitQr = join(legitDir, 'qr.png');
    writeFileSync(legitQr, 'png');
    rmSync(join(userHome, '.botmux-meego-challenge'), { force: true });
    writeFileSync(join(dir, 'custom-qr-path'), legitQr);
    expect((await auth.requestMeegoLogin(SOLO)).state).toBe('link');
    auth.stopAllMeegoPollers();
    expect(existsSync(legitDir)).toBe(false);
    expect(existsSync(tmpDir)).toBe(true);
    expect(existsSync(keepInTmp)).toBe(true);
  });

  it('replaces a pre-existing challenge symlink instead of overwriting the symlink target', async () => {
    const outsideTarget = join(dir, 'outside-target.json');
    writeFileSync(outsideTarget, 'UNTOUCHED-SENTINEL');

    // 1. writeChallengeIfAbsent (begin) must not follow a symlink planted before publish.
    const userHome = home.ensureMeegoStore(SOLO);
    const challengePath = join(userHome, '.botmux-meego-challenge');
    writeFileSync(join(dir, 'hold-begin'), '1');
    const pendingStart = auth.requestMeegoLogin(SOLO);
    await waitUntil(() => existsSync(join(dir, 'begin-held')));
    symlinkSync(outsideTarget, challengePath);
    writeFileSync(join(dir, 'release-begin'), '1');

    const started = await pendingStart;
    rmSync(join(dir, 'hold-begin'), { force: true });
    rmSync(join(dir, 'begin-held'), { force: true });
    rmSync(join(dir, 'release-begin'), { force: true });
    expect(started.state).toBe('link');
    expect(readFileSync(outsideTarget, 'utf8')).toBe('UNTOUCHED-SENTINEL');
    expect(lstatSync(challengePath).isSymbolicLink()).toBe(false);
    expect(lstatSync(challengePath).isFile()).toBe(true);

    // 2. confirmMeegoLoginLinkDelivery must not follow symlink.
    directory.recordPerson(APP_A, ALICE_A, ALICE_UNION);
    const link = await auth.requestMeegoLogin(ALICE_A, undefined, APP_A);
    if (link.state !== 'link' || !link.deliveryId) throw new Error('expected link');
    const aliceChallengePath = join(home.meegoHomeFor(ALICE_A), '.botmux-meego-challenge');
    const originalChallengeText = readFileSync(aliceChallengePath, 'utf8');
    const outsideConfirmTarget = join(dir, 'outside-confirm-target.json');
    writeFileSync(outsideConfirmTarget, originalChallengeText);
    rmSync(aliceChallengePath, { force: true });
    symlinkSync(outsideConfirmTarget, aliceChallengePath);

    auth.confirmMeegoLoginLinkDelivery(link.deliveryId);
    expect(readFileSync(outsideConfirmTarget, 'utf8')).toBe(originalChallengeText);
    expect(lstatSync(aliceChallengePath).isSymbolicLink()).toBe(false);
    expect(JSON.parse(readFileSync(aliceChallengePath, 'utf8')).requestedBy).toHaveLength(1);

    // 3. noteInterrupted(..., false) stripping inline interruptedAt must not follow symlink.
    const inlineChallengeText = JSON.stringify({
      ...JSON.parse(originalChallengeText),
      interruptedAt: Date.now() - 1000,
    });
    const outsideNoteTarget = join(dir, 'outside-note-target.json');
    writeFileSync(outsideNoteTarget, inlineChallengeText);
    rmSync(aliceChallengePath, { force: true });
    symlinkSync(outsideNoteTarget, aliceChallengePath);

    writeFileSync(join(dir, 'complete-mode'), 'timeout');
    const polled = await auth.requestMeegoLogin(ALICE_A, undefined, APP_A);
    expect(polled.state).toBe('link');
    expect(readFileSync(outsideNoteTarget, 'utf8')).toBe(inlineChallengeText);
    expect(lstatSync(aliceChallengePath).isSymbolicLink()).toBe(false);
    expect(JSON.parse(readFileSync(aliceChallengePath, 'utf8')).interruptedAt).toBeUndefined();
  });
});

describe('generation anti-replay race and cross-bot person isolation', () => {
  it('refuses to stamp an in-flight begin token with a newer retry generation when generation advances mid-flight', async () => {
    const userHome = home.ensureMeegoStore(SOLO);
    const challengePath = join(userHome, '.botmux-meego-challenge');
    const genPath = join(userHome, '.botmux-meego-retry-generation');

    // Case A: generation bumps from 0 -> 1 while --begin is in flight and no gen-1 challenge exists yet.
    writeFileSync(join(dir, 'hold-begin'), '1');
    const inFlight = auth.requestMeegoLogin(SOLO);
    await waitUntil(() => existsSync(join(dir, 'begin-held')));
    writeFileSync(genPath, JSON.stringify({ generation: 1 }));
    writeFileSync(join(dir, 'release-begin'), '1');

    const result = await inFlight;
    expect(result.state).toBe('unavailable');
    expect(existsSync(challengePath)).toBe(false);

    // Case B: generation bumps from 1 -> 2 while --begin is in flight and a gen-2 challenge already landed on disk.
    rmSync(join(dir, 'begin-held'), { force: true });
    rmSync(join(dir, 'release-begin'), { force: true });
    const inFlight2 = auth.requestMeegoLogin(SOLO);
    await waitUntil(() => existsSync(join(dir, 'begin-held')));
    writeFileSync(genPath, JSON.stringify({ generation: 2 }));
    writeFileSync(challengePath, JSON.stringify({
      token: 'fresh-gen2-token',
      authUrl: 'https://meego.example/device?code=gen2-winner',
      createdAt: Date.now(),
      generation: 2,
    }));
    writeFileSync(join(dir, 'release-begin'), '1');

    const result2 = await inFlight2;
    expect(result2).toEqual({ state: 'link', authUrl: 'https://meego.example/device?code=gen2-winner' });
    expect(JSON.parse(readFileSync(challengePath, 'utf8')).token).toBe('fresh-gen2-token');
  });

  it('does not reuse a stale-generation or stale-epoch challenge left on disk during writeChallengeIfAbsent', async () => {
    directory.recordPerson(APP_A, ALICE_A, ALICE_UNION);
    const aliceHome = home.ensureMeegoStore(ALICE_A);
    const challengePath = join(aliceHome, '.botmux-meego-challenge');
    const genPath = join(aliceHome, '.botmux-meego-retry-generation');

    // Hold --begin while another stale generation-0 challenge appears on disk at generation 1.
    writeFileSync(genPath, JSON.stringify({ generation: 1 }));
    writeFileSync(join(dir, 'hold-begin'), '1');
    const pending = auth.requestMeegoLogin(ALICE_A, undefined, APP_A);
    await waitUntil(() => existsSync(join(dir, 'begin-held')));
    writeFileSync(challengePath, JSON.stringify({
      token: 'stale-gen0-token',
      authUrl: 'https://meego.example/device?code=stale-gen0',
      createdAt: Date.now(),
      generation: 0,
      ownerKey: ALICE_UNION,
      ownerEpoch: 0,
    }));
    writeFileSync(join(dir, 'release-begin'), '1');

    const outcome = await pending;
    expect(outcome.state).toBe('link');
    if (outcome.state !== 'link') throw new Error('expected link');
    expect(outcome.authUrl).not.toContain('stale-gen0');
    const onDisk = JSON.parse(readFileSync(challengePath, 'utf8'));
    expect(onDisk.generation).toBe(1);
    expect(onDisk.token).not.toBe('stale-gen0-token');
  });

  it('invalidates sibling openId delivery proofs, stops sibling pollers, and serializes concurrent requests for the same person', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(new Date('2026-12-24T12:00:00Z'));

    directory.recordPerson(APP_A, ALICE_A, ALICE_UNION);
    directory.recordPerson(APP_B, ALICE_B, ALICE_UNION);

    // Concurrent requests across bot A and bot B serialize on unionId -> single --begin.
    const [resA, resB] = await Promise.all([
      auth.requestMeegoLogin(ALICE_A, undefined, APP_A),
      auth.requestMeegoLogin(ALICE_B, undefined, APP_B),
    ]);
    expect(resA.state).toBe('link');
    expect(resB.state).toBe('link');
    if (resA.state !== 'link' || !resA.deliveryId || resB.state !== 'link' || !resB.deliveryId) {
      throw new Error('expected links with deliveryIds');
    }
    expect(resA.authUrl).toBe(resB.authUrl);
    expect(beginsCount()).toBe(1);
    expect(auth.meegoLoginLinkStillCurrent(resA.deliveryId)).toBe(true);
    expect(auth.meegoLoginLinkStillCurrent(resB.deliveryId)).toBe(true);

    // Revoking/stopping via bot B must immediately invalidate bot A's proof AND stop bot A's poller.
    const completeBefore = cliCalls().filter(c => c.args.includes('--complete')).length;
    auth.stopMeegoPollersForUser(ALICE_B);
    expect(auth.meegoLoginLinkStillCurrent(resA.deliveryId)).toBe(false);
    expect(auth.meegoLoginLinkStillCurrent(resB.deliveryId)).toBe(false);

    vi.advanceTimersByTime(60_000);
    await settleRealIo(80);
    const completeAfter = cliCalls().filter(c => c.args.includes('--complete')).length;
    expect(completeAfter).toBe(completeBefore);
  });
});

describe('URL protocol validation, log redaction, and bounded replay caches', () => {
  it.each([
    ['http scheme', 'http://meego.example/device?code=1'],
    ['javascript scheme', 'javascript:alert(1)'],
    ['data scheme', 'data:text/html,<script>alert(1)</script>'],
    ['newline injection', 'https://meego.example/device\nInjected: yes'],
    ['leading whitespace', ' https://meego.example/device'],
    ['embedded credentials', 'https://attacker:secret@meego.example/device'],
  ])('rejects unsafe authUrl from provider (%s) without persisting a challenge', async (_label, badUrl) => {
    writeFileSync(join(dir, 'custom-begin-url'), badUrl);
    const result = await auth.requestMeegoLogin(SOLO);
    expect(result.state).toBe('unavailable');
    expect(existsSync(join(home.meegoHomeFor(SOLO), '.botmux-meego-challenge'))).toBe(false);
  });

  it('ignores a tampered non-HTTPS challenge on disk and mints a fresh HTTPS challenge', async () => {
    const userHome = home.ensureMeegoStore(SOLO);
    const challengePath = join(userHome, '.botmux-meego-challenge');
    writeFileSync(challengePath, JSON.stringify({
      token: 'tampered-tok',
      authUrl: 'javascript:alert(1)',
      createdAt: Date.now(),
      generation: 0,
    }));

    const result = await auth.requestMeegoLogin(SOLO);
    expect(result.state).toBe('link');
    if (result.state !== 'link') throw new Error('expected link');
    expect(result.authUrl.startsWith('https://')).toBe(true);
    expect(JSON.parse(readFileSync(challengePath, 'utf8')).authUrl).toBe(result.authUrl);
  });

  it('redacts URL query parameters, bearer tokens, cookies, and secret tokens in warning logs', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const userHome = home.ensureMeegoStore(SOLO);
    // Force readRetryGeneration to throw an error containing secrets by planting
    // a directory whose JSON read fails, AND spy on JSON.parse once to inject
    // a realistic secret-bearing error message through request()'s catch block.
    const genPath = join(userHome, '.botmux-meego-retry-generation');
    writeFileSync(genPath, '{}');
    const origParse = JSON.parse;
    vi.spyOn(JSON, 'parse').mockImplementationOnce(() => {
      throw new Error(
        'parse failed at https://meego.example/auth?access_token=topsecret_qs_99&code=abc#frag_secret '
        + 'Authorization: Bearer eyJ_super_secret_jwt complete_token=tok_secret_77 cookie="sid=secret_cookie_88"',
      );
    }).mockImplementation((text, reviver) => origParse(text, reviver));

    const result = await auth.requestMeegoLogin(SOLO);
    expect(result.state).toBe('unavailable');
    expect(warn).toHaveBeenCalled();
    const logged = warn.mock.calls.map(args => String(args[0])).join('\n');
    expect(logged).toContain('could not read or advance login state safely');
    expect(logged).not.toContain('topsecret_qs_99');
    expect(logged).not.toContain('frag_secret');
    expect(logged).not.toContain('eyJ_super_secret_jwt');
    expect(logged).not.toContain('tok_secret_77');
    expect(logged).not.toContain('secret_cookie_88');
  });

  it('bounds pendingLinkDeliveries by evicting the oldest entries when capacity is exceeded', async () => {
    auth.__testOnly_setMeegoCacheLimits({ maxPendingDeliveries: 4 });
    const users = Array.from({ length: 5 }, (_, idx) => ({
      openId: `ou_sec_cap_u_${idx}`,
      unionId: `on_sec_cap_u_${idx}`,
      appId: APP_A,
    }));
    for (const u of users) directory.recordPerson(u.appId, u.openId, u.unionId);

    const deliveryIds: string[] = [];
    for (const u of users) {
      const res = await auth.requestMeegoLogin(u.openId, undefined, u.appId);
      if (res.state !== 'link' || !res.deliveryId) throw new Error('expected link deliveryId');
      deliveryIds.push(res.deliveryId);
    }

    // With cap=4 and 5 deliveries minted sequentially, delivery 0 is evicted while 1..4 remain current.
    expect(auth.meegoLoginLinkStillCurrent(deliveryIds[0]!)).toBe(false);
    for (const id of deliveryIds.slice(1)) {
      expect(auth.meegoLoginLinkStillCurrent(id)).toBe(true);
    }
  });

  it('bounds clearedInterruptedPolls so long-lived daemons evict the oldest observations', async () => {
    auth.__testOnly_setMeegoCacheLimits({ maxClearedInterrupted: 4 });
    const user0 = 'ou_sec_int_0';
    const home0 = home.ensureMeegoStore(user0);
    const now = Date.now();
    const token0 = 'tok-int-0';
    const writeChallengeAndInterrupted = (uHome: string, tok: string, at: number) => {
      writeFileSync(join(uHome, '.botmux-meego-challenge'), JSON.stringify({
        token: tok,
        authUrl: `https://meego.example/device?code=${tok}`,
        createdAt: at,
        generation: 0,
      }));
      writeFileSync(join(uHome, '.botmux-meego-interrupted'), JSON.stringify({
        token: tok,
        at,
        generation: 0,
      }));
    };

    writeFileSync(join(dir, 'complete-mode'), 'timeout');
    writeChallengeAndInterrupted(home0, token0, now);
    expect((await auth.requestMeegoLogin(user0)).state).toBe('link');

    // Fill 4 newer distinct cleared-interrupted entries (cap=4 -> evicts user0's entry).
    for (let i = 1; i <= 4; i++) {
      const uid = `ou_sec_int_fill_${i}`;
      const uHome = home.ensureMeegoStore(uid);
      writeChallengeAndInterrupted(uHome, `tok-fill-${i}`, now);
      expect((await auth.requestMeegoLogin(uid)).state).toBe('link');
    }

    // Re-plant user0's interrupted evidence at the exact same timestamp and expire the challenge:
    // Because user0's clearedInterruptedPolls entry was evicted by the cap,
    // retireChallenge now observes the re-planted interrupted evidence and reports `not_saved`.
    writeChallengeAndInterrupted(home0, token0, now);
    writeFileSync(join(dir, 'complete-mode'), 'expired');
    expect(await auth.requestMeegoLogin(user0)).toEqual({ state: 'not_saved' });
  });
});
