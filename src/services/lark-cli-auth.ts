/**
 * Per-person `lark-cli` authorization via the device-code (QR) flow.
 *
 * Mirrors `bytedcli-auth.ts`: one HOME directory per person, and the CLI is
 * shelled out to with `HOME` pointed at it. See that file's header for why a
 * HOME beats capturing a token — the same reasoning applies, and lark-cli
 * resolves its config (`~/.lark-cli`) and credentials
 * (`~/.local/share/lark-cli/<appId>_<openId>.enc`) through `os.homedir()`,
 * measured in a scratch HOME (an empty HOME reports `not configured`).
 *
 * ## Why the lark-cli app instead of the bot app
 *
 * The previous trigger-user path minted a user token through **the bot's own
 * Feishu app** and injected it as env. That coupled "use lark-cli" to "your
 * account is inside that bot app's availability scope" — a person outside the
 * scope was stopped on the consent screen (`你没有…的使用权限`) before they
 * could ever authorize. The device-code flow runs against lark-cli's own app,
 * which is generally available, so no per-person allowlisting is needed.
 *
 * ## What is copied into each HOME (app material) vs. what is not (identity)
 *
 * A fresh HOME cannot initiate device flow on its own: the CLI needs a
 * configured app AND its real client secret (a dummy secret is rejected with
 * `The client secret is invalid`; a hand-written plaintext config is ignored as
 * `not configured`). So each HOME is seeded with three **machine-level** files
 * that are identical for every person:
 *
 *   <home>/.lark-cli/config.json                      minimal app entry, users:[]
 *   <home>/.local/share/lark-cli/master.key           lark-cli credential key
 *   <home>/.local/share/lark-cli/appsecret_<app>.enc  the APP secret (encrypted)
 *
 * None of those is a person. The per-person product — the user token — only
 * appears AFTER they scan, at
 * `<home>/.local/share/lark-cli/<appId>_<openId>.enc`, and is never copied
 * between HOMEs. The seed files come from the operator's own lark-cli install;
 * without one there is nothing to seed from and login reports "not configured".
 */
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { logger } from '../utils/logger.js';
import { isUsableOpenId } from '../utils/user-token.js';
import { cliAuthEpochAllows, readCliAuthEpoch, stampCliAuthEpoch } from './cli-auth-epoch.js';

/** Root under which each authorized person gets their own lark-cli HOME.
 *  Overridable for tests so a run never touches the real data dir. */
let larkCliHomeRootOverride: string | null = null;
/** @internal test-only */
export function __setLarkCliHomeRootForTest(root: string | null): void {
  larkCliHomeRootOverride = root;
}
/** Override the OPERATOR's HOME that app material is seeded from (test-only; in
 *  production this stays null and resolves to the real `os.homedir()`). */
let machineHomeOverride: string | null = null;
/** @internal test-only */
export function __setMachineHomeForTest(home: string | null): void {
  machineHomeOverride = home;
}
const LARK_CLI_HOME_ROOT_DEFAULT = join(homedir(), '.botmux', 'data', 'lark-cli-home');

/**
 * Resolve the HOME that holds the issuing app for a given person.
 *
 * Device login has no built-in public app: it MUST bind a real self-built app,
 * and that app's availability scope decides who can authorize. The only way to
 * guarantee a person sees a link they can actually approve (rather than a
 * "you do not have permission to use this app" page) is to mint their device
 * code with an app THEY can access — best, an app they created. Resolution:
 *
 *   1. test override (`__setMachineHomeForTest`)
 *   2. BOTMUX_LARK_CLI_ISSUER_HOME (explicit env; shared by everyone)
 *   3. the per-person issuer HOME: ~/.botmux/data/lark-cli-issuer-<openId>,
 *      if provisioned (created via `lark-cli config init --new` with HOME there)
 *   4. the botmux-managed shared issuer HOME (~/.botmux/data/lark-cli-app-bootstrap)
 *   5. the operator's own lark-cli HOME (back-compat)
 *
 * A per-person issuer wins over the shared one so each person's link is bound
 * to an app they own/are scoped into; the shared issuer is only the fallback
 * when nobody has provisioned a personal app.
 */
function issuerMachineHome(openId?: string): string {
  if (machineHomeOverride) return machineHomeOverride;
  const env = process.env.BOTMUX_LARK_CLI_ISSUER_HOME?.trim();
  if (env) return env;
  if (openId) {
    // Defensive: only accept a sane open-id-shaped segment, never a traversal.
    if (/^[A-Za-z0-9_-]{8,128}$/.test(openId)) {
      const personal = join(LARK_CLI_HOME_ROOT_DEFAULT, '..', `lark-cli-issuer-${openId}`);
      if (existsSync(join(personal, '.lark-cli', 'config.json'))) return personal;
    }
  }
  const managed = join(LARK_CLI_HOME_ROOT_DEFAULT, '..', 'lark-cli-app-bootstrap');
  if (existsSync(join(managed, '.lark-cli', 'config.json'))) return managed;
  return homedir();
}

/** Last-resort app id if the issuer HOME has no readable config. Normally the
 *  app id is read from the issuer HOME's lark-cli config (BOTMUX_LARK_CLI_ISSUER_HOME
 *  or the operator HOME); a wrong default here surfaces as a device-login failure,
 *  not a silent mis-issuance. */
const DEFAULT_LARK_CLI_APP_ID = 'cli_aa8021c36af9dcde';

/** Device-code challenges live about 10 minutes (lark-cli `expires_in: 600`).
 *  Expire ours a little sooner so a resume token we hand back is not refused the
 *  instant it is used. */
const CHALLENGE_TTL_MS = 9 * 60_000;

/** How long to wait on a lark-cli invocation. The device-code calls are
 *  network-bound; generous enough for a slow network, short enough that a wedged
 *  CLI cannot hold a turn open. */
const LARK_CLI_TIMEOUT_MS = 30_000;
/** Failed automatic polls must not stall every incoming turn during an outage. */
const AUTO_POLL_COOLDOWN_MS = 60_000;

/** Scopes the CLI needs to do the document/drive/wiki/sheets/IM reads a
 *  triggered task performs. This is lark-cli's own issuer app, not the bot app:
 *  the bot-OAuth DEFAULT_SCOPES no longer bundles the user-identity
 *  `im:resource` (it needs enterprise-admin approval there, see
 *  lark-scope-catalog.ts ON_DEMAND_USER_SCOPES), but this list keeps it so a
 *  switch of issuer does not narrow what already works. */
export const LARK_CLI_DEVICE_SCOPES = [
  'offline_access',
  'docx:document:readonly',
  'docs:document.content:read',
  'drive:drive.metadata:readonly',
  'drive:drive.search:readonly',
  'wiki:wiki:readonly',
  'sheets:spreadsheet:read',
  'sheets:spreadsheet.meta:read',
  'im:message:readonly',
  'im:resource',
];

/**
 * This person's private lark-cli HOME.
 *
 * Keyed by open_id so two people on one bot never share auth state. The id is
 * concatenated into a filesystem path, so a non-open-id (a `../`-shaped value)
 * must not redirect it at another directory.
 */
export function larkCliHomeFor(openId: string): string {
  if (!isUsableOpenId(openId)) {
    throw new Error(`[lark-cli-auth] unusable open_id: ${JSON.stringify(openId)}`);
  }
  return join(larkCliHomeRootOverride ?? LARK_CLI_HOME_ROOT_DEFAULT, openId);
}

/** Local inventory only: a HOME is a candidate, not proof of authorization. */
export function listLarkCliAuthOpenIds(): string[] {
  try {
    return readdirSync(larkCliHomeRootOverride ?? LARK_CLI_HOME_ROOT_DEFAULT, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && isUsableOpenId(entry.name) && entry.name.startsWith('ou_'))
      .map(entry => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

function larkCliConfigPath(home: string): string {
  return join(home, '.lark-cli', 'config.json');
}
function larkCliDataDir(home: string): string {
  return join(home, '.local', 'share', 'lark-cli');
}

/** Whether this person has ever completed a lark-cli login here. Cheap enough to
 *  call per turn; says nothing about whether the token is still valid (a login
 *  can expire — the call itself reports that). */
export function hasLarkCliHome(openId: string): boolean {
  try {
    const home = larkCliHomeFor(openId);
    // Revoke bumps the epoch before deleting the HOME. A CLI that rewrites
    // session files afterwards still fails this check until a new login stamps
    // the current epoch. A missing stamp is valid only at epoch 0.
    if (!cliAuthEpochAllows(openId, home)) return false;
    // A seeded-but-never-authorized HOME holds no per-person token yet; only a
    // real <appId>_<openId>.enc counts as "has logged in".
    // Count only a token for the app this HOME is configured for: after the
    // issuer changed, an old app's token is unreadable to lark-cli, and must
    // not keep the person on the "authorized" path where nobody polls a new
    // login (a re-seed interrupted mid-way, or an old device code completed
    // after another topic re-seeded).
    if (!existsSync(larkCliConfigPath(home))) return false;
    const seeded = seededAppId(home);
    const tokens = listUserTokenFiles(home);
    return seeded === undefined ? tokens.length > 0 : tokens.some(f => f.startsWith(`${seeded}_`));
  } catch { return false; }
}

/**
 * This person's lark-cli device-login state, for a status query.
 *
 * The per-person token file is encrypted, so expiry is not known here — only
 * whether a login exists. Does not seed a HOME, start a device flow, or read
 * the ciphertext.
 */
export function describeLarkCliAuth(openId: string): {
  state: 'authorized' | 'needs-login' | 'unknown';
} {
  if (!isUsableOpenId(openId)) return { state: 'unknown' };
  try {
    return { state: hasLarkCliHome(openId) ? 'authorized' : 'needs-login' };
  } catch {
    return { state: 'unknown' };
  }
}

/** Forget one person's lark-cli HOME entirely. Issuer app homes are not here. */
export function clearLarkCliAuth(openId: string): void {
  try { rmSync(larkCliHomeFor(openId), { recursive: true, force: true }); }
  catch { /* best-effort: absence is the desired state */ }
}

/**
 * `lark-cli auth logout` revokes the refresh token server-side, then clears
 * local users. Only when a HOME already exists — never mkdir one just to log
 * out. Failure (missing binary, non-zero exit) is reported as false; the
 * caller still deletes the local HOME.
 */
export async function logoutLarkCli(openId: string): Promise<boolean> {
  try {
    if (!isUsableOpenId(openId) || !existsSync(larkCliHomeFor(openId))) return false;
    const result = await runAsUser(openId, ['auth', 'logout', '--json']);
    return result.ok;
  } catch {
    return false;
  }
}

function listUserTokenFiles(home: string): string[] {
  try {
    return readdirSync(larkCliDataDir(home)).filter(f => /^cli_[A-Za-z0-9]+_ou_[A-Za-z0-9]+\.enc$/.test(f));
  } catch { return []; }
}

export interface LarkCliResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

/**
 * Test seam: replace the lark-cli invocation. Receives the argv and the HOME the
 * call would use, returns the same shape the real child reports. Production never
 * sets this; tests use it to script the device-flow conversation without lark-cli.
 */
export type LarkCliRunner = (args: string[], home: string) => Promise<LarkCliResult>;
let __runnerOverride: LarkCliRunner | null = null;
/** @internal test-only */
export function __setLarkCliRunnerForTest(runner: LarkCliRunner | null): void {
  __runnerOverride = runner;
}

/** Run `lark-cli` with HOME pointed at one person's directory. PATH and the rest
 *  of the environment are inherited (proxy/site/PATH resolution still needed);
 *  HOME is the whole identity mechanism. */
async function runAsUser(openId: string, args: string[]): Promise<LarkCliResult> {
  const home = larkCliHomeFor(openId);
  if (__runnerOverride) return __runnerOverride(args, home);
  return await new Promise<LarkCliResult>(resolve => {
    let child;
    try {
      child = spawn('lark-cli', args, {
        env: { ...process.env, HOME: home },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      resolve({ ok: false, stdout: '', stderr: e instanceof Error ? e.message : String(e) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok, stdout, stderr });
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      stderr += '\n[lark-cli-auth] timed out';
      finish(false);
    }, LARK_CLI_TIMEOUT_MS);
    child.stdout.on('data', d => { stdout += String(d); });
    child.stderr.on('data', d => { stderr += String(d); });
    // A missing binary lands here, not on a non-zero exit.
    child.on('error', err => { stderr += `\n${err.message}`; finish(false); });
    child.on('close', code => finish(code === 0));
  });
}

/**
 * Locate the operator's own lark-cli install to seed app material from.
 *
 * Resolved from the REAL (daemon) HOME at call time, never from the per-person
 * HOME we hand to the child — otherwise the first lookup is circular.
 */
function machineLarkCliPaths(openId?: string): {
  config: string; dataDir: string; appId: string;
  /** False when `appId` is the built-in fallback (config unreadable / no app). */
  appIdFromConfig: boolean;
} | null {
  const root = issuerMachineHome(openId);
  const config = join(root, '.lark-cli', 'config.json');
  const dataDir = join(root, '.local', 'share', 'lark-cli');
  if (!existsSync(config) || !existsSync(dataDir)) return null;
  let appId = DEFAULT_LARK_CLI_APP_ID;
  let appIdFromConfig = false;
  try {
    const picked = currentIssuerApp(JSON.parse(readFileSync(config, 'utf8')));
    if (picked) { appId = picked; appIdFromConfig = true; }
  } catch { /* fall back to the default app id */ }
  return { config, dataDir, appId, appIdFromConfig };
}

/**
 * The application lark-cli itself treats as current in a config: the profile
 * selected by `lark-cli profile use` (`currentApp`, a profile name or app id),
 * else the first configured app. Reading only the first app made `/login lark`
 * mint codes for a different application than `lark-cli auth status` showed
 * as soon as the operator switched profiles.
 */
export function currentIssuerApp(cfg: unknown): string | undefined {
  if (!cfg || typeof cfg !== 'object') return undefined;
  const { apps, currentApp } = cfg as { apps?: unknown; currentApp?: unknown };
  if (!Array.isArray(apps)) return undefined;
  const usable = apps.filter((a): a is { appId: string; name?: unknown } =>
    !!a && typeof a === 'object' && typeof (a as { appId?: unknown }).appId === 'string'
    && (a as { appId: string }).appId.startsWith('cli_'));
  if (typeof currentApp === 'string' && currentApp) {
    const selected = usable.find(a => a.name === currentApp) ?? usable.find(a => a.appId === currentApp);
    if (selected) return selected.appId;
    // lark-cli itself refuses this config ("profile not found"); keep issuing
    // with the first app as before, but leave a trace of the split.
    logger.warn(`[lark-cli-auth] issuer config selects profile ${JSON.stringify(currentApp)}, which does not exist; using the first app`);
  }
  return usable[0]?.appId;
}

/**
 * Seed a person's HOME with the machine-level app material so device flow can
 * start. Idempotent. Returns false when the operator's lark-cli has no app to
 * seed from (the caller turns that into a clear "lark-cli not set up" message).
 */
function ensureBootstrapped(openId: string): boolean {
  const machine = machineLarkCliPaths(openId);
  if (!machine) return false;
  const home = larkCliHomeFor(openId);
  const dataDir = larkCliDataDir(home);
  mkdirSync(join(home, '.lark-cli'), { recursive: true, mode: 0o700 });
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  const secretFile = join(dataDir, `appsecret_${machine.appId}.enc`);
  const masterKey = join(dataDir, 'master.key');
  const sourceSecret = join(machine.dataDir, `appsecret_${machine.appId}.enc`);
  const sourceMasterKey = join(machine.dataDir, 'master.key');
  // Check the issuer's material BEFORE touching this HOME: a profile without
  // its secret file must leave the person's existing state (and any device
  // code still valid on the server) exactly as it was.
  // The issuer is read fresh on every login, but this HOME was seeded once:
  // after the operator switches profile (or a personal issuer appears) the
  // person kept minting codes for the old app. Re-seed when the app changed.
  const seededApp = seededAppId(home);
  // Only an app the issuer config actually names may replace a seeded HOME: a
  // config that is unreadable for a moment (or lists no app) yields the
  // built-in fallback, which must never wipe a working login.
  const reseed = seededApp !== undefined && seededApp !== machine.appId && machine.appIdFromConfig;
  const needsCopy = reseed || !existsSync(secretFile) || !existsSync(masterKey);
  if (needsCopy && (!existsSync(sourceSecret) || !existsSync(sourceMasterKey))) {
    logger.warn(`[lark-cli-auth] could not seed app material for ${openId}: issuer ${machine.appId} has no secret or master key`);
    return false;
  }
  // Everything is staged next to its target first and only then renamed into
  // place, config last: a copy or write that fails leaves the HOME as it was
  // (never a new key under the old app's config, which lark-cli can no longer
  // decrypt and no later login would repair). Only a failing rename itself —
  // a disk fault — can stop part way; the next login re-seeds from there.
  const staged: Array<[string, string]> = [];
  const stage = (target: string, write: (tmp: string) => void) => {
    const tmp = `${target}.botmux-seed`;
    write(tmp);
    staged.push([tmp, target]);
  };
  try {
    if (reseed || !existsSync(secretFile)) stage(secretFile, tmp => copyFileSync(sourceSecret, tmp));
    if (reseed || !existsSync(masterKey)) stage(masterKey, tmp => copyFileSync(sourceMasterKey, tmp));

    // Minimal app entry: the secret is referenced from the encrypted file lark-cli
    // itself wrote (source "keychain"), and there are no users until someone
    // actually scans. Built from the operator's config shape, not hand-invented.
    if (reseed || !existsSync(larkCliConfigPath(home))) {
      let appEntry: unknown = null;
      try {
        const cfg = JSON.parse(readFileSync(machine.config, 'utf8')) as
          { apps?: Array<Record<string, unknown>> };
        const src = cfg.apps?.find(a => a.appId === machine.appId);
        if (src) {
          appEntry = {
            appId: src.appId,
            appSecret: src.appSecret,
            brand: src.brand ?? 'feishu',
            lang: src.lang ?? 'zh',
            users: [],
          };
        }
      } catch { /* fall through to the minimal literal */ }
      if (!appEntry) {
        appEntry = {
          appId: machine.appId,
          brand: 'feishu',
          lang: 'zh',
          // Without a reference to the encrypted-secret pointer, the CLI treats
          // this as not configured. The encrypted files were copied above; a
          // machine lacking a readable source config never reaches this path.
          users: [],
        };
      }
      const body = JSON.stringify({ apps: [appEntry] }, null, 2);
      stage(larkCliConfigPath(home), tmp => writeFileSync(tmp, body, { mode: 0o600 }));
    }
    for (const [tmp, target] of staged) renameSync(tmp, target);
  } catch (e) {
    for (const [tmp] of staged) { try { rmSync(tmp, { force: true }); } catch { /* best effort */ } }
    logger.warn(`[lark-cli-auth] could not seed app material for ${openId}: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
  if (reseed) {
    // Only now that the new material is fully in place: the old app's code and
    // tokens can no longer be used with it. Leaving the token would make
    // hasLarkCliHome() report "authorized" for a login the CLI cannot read.
    logger.info(`[lark-cli-auth] issuer changed for ${openId}: ${seededApp} -> ${machine.appId}; re-seeded`);
    clearChallenge(openId);
    for (const f of listUserTokenFiles(home)) {
      if (!f.startsWith(`${machine.appId}_`)) {
        try { rmSync(join(dataDir, f), { force: true }); } catch { /* best effort */ }
      }
    }
    try { rmSync(join(dataDir, `appsecret_${seededApp}.enc`), { force: true }); } catch { /* best effort */ }
  }
  return true;
}

/** The app this person's HOME was seeded for (undefined: not seeded yet or
 *  unreadable — the seeding path treats both as "write it"). */
function seededAppId(home: string): string | undefined {
  try {
    const cfg = JSON.parse(readFileSync(larkCliConfigPath(home), 'utf8')) as { apps?: Array<{ appId?: unknown }> };
    const id = cfg.apps?.[0]?.appId;
    return typeof id === 'string' ? id : undefined;
  } catch { return undefined; }
}

/** Where a started-but-unfinished login's resume token lives — inside that
 *  person's HOME, for the same reasons as bytedcli's challenge. */
function challengePath(openId: string): string {
  return join(larkCliHomeFor(openId), '.botmux-login-challenge');
}

/** The resume token + link from an in-progress login if still usable. */
export function pendingLarkCliChallenge(openId: string): { deviceCode: string; authUrl?: string; createdAt: number; autoPollAfter?: number; appId?: string } | null {
  try {
    const raw = JSON.parse(readFileSync(challengePath(openId), 'utf8')) as
      { deviceCode?: unknown; authUrl?: unknown; createdAt?: unknown; autoPollAfter?: unknown; appId?: unknown };
    if (typeof raw.deviceCode !== 'string' || typeof raw.createdAt !== 'number') return null;
    if (Date.now() - raw.createdAt > CHALLENGE_TTL_MS) return null;
    return {
      deviceCode: raw.deviceCode,
      ...(typeof raw.authUrl === 'string' ? { authUrl: raw.authUrl } : {}),
      createdAt: raw.createdAt,
      ...(typeof raw.autoPollAfter === 'number' && Number.isFinite(raw.autoPollAfter)
        ? { autoPollAfter: raw.autoPollAfter } : {}),
      ...(typeof raw.appId === 'string' ? { appId: raw.appId } : {}),
    };
  } catch { return null; }
}

function saveChallenge(openId: string, deviceCode: string, authUrl: string, appId: string | undefined): void {
  try {
    atomicWriteFileSync(
      challengePath(openId),
      JSON.stringify({ deviceCode, authUrl, createdAt: Date.now(), appId }),
      { mode: 0o600 },
    );
  } catch (e) {
    logger.debug(`[lark-cli-auth] could not persist the login challenge: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function clearChallengeIfCurrent(openId: string, deviceCode: string): void {
  try {
    const raw = JSON.parse(readFileSync(challengePath(openId), 'utf8')) as { deviceCode?: unknown };
    if (raw.deviceCode !== deviceCode) return;
  } catch { return; }
  clearChallenge(openId);
}

function clearChallenge(openId: string): void {
  try { rmSync(challengePath(openId), { force: true }); } catch { /* already gone */ }
}

function deferAutomaticPoll(openId: string, deviceCode: string): void {
  const challenge = pendingLarkCliChallenge(openId);
  // Do not resurrect an expired request or change a replacement challenge.
  if (!challenge || challenge.deviceCode !== deviceCode) return;
  try {
    atomicWriteFileSync(challengePath(openId), JSON.stringify({
      ...challenge, autoPollAfter: Date.now() + AUTO_POLL_COOLDOWN_MS,
    }), { mode: 0o600 });
  } catch {
    logger.debug('[lark-cli-auth] could not persist automatic poll cooldown');
  }
}

export interface LarkCliLoginChallenge {
  /** The page the person opens to authorize. */
  authUrl: string;
}

/**
 * Start a device-code login for one person and return the link (and a QR can be
 * rendered from it). Non-blocking (`--no-wait`): the CLI returns immediately
 * with a verification_url + device_code instead of holding a turn open, which
 * is the only shape that works when the authorizer is on the other side of a
 * chat.
 */
export async function beginLarkCliLogin(openId: string): Promise<LarkCliLoginChallenge | null> {
  const epochAtStart = readCliAuthEpoch(openId);
  const home = larkCliHomeFor(openId);
  if (existsSync(home) && !cliAuthEpochAllows(openId, home)) clearLarkCliAuth(openId);
  if (!ensureBootstrapped(openId)) {
    logger.warn('[lark-cli-auth] cannot begin login: operator lark-cli has no app to seed from');
    return null;
  }
  // Reuse a still-fresh, not-yet-completed challenge: several turns in quick
  // succession from one person who has not authorized must not mint a new code
  // (and invalidate the link already shown) on every message. A fresh scan
  // clears the challenge, so after they authorize a new code is correctly made.
  const pending = pendingLarkCliChallenge(openId);
  // A code minted for another app (left behind by an interrupted re-seed) is
  // not reused: completing it would land a token this HOME no longer reads.
  if (pending?.authUrl && !hasLarkCliHome(openId)
    && (pending.appId === undefined || pending.appId === seededAppId(home))) {
    return { authUrl: pending.authUrl };
  }
  // The app this code is minted for, read BEFORE the CLI runs: another topic
  // may re-seed the HOME while we wait, and the label must stay the issuer's.
  const mintedForApp = seededAppId(home);
  const { ok, stdout, stderr } = await runAsUser(openId, [
    'auth', 'login', '--no-wait', '--json', '--scope', LARK_CLI_DEVICE_SCOPES.join(' '),
  ]);
  let parsed: Record<string, unknown> | null = null;
  try { parsed = JSON.parse(stdout) as Record<string, unknown>; }
  catch { parsed = null; }
  const authUrl = typeof parsed?.verification_url === 'string' ? parsed.verification_url : undefined;
  const deviceCode = typeof parsed?.device_code === 'string' ? parsed.device_code : undefined;
  if (!ok || !authUrl || !deviceCode) {
    logger.warn(`[lark-cli-auth] could not start a login: ${stderr.trim() || stdout.trim() || 'no output'}`);
    return null;
  }
  // A revoke (or a newer login) won while the CLI was running. Leave the HOME
  // alone so that newer login is not deleted.
  if (readCliAuthEpoch(openId) !== epochAtStart) return null;
  stampCliAuthEpoch(openId, home);
  saveChallenge(openId, deviceCode, authUrl, mintedForApp);
  return { authUrl };
}

export type LarkCliLoginState = 'authorized' | 'pending' | 'failed';

/**
 * Poll a started login once (non-blocking). `pending` is the ordinary "the
 * person has not scanned yet" state, not an error.
 */
export async function completeLarkCliLogin(
  openId: string,
  deviceCode?: string,
): Promise<{ state: LarkCliLoginState; detail?: string }> {
  const code = deviceCode ?? pendingLarkCliChallenge(openId)?.deviceCode;
  if (!code) return { state: 'failed', detail: 'no active login — please start again' };
  const { ok, stdout, stderr } = await runAsUser(openId, ['auth', 'login', '--device-code', code, '--json']);
  let parsed: Record<string, unknown> | null = null;
  try { parsed = JSON.parse(stdout) as Record<string, unknown>; } catch { parsed = null; }
  if (ok) {
    // A successful poll means the user token is now on disk under this HOME.
    if (hasLarkCliHome(openId)) { clearChallenge(openId); return { state: 'authorized' }; }
    // ok but no token file yet — treat as pending rather than authorized.
    return { state: 'pending' };
  }
  // CLI error envelopes are written to stderr; older runners used stdout.
  if (!parsed?.error) {
    try { parsed = JSON.parse(stderr) as Record<string, unknown>; } catch { /* plain stderr */ }
  }
  const raw = String((parsed?.error as Record<string, unknown> | undefined)?.message ?? stderr).trim();
  if (/pending|not yet|waiting/i.test(raw)) return { state: 'pending' };
  // A bounded local wait or transport failure does not invalidate the server's
  // device code. Keep the same challenge so a later approval can still finish.
  // Only explicit terminal authorization outcomes justify issuing a new link.
  // lark-cli 1.0.96 reports device-flow terminal errors as subtype=unknown.
  // That subtype alone is not evidence of expiry or rejection.
  const denied = /access_denied|authorization_declined|authorization denied/i.test(raw);
  const invalidCode = /device[_ ]code.*(?:invalid|unknown)|invalid.*device[_ ]code/i.test(raw);
  const expired = /expired[_ ]token|(?:device[_ ]code|authorization).*expired/i.test(raw);
  if (denied || invalidCode || expired) {
    // Only the challenge this poll was about: a newer one (issued meanwhile,
    // e.g. after the issuer changed) must survive the old code's verdict.
    clearChallengeIfCurrent(openId, code);
  } else {
    deferAutomaticPoll(openId, code);
  }
  return { state: 'failed', detail: raw || undefined };
}

/**
 * Resolve the acting HOME for THIS turn, polling a pending device login once.
 *
 * A browser approval writes nothing locally: only the `--device-code` poll
 * lands the per-person token. Without this poll on the turn path, a person who
 * tapped the link and (as instructed) retried the operation would be refused
 * again until they guessed `/login done`. One poll per turn is the same shape
 * bytedcli already uses; a still-pending or failed poll resolves to null (the
 * caller refuses again). Temporary failures reuse the link and defer automatic
 * polls for one minute; explicit /login done calls complete directly. It never
 * manufactures a HOME, so someone who has not approved stays refused.
 */
export async function resolveLarkCliHomeForTurn(openId: string | undefined): Promise<string | null> {
  if (!openId) return null;
  try {
    if (!hasLarkCliHome(openId)) {
      const challenge = pendingLarkCliChallenge(openId);
      if (challenge && (challenge.autoPollAfter ?? 0) <= Date.now()) {
        await completeLarkCliLogin(openId);
      }
    }
    return hasLarkCliHome(openId) ? larkCliHomeFor(openId) : null;
  } catch {
    // A poll failure must not deny someone whose HOME is already on disk.
    return hasLarkCliHome(openId) ? larkCliHomeFor(openId) : null;
  }
}
