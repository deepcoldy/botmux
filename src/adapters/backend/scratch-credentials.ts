/**
 * Scratch transport-credential enumeration.
 *
 * Scratch's threat model is integrity (host writes are COW-isolated), NOT
 * confidentiality: other people's tokens and login state stay readable (see
 * the user-token note below; lark-cli homes are not masked). The per-person
 * masks here only reduce exposure. The design does promise a "fixed credential
 * mask" for botmux's own transport secrets:
 * the in-sandbox CLI must not be able to READ botmux/Lark transport secrets
 * from the real disk (it sends exclusively through the outbox relay). The
 * oncall whitelist gets this for free (the whole fs root is a fresh tmpfs and
 * only allow-listed paths exist); scratch mounts the REAL tree, so it must
 * enumerate and mask every secret explicitly.
 *
 * A hand-written list drifts (PR #1513 review found an early build that
 * listed only device-credential files and left bots.json readable). This
 * helper derives the set from the on-disk layout every spawn:
 *
 *  - every top-level FILE in each botmux authority home (bots.json + all
 *    atomic-write sidecars/backups, .dashboard-secret/-token/…);
 *  - every bot's send-cred.json under `<home>/bots/<appId>/`;
 *  - an external BOTS_CONFIG file (+ sidecar siblings) when set;
 *  - webhook signing key/secrets under the data dirs;
 *  - the shared lark-cli keystore (~/.lark-cli holds every app's secret).
 *
 * Files that don't exist are skipped. Per-person secret DIRECTORIES are masked
 * whether or not they exist yet: the overlay's lower layer is the live host, so
 * a directory (or a token file inside one) the daemon creates after spawn would
 * otherwise be readable inside a running session. A mask is a mount on the path
 * itself, so whatever later appears beneath it on the host stays hidden.
 */
import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { join, dirname, basename, resolve } from 'node:path';
import { homedir as osHomedir } from 'node:os';
import { hostBytedcliCredentialMask, hostBytedcliNativeCarvesForDenyPaths, resolveLarkCliLinuxStoreDir, type HostBytedcliMaskOptions } from '../cli/fs-policy.js';
import { BACKGROUND_JOBS_HOME_ROOT, MEEGO_HOME_ROOT } from '../../services/bytedcli-home.js';

export interface ScratchSecretInput {
  /** All botmux authority homes (~/.botmux + custom BOTMUX_HOME variants). */
  botmuxHomes: readonly string[];
  /** Session data dirs (webhook secrets + per-person tokens live here). */
  dataDirs: readonly string[];
  /** Resolved loaded BOTS_CONFIG path (may live outside any botmux home). */
  botsConfigPath?: string;
  /** OS user home, used to locate lark-cli keystores. Defaults to the real
   *  homedir(); probes/tests MUST pass an isolated temp home so enumeration
   *  never reads or writes the operator's real ~/.local/share/lark-cli. */
  homeDir?: string;
  /** Current session id, for the cli-identity per-session carve-out: the
   *  whole cli-identity/ directory is sealed (it holds every concurrent
   *  session's plaintext trigger-user tokens), but THIS session's own
   *  <sid>.<tool>.env/.bin/.turn files are returned as read-only carve paths
   *  (the governed CLI + `botmux send` need them). */
  sessionId?: string;
  /** When triggerUserAuth governs bytecloud and/or meego, mask host owner's
   *  bytedcli credential stores (e.g. `~/.local/share/bytedcli/data`). */
  maskHostBytedcliCredentials?: boolean | HostBytedcliMaskOptions;
  /** Worker-validated native files; only exact paths may be carved back out
   *  below a ByteCloud data-root mask in scratch. */
  hostBytedcliNativeReadOnlyPaths?: readonly string[];
}

export interface ScratchSecrets {
  /** Paths denied read+write in the sandbox. */
  denyPaths: string[];
  /** Paths re-opened READ-ONLY inside an otherwise denied dir. */
  readOnlyCarvePaths: string[];
  /** Native bytedcli paths re-opened from the merged COW view (NOT host-ro),
   *  preserving scratch's isolated-write semantics below a data-root mask. */
  nativeReadWriteCarvePaths?: string[];
}

// Trigger-user CLI identity lives in ONE per-session directory
// cli-identity/<sid>.bin/ (wrapper scripts) which also holds the credentials
// under <sid>.bin/.data/<tool>.env + .data/turn (#1543 layout). Binding this
// single DIRECTORY read-only (rather than individual env files) both:
//  (a) seals every OTHER session's files (the cli-identity/ parent is denied),
//  (b) avoids the bwrap single-file inode pin — atomicWrite renames the env
//      files in place, and a directory bind resolves names live so a persistent
//      tmux pane reads the refreshed identity each turn.
const CLI_IDENTITY_DIR = 'cli-identity';
const PER_PERSON_SECRET_DIRS = ['vc-meeting-daemon-auth', 'bytedcli-home', 'oauth-pending', 'oauth-claims', '.dashboard-secret.dispatch-launch-keys', 'session-turns'];
function sessionIdentityDirName(sessionId: string): string {
  return `${sessionId}.bin`;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}
function isFileOrLink(p: string): boolean {
  try { return !lstatSync(p).isDirectory(); } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}
function isDir(p: string): boolean {
  try { return lstatSync(p).isDirectory(); } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

export function enumerateScratchSecretPaths(input: ScratchSecretInput): ScratchSecrets {
  const out = new Set<string>();
  // Fixed host root: custom/core-only SESSION_DATA_DIR must not redirect the
  // mask away from detached jobs, including directories created after spawn.
  out.add(BACKGROUND_JOBS_HOME_ROOT);
  // Every person's Meego login. A sandboxed turn cannot follow its wrapper's
  // link into it, which the wrapper reads as "no shared login here".
  out.add(MEEGO_HOME_ROOT);
  const readOnlyCarve = new Set<string>();
  const nativeReadWriteCarve = new Set<string>();
  const homeDir = input.homeDir || osHomedir();
  // Bind numeric revocation metadata from the live host read-only, so a COW
  // snapshot or another daemon cannot retain or rewrite an earlier epoch.
  const epochDir = join(homeDir, '.botmux', 'data', 'cli-auth-epoch');
  if (input.sessionId && isDir(epochDir)) readOnlyCarve.add(epochDir);
  const addFile = (p: string | undefined): void => {
    if (p && isFileOrLink(p)) out.add(p);
  };
  const addDirectoryMask = (p: string): boolean => {
    let lst: ReturnType<typeof lstatSync>;
    try {
      lst = lstatSync(p);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
        out.add(p);
        return true;
      }
      // Secret enumeration must fail closed: an ESTALE/EIO/EACCES that later
      // clears must not leave a long-lived scratch pane without this mask.
      throw error;
    }
    if (lst.isDirectory()) {
      out.add(p);
      return true;
    }
    if (lst.isSymbolicLink()) {
      try {
        if (statSync(p).isDirectory()) {
          out.add(p);
          out.add(realpathSync(p));
          return true;
        }
        return false; // symlink to a regular file: never turn into a directory mask
      } catch (error) {
        if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
          // Dangling symlink: mask the resolved target directory instead of the
          // dangling link path itself (bwrap rejects bind-mounting dangling links).
          out.add(resolve(dirname(p), readlinkSync(p)));
          return true;
        }
        throw error;
      }
    }
    return false;
  };
  // Unlike addDirectoryMask, bytedcli's split boundary contains individual
  // files as well as directories. Both are masked whether present or absent;
  // a symlink's target is included so an alias cannot expose the same secret.
  const addCredentialMask = (p: string): void => {
    let lst: ReturnType<typeof lstatSync>;
    try {
      lst = lstatSync(p);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
        out.add(p);
        return;
      }
      throw error;
    }
    out.add(p);
    if (!lst.isSymbolicLink()) return;
    try {
      out.add(realpathSync(p));
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
        out.add(resolve(dirname(p), readlinkSync(p)));
        return;
      }
      throw error;
    }
  };

  for (const home of input.botmuxHomes) {
    let entries: string[];
    try { entries = readdirSync(home); } catch (error) {
      if (isMissing(error)) continue;
      throw error;
    }
    for (const name of entries) {
      const p = join(home, name);
      // Top-level FILES are daemon-level authority (bots.json + every
      // sidecar/backup, .dashboard-secret/-token). Directories (bots/, data/,
      // bin/, …) are NOT masked wholesale: the per-bot secret files inside
      // bots/ are enumerated right below, the data dir has its own webhook
      // entries, and the CLI may need non-secret siblings through COW.
      if (isFileOrLink(p)) {
        out.add(p);
      } else if (name === 'bots' && isDir(p)) {
        let appDirs: string[];
        try { appDirs = readdirSync(p); } catch (error) {
          if (isMissing(error)) continue;
          throw error;
        }
        for (const app of appDirs) {
          addFile(join(p, app, 'send-cred.json'));
        }
      }
    }
  }

  // External BOTS_CONFIG (possibly outside any botmux home) + sidecars in the
  // same directory that share its basename prefix (bots.json.bak-*, .tmp …).
  if (input.botsConfigPath) {
    const cfg = input.botsConfigPath;
    addFile(cfg);
    const dir = dirname(cfg);
    const stem = basename(cfg);
    try {
      for (const name of readdirSync(dir)) {
        if (name !== stem && name.startsWith(stem)) addFile(join(dir, name));
      }
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }

  for (const dataDir of input.dataDirs) {
    // The fixed per-person dirs below are masked even when the data dir itself
    // does not exist yet: a custom SESSION_DATA_DIR leaves ~/.botmux/data to be
    // created by the first login, which may land mid-session.
    const dataDirExists = isDir(dataDir);
    // Webhook signing material in session data dirs.
    addFile(join(dataDir, 'webhook-master.key'));
    addFile(join(dataDir, 'webhook-secrets.json'));
    addFile(join(dataDir, 'feedback-webhook-secrets.json'));
    addFile(join(dataDir, 'master.key'));

    // Per-PERSON OAuth User Access Tokens. Named dynamically
    // (user-token-<appId>-<openId>.json, legacy user-token-<appId>.json /
    // user-token.json), so scan the data-dir top level by prefix rather than
    // a fixed list. Exposure reduction only: a token file created after spawn
    // is NOT masked, which is one reason scratch is not a credential boundary
    // (tokenStoreProtection counts only the allowlist sandbox).
    if (dataDirExists) {
      try {
        for (const name of readdirSync(dataDir)) {
          if (name === 'user-token.json' || name.startsWith('user-token-')) {
            addFile(join(dataDir, name));
          }
        }
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }

    // Per-person secret subdirectories (whole dirs, present or not — see the
    // header): VC daemon auth tokens, each person's bytedcli login HOME and the
    // pending OAuth logins. The CLI never needs these inside a scratch turn
    // (they are daemon-side / per-owner).
    for (const secretDir of PER_PERSON_SECRET_DIRS) {
      addDirectoryMask(join(dataDir, secretDir));
    }

    // Trigger-user CLI identity dir: holds EVERY concurrent session's
    // plaintext user access tokens, one file set per session. Seal the whole
    // directory (so one scratch turn can't read another person's token), then
    // carve back READ-ONLY exactly this session's own files the governed CLI
    // / `botmux send` wrapper sources at runtime. Mirrors fs-policy's
    // per-session grants; never grant the parent.
    const cliIdentityDir = join(dataDir, CLI_IDENTITY_DIR);
    if (addDirectoryMask(cliIdentityDir)) {
      if (input.sessionId) {
        const ownDir = join(cliIdentityDir, sessionIdentityDirName(input.sessionId));
        if (existsSync(ownDir)) readOnlyCarve.add(ownDir);
      }
    }
  }

  // Shared lark-cli keystore(s) holding every app's encrypted appsecret + the
  // master.key that decrypts them. On Linux the REAL store is
  // ~/.local/share/lark-cli (or $LARKSUITE_CLI_DATA_DIR/lark-cli) — NOT
  // ~/.lark-cli (a separate legacy form). Mask every form that exists; missing
  // ones are dropped. (macOS uses ~/Library/Application Support/lark-cli,
  // handled by the darwin module's authority-root seal.)
  const larkStoreCandidates = new Set<string>([
    join(homeDir, '.lark-cli'),
    resolveLarkCliLinuxStoreDir(process.env.LARKSUITE_CLI_DATA_DIR, homeDir),
  ]);
  for (const p of larkStoreCandidates) {
    try {
      lstatSync(p);
      out.add(p);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }

  // Host bytedcli / ByteCloud / Meego credential stores. A ByteCloud data-root
  // mask covers dynamic JWT names; only exact native-Meego paths may be carved
  // back out. Meego-only governance masks files/directories individually so
  // native ByteCloud keeps its previous read access.
  const hostBytedcliMask = hostBytedcliCredentialMask(homeDir, input.maskHostBytedcliCredentials);
  for (const p of hostBytedcliMask.denyPaths) addCredentialMask(p);
  const nativeCandidates = new Set(hostBytedcliMask.nativeReadOnlyPaths);
  const requestedNativePaths = (input.hostBytedcliNativeReadOnlyPaths ?? hostBytedcliMask.nativeReadOnlyPaths)
    .filter(p => nativeCandidates.has(p));
  const nativePaths = hostBytedcliNativeCarvesForDenyPaths(
    requestedNativePaths,
    hostBytedcliMask.denyPaths,
    [...out],
  );
  for (const p of nativePaths) {
    if (!existsSync(p)) continue;
    // Without the worker's realpath validation, never follow a file-level link
    // into an arbitrary secret. Parent/data-root symlink aliases are fine.
    if (input.hostBytedcliNativeReadOnlyPaths === undefined && lstatSync(p).isSymbolicLink()) continue;
    nativeReadWriteCarve.add(p);
  }

  return {
    denyPaths: [...out],
    readOnlyCarvePaths: [...readOnlyCarve],
    ...(nativeReadWriteCarve.size ? { nativeReadWriteCarvePaths: [...nativeReadWriteCarve] } : {}),
  };
}

/** Back-compat flat list (deny + ro-carve are all "secret-adjacent"); used by
 *  callers that only need the full denied set. */
export function enumerateScratchSecretPathList(input: ScratchSecretInput): string[] {
  return enumerateScratchSecretPaths(input).denyPaths;
}
