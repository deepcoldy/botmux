/**
 * Host-side CLI runtime update monitor.
 *
 * `cliId` selects an adapter protocol; a configured runtime identifies the
 * concrete distribution that implements that protocol.  Keeping those axes
 * separate is especially important for Codex-compatible forks: their release
 * stream must never be compared with @openai/codex merely because they reuse
 * the Codex adapter.
 *
 * Every probe is read-only.  Botmux persists status and may notify the owner,
 * and never initiates installation. A separate owner card action can opt in.
 */
import { execFile } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { redactChildEnv } from '../utils/child-env.js';
import { isRemoteBackendId } from './remote-cli-ids.js';
import { withExclusiveFileLockAsync } from '../utils/file-flock.js';
import { withFileLock, FileLockTimeoutError } from '../utils/file-lock.js';
import { globalInstallUpdateLockTargetIn } from './global-install-lock.js';
import { installCliRuntime, npmGlobalPrefix, readCliInstallVersion, type CliRuntimeInstallPlan } from './cli-runtime-install.js';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { isCanonicalStableVersion, parseVersion } from './update-check.js';
import {
  cliUpdateIsNewer, cursorSameReleaseDay, fetchNativeCliLatest, updateCliId, validCliUpdateVersion,
  vendorSelfUpdateCommand, VENDOR_CLI_NAMES, type CliUpdateId,
} from './cli-runtime-vendors.js';
import { localeForBot, t, type Locale } from '../i18n/index.js';
import {
  isValidNpmPackageName,
  type CliRuntimeConfig,
  type CliRuntimeUpdateConfig,
} from '../adapters/cli/runtime.js';

export const CLI_RUNTIME_UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1_000;
export const CLI_RUNTIME_UPDATE_TICK_MS = 60 * 60 * 1_000;
export const CLI_RUNTIME_UPDATE_INITIAL_DELAY_MS = 20_000;

export type CliRuntimeUpdateProvider = 'internal' | 'auto' | 'self' | 'npm' | 'vendor';

export interface CliRuntimeUpdateTarget {
  cliId: CliUpdateId;
  runtimeId: string;
  displayName: string;
  binPath: string;
  provider: CliRuntimeUpdateProvider;
  /** Explicit npm source, or the exact owner discovered for an auto target. */
  packageName?: string;
  /** Package root discovered for an auto target; never user-controlled. */
  packageRoot?: string;
  wrapped?: true;
}

export interface ConfiguredCliRuntime {
  cliId: string;
  cliPathOverride?: string;
  wrapperCli?: string;
  backendType?: string;
  cliRuntime?: CliRuntimeConfig;
}

export interface CliRuntimeUpdateEntry {
  cliId: CliUpdateId;
  runtimeId: string;
  displayName: string;
  /** Executable path as discovered at probe time. Display-only: it may be a
   * short-lived launcher symlink (e.g. FNM's per-shell `fnm_multishells`), so
   * it must never be part of the persisted identity. */
  binPath: string;
  /** Canonical realpath of the installation this entry tracks, captured when
   * the entry was written. This is the stable persistence identity: a rotating
   * `binPath` that resolves here must reuse the same TTL/notification state
   * instead of minting a fresh row every tick. */
  installationPath: string;
  provider: CliRuntimeUpdateProvider;
  /** Explicit npm source, when configured. Persisted so source changes can
   * invalidate the TTL/status cache instead of inheriting another package. */
  packageName?: string;
  /** Stable identity of the configured update source (provider + npm package). */
  sourceFingerprint: string;
  managed: boolean;
  current: string | null;
  latest: string | null;
  updateAvailable: boolean;
  updateCommand: string | null;
  installTarget?: string;
  lastCheckedAt: number;
  lastNotifiedVersion?: string;
  upgradeCard?: CliRuntimeUpgradeCardBinding;
  lastNotifiedUpgradeKey?: string;
}

interface CliRuntimeUpgradeCardBinding {
  nonce: string;
  messageId: string;
  appId: string;
  ownerOpenId: string;
}

export interface CliRuntimeUpdateStore {
  entries: Record<string, CliRuntimeUpdateEntry>;
}

export interface CliRuntimeUpdateProbeResult {
  current: string;
  latest: string | null;
  managed: boolean;
  updateCommand: string | null;
  /** Exact npm owner selected by auto provenance. */
  packageName?: string;
  installTarget?: string;
}

/** Backward-compatible name retained for importers/tests written when only the
 * official Codex distribution was supported. */
export type CodexUpdateProbeResult = CliRuntimeUpdateProbeResult;

export interface NpmPackageProvenance {
  packageName: string;
  packageRoot: string;
}

export interface CodexUpdateProbeDeps {
  runFile?: (bin: string, args: string[], timeoutMs: number) => Promise<string>;
  /** Legacy official-Codex registry injection. */
  fetchLatest?: () => Promise<string | null>;
  fetchNativeLatest?: typeof fetchNativeCliLatest;
  resolveVendorCommand?: typeof vendorSelfUpdateCommand;
  fetchNpmLatest?: (packageName: string) => Promise<string | null>;
  resolveNpmPackage?: (binPath: string) => NpmPackageProvenance | null;
}

export type BuiltinCodexUpdateSource = 'internal' | 'none';
export type ReadBuiltinCodexUpdateSource = () =>
  | BuiltinCodexUpdateSource
  | undefined
  | Promise<BuiltinCodexUpdateSource | undefined>;

export async function cliRuntimeUpdateEnabled(
  target: CliRuntimeUpdateTarget,
  readSource?: ReadBuiltinCodexUpdateSource,
): Promise<boolean> {
  return target.provider !== 'internal' || (await readSource?.()) !== 'none';
}

export interface CliRuntimeUpdateAuditDeps {
  builtinCodexUpdateSource?: ReadBuiltinCodexUpdateSource;
  now: () => number;
  targets: () => CliRuntimeUpdateTarget[] | Promise<CliRuntimeUpdateTarget[]>;
  readStore: () => CliRuntimeUpdateStore;
  writeStore: (store: CliRuntimeUpdateStore) => void;
  probe: (target: CliRuntimeUpdateTarget) => Promise<CliRuntimeUpdateProbeResult>;
  forceProbes?: ReadonlySet<string>;
  /** Cheap local provenance refresh used before applying the 24h network TTL. */
  resolveAutoPackage?: (binPath: string) => NpmPackageProvenance | null;
  upgradeNoticeKey?: (entry: CliRuntimeUpdateEntry, target: CliRuntimeUpdateTarget) => string | undefined;
  notify?: (entry: CliRuntimeUpdateEntry, target: CliRuntimeUpdateTarget) => Promise<CliRuntimeUpgradeCardBinding | void>;
  log?: (message: string) => void;
}

export interface CliRuntimeUpdateMonitorWiring {
  builtinCodexUpdateSource?: ReadBuiltinCodexUpdateSource;
  dataDir: string;
  primaryLarkAppId: string;
  ownerOpenId: () => string | undefined;
  dashboardUrl?: () => string | undefined;
  targets: () => CliRuntimeUpdateTarget[] | Promise<CliRuntimeUpdateTarget[]>;
  sendCard: (openId: string, cardJson: string) => Promise<string | void>;
  log?: (message: string) => void;
  cardUpgrade?: {
    updateCard: (messageId: string, cardJson: string) => Promise<void>;
    isAdmin: (openId: string) => boolean;
    isCardGone?: (error: unknown) => boolean;
  };
}

const STORE_FILE = 'cli-runtime-updates.json';
const STORE_NEEDS_REWRITE = Symbol('cli-runtime-update-store-needs-rewrite');

type CliRuntimeUpdateStoreWithMigration = CliRuntimeUpdateStore & {
  [STORE_NEEDS_REWRITE]?: true;
};

interface ValidatedStoreEntry {
  entry: CliRuntimeUpdateEntry;
  needsRewrite: boolean;
}

type CliRuntimeUpdatePolicyProvider = CliRuntimeUpdateProvider | 'none';

type CliRuntimeUpdateCandidate = Omit<CliRuntimeUpdateTarget, 'provider'> & {
  provider: CliRuntimeUpdatePolicyProvider;
};

function updateSourceFingerprint(
  provider: CliRuntimeUpdatePolicyProvider,
  packageName?: string,
): string {
  return JSON.stringify([
    provider,
    provider === 'npm' || provider === 'auto' ? packageName ?? '' : '',
  ]);
}

export function cliRuntimeUpdateStorePathIn(dataDir: string): string {
  return join(dataDir, STORE_FILE);
}

function validUpgradeBinding(raw: unknown): CliRuntimeUpgradeCardBinding | undefined {
  if (!raw || typeof raw !== 'object') return;
  const { nonce, messageId, appId, ownerOpenId } = raw as Record<string, unknown>;
  if (typeof nonce === 'string' && /^[a-f0-9]{48}$/.test(nonce)
    && typeof messageId === 'string' && messageId.startsWith('om_')
    && typeof appId === 'string' && typeof ownerOpenId === 'string') {
    return { nonce, messageId, appId, ownerOpenId };
  }
}

function validEntry(raw: unknown): ValidatedStoreEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  const cliId = typeof v.cliId === 'string' && updateCliId(v.cliId);
  if (!cliId || cliId !== v.cliId || typeof v.binPath !== 'string' || !v.binPath) return null;
  if (typeof v.lastCheckedAt !== 'number' || !Number.isFinite(v.lastCheckedAt)) return null;
  // Entries written before stable-identity keying lack installationPath. Derive
  // it once from the persisted binPath: for a still-present install that is its
  // realpath; for a dead rotating symlink it degrades to the raw path, which is
  // exactly what the old key already used, so nothing regresses.
  const installationPath = typeof v.installationPath === 'string' && v.installationPath
    ? v.installationPath
    : canonicalInstallationPath(v.binPath);
  const current = typeof v.current === 'string' && validCliUpdateVersion(cliId, v.current) ? v.current : null;
  const runtimeId = typeof v.runtimeId === 'string' && v.runtimeId ? v.runtimeId : cliId;
  const displayName = typeof v.displayName === 'string' && v.displayName ? v.displayName : cliId === 'codex' ? 'Codex' : VENDOR_CLI_NAMES[cliId];
  const provider: CliRuntimeUpdateProvider = v.provider === 'auto'
    || v.provider === 'self'
    || v.provider === 'npm'
    || v.provider === 'internal'
    || v.provider === 'vendor'
    ? v.provider
    // Missing fields are v1 official entries. Any non-official identity fails
    // safe to auto instead of inheriting the OpenAI registry.
    : cliId !== 'codex' ? 'vendor' : runtimeId === 'codex' ? 'internal' : 'auto';
  const packageName = (provider === 'npm' || provider === 'auto')
    && typeof v.packageName === 'string'
    && isValidNpmPackageName(v.packageName)
    ? v.packageName
    : undefined;
  // An auto row without its proven npm owner predates package-aware
  // fingerprints (or is corrupt). It cannot safely retain a latest version,
  // command, install target, or notification watermark from an unknown stream.
  const autoUnmanaged = provider === 'auto' && !packageName;
  const latest = !autoUnmanaged && typeof v.latest === 'string' && validCliUpdateVersion(cliId, v.latest)
    ? v.latest
    : null;
  // npm bin ownership identifies a release stream, not the package manager
  // that installed it. Strip commands persisted by older auto probes instead
  // of continuing to suggest an unproven `npm install -g` action.
  const persistedUpdateCommand = typeof v.updateCommand === 'string' && v.updateCommand.trim()
    ? v.updateCommand.trim()
    : null;
  // An unmanaged auto row can never carry a clickable upgrade (updateAvailable
  // is forced false below); drop any binding that a corrupted/older store may
  // have retained so it cannot survive validation as a stale approval.
  const upgradeCard = autoUnmanaged ? undefined : validUpgradeBinding(v.upgradeCard);
  const updateCommand = provider !== 'auto' && !autoUnmanaged
    ? normalizeUpdateCommand(persistedUpdateCommand)
    : null;
  return {
    needsRewrite: updateCommand !== persistedUpdateCommand,
    entry: {
      cliId,
      runtimeId,
      displayName,
      binPath: v.binPath,
      installationPath,
      provider,
      ...(packageName ? { packageName } : {}),
      // Recompute instead of trusting persisted input. Besides hardening corrupted
      // stores, this migrates v1/v2 entries onto the current fingerprint format.
      sourceFingerprint: updateSourceFingerprint(provider, packageName),
      // v1 stores predate this field and represented official Codex, which is
      // managed.  Preserve that behavior while reading them.
      managed: autoUnmanaged
        ? false
        : typeof v.managed === 'boolean'
          ? v.managed
          : provider === 'internal' || provider === 'npm' || (provider === 'auto' && !!packageName),
      current,
      latest,
      updateAvailable: !!current && !!latest && cliUpdateIsNewer(cliId, latest, current),
      updateCommand,
      ...(!autoUnmanaged && typeof v.installTarget === 'string' && v.installTarget
        ? { installTarget: v.installTarget }
        : {}),
      lastCheckedAt: v.lastCheckedAt,
      ...(upgradeCard ? { upgradeCard } : {}),
      ...(typeof v.lastNotifiedUpgradeKey === 'string' ? { lastNotifiedUpgradeKey: v.lastNotifiedUpgradeKey } : {}),
      ...(!autoUnmanaged && typeof v.lastNotifiedVersion === 'string' && validCliUpdateVersion(cliId, v.lastNotifiedVersion)
        ? { lastNotifiedVersion: v.lastNotifiedVersion }
        : {}),
    },
  };
}

export function readCliRuntimeUpdateStoreFrom(dataDir: string): CliRuntimeUpdateStore {
  const path = cliRuntimeUpdateStorePathIn(dataDir);
  if (!existsSync(path)) return { entries: {} };
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { entries?: unknown };
    if (!raw?.entries || typeof raw.entries !== 'object' || Array.isArray(raw.entries)) return { entries: {} };
    const entries: Record<string, CliRuntimeUpdateEntry> = {};
    let needsRewrite = false;
    for (const [key, value] of Object.entries(raw.entries as Record<string, unknown>)) {
      const validated = validEntry(value);
      if (!validated) continue;
      entries[key] = validated.entry;
      needsRewrite ||= validated.needsRewrite;
    }
    const store: CliRuntimeUpdateStoreWithMigration = { entries };
    if (needsRewrite) {
      Object.defineProperty(store, STORE_NEEDS_REWRITE, { value: true });
    }
    return store;
  } catch {
    return { entries: {} };
  }
}

function atomicWritePrivateFile(targetPath: string, content: string): void {
  mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
  const tmp = `${targetPath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  writeFileSync(tmp, content, { flag: 'wx', mode: 0o600 });
  try {
    renameSync(tmp, targetPath);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* best effort */ }
    throw error;
  }
}

export function writeCliRuntimeUpdateStoreTo(dataDir: string, store: CliRuntimeUpdateStore): void {
  atomicWritePrivateFile(cliRuntimeUpdateStorePathIn(dataDir), JSON.stringify(store, null, 2) + '\n');
}

export function listCliRuntimeUpdateEntries(dataDir: string): CliRuntimeUpdateEntry[] {
  return Object.values(readCliRuntimeUpdateStoreFrom(dataDir).entries)
    .filter((entry) => entry.current !== null)
    .sort((a, b) => a.displayName.localeCompare(b.displayName) || a.binPath.localeCompare(b.binPath));
}

function execFileText(bin: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise<string>((resolvePromise, reject) => {
    execFile(bin, args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, env: redactChildEnv(process.env) }, (error, stdout) => {
      const output = String(stdout ?? '').trim();
      // `doctor` may exit non-zero for an unrelated optional check while still
      // returning a complete machine-readable report.
      if (error && !(args[0] === 'doctor' && args.includes('--json') && output.startsWith('{'))) reject(error);
      else resolvePromise(output);
    });
  });
}

function versionFromText(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const match = raw.match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/);
  return match && parseVersion(match[0]) ? match[0] : null;
}

/** Doctor uses status labels when it cannot identify an update command.
 * Reject multiline/NUL values so a crafted doctor output or corrupted store
 * cannot break out of a single-line card or Dashboard command slot. */
function normalizeUpdateCommand(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const command = value.trim();
  if (!command || /[\r\n\u2028\u2029\0]/.test(command)) return null;
  if (/^(?:manual(?: or unknown)?|standalone installer|unknown|unavailable|unsupported|none|n\/a)$/i.test(command)) return null;
  return command;
}

function doctorUpdateDetails(raw: string): {
  current: string | null;
  probedLatest: string | null;
  cachedLatest: string | null;
  updateCommand: string | null;
  standaloneInstall: boolean;
  installTarget?: string;
} {
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  const rawChecks = parsed.checks;
  const checks = Array.isArray(rawChecks)
    ? rawChecks
    : rawChecks && typeof rawChecks === 'object'
      ? Object.values(rawChecks as Record<string, unknown>)
      : [];
  const update = checks.find((item) => item && typeof item === 'object' && (item as Record<string, unknown>).id === 'updates.status') as Record<string, unknown> | undefined;
  const details = update?.details && typeof update.details === 'object' && !Array.isArray(update.details)
    ? update.details as Record<string, unknown>
    : {};
  const installTargetKey = Object.keys(details).find((key) => key.endsWith('update target'));
  return {
    current: versionFromText(parsed.codexVersion),
    probedLatest: versionFromText(details['latest version probe']) ?? versionFromText(details['latest version']),
    cachedLatest: versionFromText(details['cached latest version']),
    updateCommand: normalizeUpdateCommand(details['update action']),
    standaloneInstall: typeof details['update action'] === 'string'
      && /^standalone installer$/i.test(details['update action'].trim()),
    ...(installTargetKey && typeof details[installTargetKey] === 'string' && details[installTargetKey]
      ? { installTarget: details[installTargetKey] as string }
      : {}),
  };
}

const NPM_REGISTRY_ORIGIN = 'https://registry.npmjs.org';
const MAX_REGISTRY_REDIRECTS = 3;
const MAX_REGISTRY_RESPONSE_BYTES = 512 * 1024;
const NPM_REGISTRY_TIMEOUT_MS = 8_000;
const MAX_PACKAGE_MANIFEST_BYTES = 1024 * 1024;

export interface FetchBoundedJsonOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  allowedOrigin?: string;
}

function readResponseHeader(headers: unknown, name: string): string | null {
  if (!headers) return null;
  if (typeof (headers as Headers).get === 'function') {
    return (headers as Headers).get(name);
  }
  if (typeof headers === 'object') {
    const lower = name.toLowerCase();
    for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
      if (key.toLowerCase() === lower && typeof value === 'string') return value;
    }
  }
  return null;
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function assertAllowedHttpsOrigin(parsed: URL, allowedOrigin: string): void {
  if (parsed.protocol !== 'https:' || parsed.origin !== allowedOrigin || parsed.username || parsed.password) {
    throw new Error('Blocked request outside allowed HTTPS origin');
  }
}

export async function fetchBoundedJson(
  url: string,
  opts: FetchBoundedJsonOptions = {},
): Promise<unknown> {
  const allowedOrigin = opts.allowedOrigin ?? NPM_REGISTRY_ORIGIN;
  const maxBytes = opts.maxBytes ?? MAX_REGISTRY_RESPONSE_BYTES;
  const maxRedirects = opts.maxRedirects ?? MAX_REGISTRY_REDIRECTS;
  const timeoutMs = opts.timeoutMs ?? NPM_REGISTRY_TIMEOUT_MS;
  const signal = AbortSignal.timeout(timeoutMs);

  let currentUrl = new URL(url);
  assertAllowedHttpsOrigin(currentUrl, allowedOrigin);

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const response = await fetch(currentUrl.toString(), {
      headers: opts.headers,
      redirect: 'manual',
      signal,
    });

    if (isRedirectStatus(response.status)) {
      await response.body?.cancel?.().catch(() => {});
      if (hop >= maxRedirects) {
        throw new Error('Too many redirects');
      }
      const location = readResponseHeader(response.headers, 'location');
      if (!location) {
        throw new Error('Redirect missing Location header');
      }
      const nextUrl = new URL(location, currentUrl);
      assertAllowedHttpsOrigin(nextUrl, allowedOrigin);
      currentUrl = nextUrl;
      continue;
    }

    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      throw new Error(`Unexpected HTTP status ${response.status}`);
    }

    const contentLengthHeader = readResponseHeader(response.headers, 'content-length');
    if (contentLengthHeader !== null) {
      const trimmed = contentLengthHeader.trim();
      if (/^\d+$/.test(trimmed)) {
        const declaredBytes = Number(trimmed);
        if (!Number.isSafeInteger(declaredBytes) || declaredBytes > maxBytes) {
          await response.body?.cancel?.().catch(() => {});
          throw new Error('Response Content-Length exceeds size limit');
        }
      }
    }

    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = value instanceof Uint8Array
            ? value
            : typeof value === 'string'
              ? Buffer.from(value, 'utf8')
              : new Uint8Array(value);
          totalBytes += chunk.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new Error('Response body exceeds size limit');
          }
          chunks.push(chunk);
        }
      } finally {
        reader.releaseLock?.();
      }
      return JSON.parse(Buffer.concat(chunks, totalBytes).toString('utf8'));
    }

    if (typeof response.arrayBuffer === 'function') {
      const buf = Buffer.from(await response.arrayBuffer());
      if (buf.byteLength > maxBytes) {
        throw new Error('Response body exceeds size limit');
      }
      return JSON.parse(buf.toString('utf8'));
    }

    if (typeof response.text === 'function') {
      const rawText = await response.text();
      if (Buffer.byteLength(rawText, 'utf8') > maxBytes) {
        throw new Error('Response body exceeds size limit');
      }
      return JSON.parse(rawText);
    }

    if (typeof response.json === 'function') {
      const parsed = await response.json();
      const serialized = JSON.stringify(parsed);
      if (typeof serialized === 'string' && Buffer.byteLength(serialized, 'utf8') > maxBytes) {
        throw new Error('Response body exceeds size limit');
      }
      return parsed;
    }

    throw new Error('Response body is unreadable');
  }

  throw new Error('Too many redirects');
}

async function fetchLatestNpmVersion(packageName: string): Promise<string | null> {
  if (!isValidNpmPackageName(packageName)) return null;
  try {
    const encoded = encodeURIComponent(packageName);
    const body = await fetchBoundedJson(`${NPM_REGISTRY_ORIGIN}/${encoded}/latest`, {
      headers: { Accept: 'application/json', 'User-Agent': 'botmux' },
      allowedOrigin: NPM_REGISTRY_ORIGIN,
      maxBytes: MAX_REGISTRY_RESPONSE_BYTES,
      maxRedirects: MAX_REGISTRY_REDIRECTS,
      timeoutMs: NPM_REGISTRY_TIMEOUT_MS,
    });
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    const version = (body as { version?: unknown }).version;
    return typeof version === 'string' && parseVersion(version) ? version : null;
  } catch {
    return null;
  }
}

function sameFile(left: string, right: string): boolean {
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return false;
  }
}

function isPathStrictlyInside(candidate: string, baseDir: string): boolean {
  const rel = relative(baseDir, candidate);
  return rel.length > 0 && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function resolveContainedManifestBin(dir: string, realDir: string, mapped: string): string | null {
  if (!mapped || !mapped.trim() || mapped.includes('\0') || isAbsolute(mapped)) return null;
  const lexicalCandidate = resolve(dir, mapped);
  if (!isPathStrictlyInside(lexicalCandidate, dir)) return null;
  const lexicalRealCandidate = resolve(realDir, mapped);
  if (!isPathStrictlyInside(lexicalRealCandidate, realDir)) return null;
  let realCandidate: string;
  try {
    realCandidate = realpathSync(lexicalCandidate);
  } catch {
    return null;
  }
  if (!isPathStrictlyInside(realCandidate, realDir)) return null;
  return realCandidate;
}

/** Resolve an executable back to the npm package that actually owns its bin
 * entry.  Merely finding a parent package.json is insufficient: global package
 * managers and monorepos contain unrelated manifests, so the package's `bin`
 * mapping must point at this exact real file. */
export function resolveNpmPackageForExecutable(binPath: string): NpmPackageProvenance | null {
  let realBin: string;
  try {
    realBin = realpathSync(binPath);
    if (!statSync(realBin).isFile()) return null;
  } catch {
    return null;
  }

  const commandName = basename(binPath);
  let dir = dirname(realBin);
  const root = parse(dir).root;
  const matches: NpmPackageProvenance[] = [];
  for (let depth = 0; depth < 16 && dir !== root; depth++, dir = dirname(dir)) {
    const manifestPath = join(dir, 'package.json');
    let manifestStat;
    try {
      manifestStat = statSync(manifestPath);
    } catch {
      continue;
    }
    if (!manifestStat.isFile() || manifestStat.size > MAX_PACKAGE_MANIFEST_BYTES) continue;
    try {
      const realDir = realpathSync(dir);
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
      const packageName = typeof manifest.name === 'string' && manifest.name.trim() ? manifest.name.trim() : '';
      if (!packageName || !isValidNpmPackageName(packageName)) continue;
      const rawBin = manifest.bin;
      const mappings: Array<[string, string]> = [];
      if (typeof rawBin === 'string') {
        mappings.push([packageName.replace(/^@[^/]+\//, ''), rawBin]);
      } else if (rawBin && typeof rawBin === 'object' && !Array.isArray(rawBin)) {
        for (const [name, value] of Object.entries(rawBin as Record<string, unknown>)) {
          if (typeof value === 'string') mappings.push([name, value]);
        }
      }
      const matchesBin = (mapped: string): boolean => {
        const contained = resolveContainedManifestBin(dir, realDir, mapped);
        return contained !== null && sameFile(contained, realBin);
      };
      const exact = mappings.find(([name, mapped]) => name === commandName && matchesBin(mapped));
      const any = mappings.find(([, mapped]) => matchesBin(mapped));
      if (exact || any) matches.push({ packageName, packageRoot: realDir });
    } catch {
      // Keep walking: a malformed/unrelated parent manifest is not provenance.
    }
  }
  // A nested package and an enclosing workspace can both claim the same file.
  // Config order or directory proximity is not provenance: auto is safe only
  // when exactly one manifest owns the executable.
  return matches.length === 1 ? matches[0]! : null;
}

type AutoPackageResolver = (binPath: string) => NpmPackageProvenance | null;

/** Re-resolve auto provenance from the executable immediately before a cache
 * or badge decision. Persisted package names are deliberately ignored: a
 * stable command/symlink may have been retargeted to another installation. */
function refreshAutoTargetProvenance(
  target: CliRuntimeUpdateTarget,
  resolver: AutoPackageResolver,
): CliRuntimeUpdateTarget {
  if (target.provider !== 'auto') return target;
  const {
    packageName: _stalePackageName,
    packageRoot: _stalePackageRoot,
    ...base
  } = target;
  try {
    const provenance = resolver(target.binPath);
    if (!provenance
        || !isValidNpmPackageName(provenance.packageName)
        || typeof provenance.packageRoot !== 'string'
        || !provenance.packageRoot) {
      return base;
    }
    return {
      ...base,
      packageName: provenance.packageName,
      packageRoot: provenance.packageRoot,
    };
  } catch {
    // Local provenance is best-effort, but failure must become unmanaged rather
    // than inheriting a previously cached release source.
    return base;
  }
}

/** Read-only provider-aware probe. The official provider alone may fall back
 * to @openai/codex. `auto` requires exact npm-bin provenance; if provenance
 * cannot identify an update stream, it is reported unmanaged and remains
 * quiet. Only explicit `self` may trust a matching custom doctor. */
export async function probeCliRuntimeUpdate(
  target: CliRuntimeUpdateTarget,
  deps: CodexUpdateProbeDeps = {},
): Promise<CliRuntimeUpdateProbeResult> {
  const runFile = deps.runFile ?? execFileText;
  const fetchNpmLatest = deps.fetchNpmLatest ?? fetchLatestNpmVersion;
  const versionOutput = await runFile(target.binPath, ['--version'], 5_000);
  const current = versionFromText(versionOutput);
  if (!current || !validCliUpdateVersion(target.cliId, current)) throw new Error(`unrecognised ${target.displayName} version output: ${versionOutput.slice(0, 120)}`);

  if (target.provider === 'vendor') {
    if (target.cliId === 'claude-code') {
      const provenance = (deps.resolveNpmPackage ?? resolveNpmPackageForExecutable)(target.binPath);
      const managed = provenance?.packageName === '@anthropic-ai/claude-code';
      const latest = managed ? await fetchNpmLatest('@anthropic-ai/claude-code') : null;
      return { current, latest, managed, updateCommand: null };
    }
    if (target.cliId === 'antigravity' || target.cliId === 'cursor') {
      const command = (deps.resolveVendorCommand ?? vendorSelfUpdateCommand)(target.cliId, target.binPath);
      const latest = command ? await (deps.fetchNativeLatest ?? fetchNativeCliLatest)(target.cliId) : null;
      return { current, latest, managed: !!command, updateCommand: command ? `${command} update${target.cliId === 'cursor' ? ' --channel cursor' : ''}` : null };
    }
    return { current, latest: null, managed: false, updateCommand: null };
  }

  // A doctor result is trustworthy only when it identifies the exact version
  // just read from this executable. Forks can retain an upstream Codex doctor;
  // accepting that report would overwrite the fork's independent version and
  // release stream. auto/npm intentionally never invoke doctor at all.
  let trustedDoctor: ReturnType<typeof doctorUpdateDetails> | undefined;
  if (target.provider === 'internal' || target.provider === 'self') {
    try {
      const details = doctorUpdateDetails(await runFile(target.binPath, ['doctor', '--json'], 12_000));
      if (details.current === current) trustedDoctor = details;
    } catch {
      // Provider-specific fallbacks below decide whether a verifiable release
      // stream remains available.
    }
  }

  if (target.provider === 'self') {
    return {
      current,
      latest: trustedDoctor?.probedLatest ?? trustedDoctor?.cachedLatest ?? null,
      managed: !!trustedDoctor,
      updateCommand: trustedDoctor?.updateCommand ?? null,
      ...(trustedDoctor?.installTarget ? { installTarget: trustedDoctor.installTarget } : {}),
    };
  }

  if (target.provider === 'internal') {
    // Official doctor labels a standalone install instead of naming a command;
    // official `codex update` runs that installer. Forks (`self`) may share the
    // label but not the installer, so the mapping stays official-only.
    const updateCommand = trustedDoctor?.updateCommand
      ?? (trustedDoctor?.standaloneInstall ? 'codex update' : null);
    if (trustedDoctor?.probedLatest) {
      return {
        current,
        latest: trustedDoctor.probedLatest,
        managed: true,
        updateCommand,
        ...(trustedDoctor.installTarget ? { installTarget: trustedDoctor.installTarget } : {}),
      };
    }
    const latest = await (deps.fetchLatest ?? (() => fetchNpmLatest('@openai/codex')))();
    return {
      current,
      latest: latest ?? trustedDoctor?.cachedLatest ?? null,
      managed: true,
      updateCommand,
      ...(trustedDoctor?.installTarget ? { installTarget: trustedDoctor.installTarget } : {}),
    };
  }

  let packageName: string | undefined;
  let packageRoot: string | undefined;
  if (target.provider === 'npm') {
    packageName = target.packageName;
  } else if (target.packageName && target.packageRoot) {
    // The audit refreshes local provenance before consulting its network TTL.
    // Direct probe callers may omit it and use the resolver fallback below.
    packageName = target.packageName;
    packageRoot = target.packageRoot;
  } else {
    const provenance = (deps.resolveNpmPackage ?? resolveNpmPackageForExecutable)(target.binPath);
    packageName = provenance?.packageName;
    packageRoot = provenance?.packageRoot;
  }
  if (packageName && !isValidNpmPackageName(packageName)) {
    if (target.provider === 'npm') throw new Error(`invalid npm package name for ${target.displayName}`);
    packageName = undefined;
    packageRoot = undefined;
  }
  if (!packageName) {
    return { current, latest: null, managed: false, updateCommand: null };
  }

  const latest = await fetchNpmLatest(packageName);
  return {
    current,
    // Once npm provenance is selected it is the only latest-version source.
    // A cached value advertised by doctor may belong to a different stream.
    latest,
    managed: true,
    // Explicit `npm` is a user-selected update policy. Auto provenance proves
    // only package/bin ownership, so it may select the registry stream but
    // must not infer npm (rather than pnpm/yarn/etc.) as the installer.
    updateCommand: target.provider === 'npm'
      ? `npm install -g ${packageName}@latest`
      : null,
    ...(target.provider === 'auto' ? { packageName } : {}),
    ...(packageRoot ? { installTarget: packageRoot } : {}),
  };
}

/** Historical public entry point. */
export async function probeCodexRuntimeUpdate(
  target: CliRuntimeUpdateTarget,
  deps: CodexUpdateProbeDeps = {},
): Promise<CodexUpdateProbeResult> {
  return probeCliRuntimeUpdate(target, deps);
}

/** Canonicalize an executable path to a stable filesystem identity. A present
 * install resolves through every launcher symlink to its real file; a dead or
 * rotated symlink (e.g. an expired `fnm_multishells` entry) has no realpath, so
 * we fall back to a normalized absolute path. */
function canonicalInstallationPath(binPath: string): string {
  try { return realpathSync(binPath); }
  catch { return resolve(binPath); }
}

/** Persisted identity of a tracked runtime. Keyed by the canonical installation
 * path, not the raw `binPath`: FNM hands each new shell a fresh
 * `/run/user/.../fnm_multishells/<pid>_.../bin/codex` symlink that all resolve
 * to one npm install, so keying by raw path would mint a new row (losing the
 * 24h TTL and per-version notification watermark) on every hourly tick. */
function targetKey(target: Pick<CliRuntimeUpdateTarget, 'runtimeId' | 'binPath'>): string {
  return `${target.runtimeId}:${canonicalInstallationPath(target.binPath)}`;
}

/** Key an already-persisted entry by its stored canonical installation path.
 * Unlike a live target the entry's rotating `binPath` may no longer resolve, so
 * the value frozen at write time is the authoritative identity. In-memory or
 * legacy stores that never passed through the reader may lack it; fall back to
 * canonicalizing the raw path so those callers still get a stable key. */
function entryKey(entry: Pick<CliRuntimeUpdateEntry, 'runtimeId' | 'installationPath' | 'binPath'>): string {
  const installationPath = entry.installationPath || canonicalInstallationPath(entry.binPath);
  return `${entry.runtimeId}:${installationPath}`;
}

/** De-duplicate only identical update sources. If two bots assign different
 * providers/packages to one runtime installation, neither source is safe to
 * choose based on config order, so omit that installation entirely. */
function dedupeCandidates(targets: CliRuntimeUpdateCandidate[]): CliRuntimeUpdateTarget[] {
  const grouped = new Map<string, {
    target: CliRuntimeUpdateCandidate;
    sourceFingerprint: string;
    conflicted: boolean;
  }>();
  for (const target of targets) {
    if (!target.binPath) continue;
    const key = canonicalInstallationPath(target.binPath);
    const sourceFingerprint = updateSourceFingerprint(target.provider, target.packageName);
    const existing = grouped.get(key);
    if (!existing) {
      grouped.set(key, { target, sourceFingerprint, conflicted: false });
      continue;
    }
    if (
      existing.target.runtimeId !== target.runtimeId
      || existing.sourceFingerprint !== sourceFingerprint
    ) {
      existing.conflicted = true;
    } else if (existing.target.wrapped && !target.wrapped) {
      existing.target = target;
    }
  }

  const out: CliRuntimeUpdateTarget[] = [];
  for (const entry of grouped.values()) {
    if (entry.conflicted || entry.target.provider === 'none') continue;
    out.push({
      ...entry.target,
      provider: entry.target.provider,
    });
  }
  return out;
}

function dedupeTargets(targets: CliRuntimeUpdateTarget[]): CliRuntimeUpdateTarget[] {
  return dedupeCandidates(targets);
}

/** Group key for reconciling a persisted entry / live target onto its update
 * source. A runtimeId can host multiple installs and an installation can be
 * re-pointed at a different package, so identity is (runtimeId, source
 * fingerprint). Uses a `\u0000` separator so neither half can forge the
 * boundary, written as a source escape (not a literal NUL byte) to keep the
 * file text-tool friendly. */
function sourceGroupKey(runtimeId: string, sourceFingerprint: string): string {
  return `${runtimeId}\u0000${sourceFingerprint}`;
}

/** Project persisted status onto the runtimes configured right now. The
 * monitor eventually prunes stale entries, but Dashboard reads can happen
 * immediately after an agent/runtime edit; filtering here prevents an old
 * official/provider badge from lingering until the next hourly audit. */
export function filterCliRuntimeUpdateEntriesForTargets(
  entries: CliRuntimeUpdateEntry[],
  targets: CliRuntimeUpdateTarget[],
  resolveAutoPackage: AutoPackageResolver = resolveNpmPackageForExecutable,
): CliRuntimeUpdateEntry[] {
  const refreshedTargets = targets.map((target) => (
    refreshAutoTargetProvenance(target, resolveAutoPackage)
  ));
  const current = new Map(dedupeTargets(refreshedTargets).map((target) => [targetKey(target), target]));
  const visible: CliRuntimeUpdateEntry[] = [];
  for (const { upgradeCard: _upgradeCard, lastNotifiedUpgradeKey: _noticeKey, ...entry } of entries) {
    const target = current.get(entryKey(entry));
    if (!target) continue;
    if (updateSourceFingerprint(entry.provider, entry.packageName)
        !== updateSourceFingerprint(target.provider, target.packageName)) continue;
    if (target.provider === 'auto' && !target.packageName) {
      const {
        packageName: _packageName,
        installTarget: _installTarget,
        lastNotifiedVersion: _lastNotifiedVersion,
        ...currentOnly
      } = entry;
      visible.push({
        ...currentOnly,
        displayName: target.displayName,
        provider: 'auto',
        sourceFingerprint: updateSourceFingerprint('auto'),
        managed: false,
        latest: null,
        updateAvailable: false,
        updateCommand: null,
      });
      continue;
    }
    visible.push({
      ...entry,
      // Product-facing identity comes from the current config even before the
      // next probe refreshes the persisted audit row.
      displayName: target.displayName,
      provider: target.provider,
      ...(target.packageName ? { packageName: target.packageName } : { packageName: undefined }),
      sourceFingerprint: updateSourceFingerprint(target.provider, target.packageName),
      // Also sanitize callers that supply an in-memory/legacy store without
      // passing through readCliRuntimeUpdateStoreFrom first.
      updateCommand: target.provider === 'auto' ? null : entry.updateCommand,
    });
  }
  return visible;
}

function configuredProvider(update: CliRuntimeUpdateConfig | undefined): {
  provider: CliRuntimeUpdateProvider | 'none';
  packageName?: string;
} {
  if (!update || update.provider === 'auto') return { provider: 'auto' };
  if (update.provider === 'none') return { provider: 'none' };
  if (update.provider === 'self') return { provider: 'self' };
  return { provider: 'npm', packageName: update.packageName };
}

/** Resolve every configured Codex-protocol distribution.  Old plain Codex
 * configs preserve the official fallback.  A legacy/custom path is `auto` and
 * therefore must prove exact npm provenance; it can never inherit the official
 * release stream. */
export function selectCliRuntimeUpdateTargets(
  configs: ConfiguredCliRuntime[],
  resolveBin: (cliPathOverride: string | undefined, cliId: CliUpdateId) => string,
): CliRuntimeUpdateTarget[] {
  const targets: CliRuntimeUpdateCandidate[] = [];
  for (const cfg of configs) {
    const cliId = updateCliId(cfg.cliId);
    if (!cliId || (cfg.backendType && isRemoteBackendId(cfg.backendType))) continue;
    const wrapped = cfg.wrapperCli?.trim() ? { wrapped: true as const } : {};
    try {
      if (cliId !== 'codex') {
        // A wrapper may select a different distribution than the host launcher.
        if (cfg.wrapperCli?.trim()) continue;
        targets.push({
          cliId, runtimeId: cliId, displayName: VENDOR_CLI_NAMES[cliId],
          binPath: resolveBin(cfg.cliPathOverride, cliId), provider: 'vendor',
        });
        continue;
      }
      if (cfg.cliRuntime) {
        const update = configuredProvider(cfg.cliRuntime.update);
        targets.push({
          cliId: 'codex',
          runtimeId: cfg.cliRuntime.id,
          displayName: cfg.cliRuntime.displayName ?? cfg.cliRuntime.id,
          binPath: resolveBin(cfg.cliRuntime.executable, cliId),
          ...wrapped,
          provider: update.provider,
          ...(update.packageName ? { packageName: update.packageName } : {}),
        });
        continue;
      }
      const binPath = resolveBin(cfg.cliPathOverride, cliId);
      const custom = !!cfg.cliPathOverride?.trim();
      targets.push({
        cliId: 'codex',
        runtimeId: custom ? basename(cfg.cliPathOverride!.trim()) : 'codex',
        displayName: custom ? basename(cfg.cliPathOverride!.trim()) : 'Codex',
        binPath,
        provider: custom ? 'auto' : 'internal',
        ...wrapped,
      });
    } catch {
      // A stale path for one bot must not prevent checks for other bots.
    }
  }
  return dedupeCandidates(targets);
}

/** Historical selector for callers that only request Codex distributions. */
export function selectCodexRuntimeUpdateTargets(
  configs: ConfiguredCliRuntime[],
  resolveBin: (cliPathOverride?: string) => string,
): CliRuntimeUpdateTarget[] {
  return selectCliRuntimeUpdateTargets(
    configs.filter(cfg => updateCliId(cfg.cliId) === 'codex'),
    override => resolveBin(override),
  );
}

/** One audit pass. Each runtime+binary has its own TTL and notification
 * watermark. A successful unmanaged probe clears any stale latest version;
 * only a failed probe retains the last-known status. */
export async function runCliRuntimeUpdateAudit(deps: CliRuntimeUpdateAuditDeps): Promise<void> {
  const now = deps.now();
  const log = deps.log ?? (() => {});
  const store = deps.readStore();
  const resolveAutoPackage = deps.resolveAutoPackage ?? resolveNpmPackageForExecutable;
  // Old stores may contain an auto-generated `npm install -g` suggestion.
  // Remove it before TTL decisions so upgrading botmux fixes the visible state
  // immediately without forcing a network probe.
  let storeChanged = (store as CliRuntimeUpdateStoreWithMigration)[STORE_NEEDS_REWRITE] === true;
  for (const entry of Object.values(store.entries)) {
    if (entry.provider !== 'auto' || entry.updateCommand === null) continue;
    entry.updateCommand = null;
    storeChanged = true;
  }
  // Local ownership is intentionally refreshed on every hourly tick, before
  // the 24h network TTL. This makes a symlink/package switch a new update source
  // immediately instead of inheriting stale latest/command/notification state.
  const refreshedTargets: CliRuntimeUpdateTarget[] = [];
  for (const target of await deps.targets()) {
    if (!await cliRuntimeUpdateEnabled(target, deps.builtinCodexUpdateSource)) continue;
    refreshedTargets.push(refreshAutoTargetProvenance(target, resolveAutoPackage));
  }
  const targets = dedupeTargets(refreshedTargets);
  const recheckMigrations = new Set<string>();
  const configuredKeys = new Set(targets.map(targetKey));

  // Reconcile persisted keys onto stable canonical identities before any TTL
  // decision. Two things move an entry:
  //   1. Reindex: an entry keyed by a historical raw path whose install is
  //      still present collapses onto its realpath identity (entryKey).
  //   2. Migrate: a legacy entry whose raw path is already dead (a rotated FNM
  //      launcher symlink from before this build) is adopted onto the live
  //      target's stable key, but only when exactly one orphan shares the
  //      target's runtimeId + sourceFingerprint — so a rotating path stops
  //      minting fresh rows and the post-upgrade tick keeps its watermark
  //      instead of notifying once more.
  const reconciled: Record<string, CliRuntimeUpdateEntry> = {};
  let reindexed = false;
  for (const [oldKey, entry] of Object.entries(store.entries)) {
    const key = entryKey(entry);
    if (key !== oldKey) reindexed = true;
    const existing = reconciled[key];
    if (!existing) {
      reconciled[key] = entry;
    } else {
      // Duplicate identity (e.g. two raw-path keys for one live install): keep
      // the freshest row and drop the rest.
      reindexed = true;
      if (entry.lastCheckedAt > existing.lastCheckedAt) reconciled[key] = entry;
    }
  }
  store.entries = reconciled;
  storeChanged ||= reindexed;

  // Orphans are reconciled entries not already sitting on a configured target
  // key. Only a *stale* orphan — installationPath no longer on disk (a dead
  // rotating FNM launcher, or a removed install) — may be adopted. An orphan
  // whose installationPath still resolves to a real file is a genuinely
  // different install; adopting it would splice its watermark onto another
  // installation, so it is pruned and re-probed under its own identity. Group
  // by (runtimeId, sourceFingerprint) so a target only adopts an unambiguous
  // one.
  const orphansBySource = new Map<string, { key: string; entry: CliRuntimeUpdateEntry }[]>();
  for (const [key, entry] of Object.entries(store.entries)) {
    if (configuredKeys.has(key)) continue;
    if (existsSync(entry.installationPath)) continue;
    const group = sourceGroupKey(
      entry.runtimeId,
      entry.sourceFingerprint ?? updateSourceFingerprint(entry.provider, entry.packageName),
    );
    (orphansBySource.get(group) ?? orphansBySource.set(group, []).get(group)!).push({ key, entry });
  }
  // A group's watermark can only be reattributed when *both* sides are
  // unambiguous: exactly one stale orphan AND exactly one live install lacking
  // an entry. When a runtimeId+source hosts two distinct installs (allowed —
  // they keep independent TTL/watermark by canonical path), there is no way to
  // decide which install the dead orphan's state belonged to, so migrating by
  // target iteration order would silently graft a stale watermark onto an
  // arbitrary install and suppress its next probe. In that case migrate none;
  // the ambiguous orphan is pruned below and each install re-probes under its
  // own identity.
  const liveTargetsNeedingEntry = new Map<string, number>();
  for (const target of targets) {
    if (store.entries[targetKey(target)]) continue;
    const group = sourceGroupKey(
      target.runtimeId,
      updateSourceFingerprint(target.provider, target.packageName),
    );
    liveTargetsNeedingEntry.set(group, (liveTargetsNeedingEntry.get(group) ?? 0) + 1);
  }
  for (const target of targets) {
    const key = targetKey(target);
    if (store.entries[key]) continue;
    const group = sourceGroupKey(
      target.runtimeId,
      updateSourceFingerprint(target.provider, target.packageName),
    );
    const candidates = orphansBySource.get(group);
    if (!candidates || candidates.length !== 1) continue;
    if (liveTargetsNeedingEntry.get(group) !== 1) continue;
    const { key: oldKey, entry } = candidates[0]!;
    delete store.entries[oldKey];
    orphansBySource.delete(group);
    // A retired launcher may donate its read-only cache, never its approval
    // to write a different canonical installation.
    const { upgradeCard, lastNotifiedUpgradeKey, ...status } = entry;
    if (upgradeCard || lastNotifiedUpgradeKey) recheckMigrations.add(key);
    store.entries[key] = { ...status, binPath: target.binPath, installationPath: canonicalInstallationPath(target.binPath) };
    storeChanged = true;
    log(`migrated ${target.displayName} store identity onto ${key}`);
  }

  let pruned = false;
  for (const key of Object.keys(store.entries)) {
    if (configuredKeys.has(key)) continue;
    delete store.entries[key];
    pruned = true;
  }
  if (pruned || storeChanged) deps.writeStore(store);

  // Other probes may await network I/O while the host setting changes.
  async function skipDisabled(target: CliRuntimeUpdateTarget, key: string): Promise<boolean> {
    if (await cliRuntimeUpdateEnabled(target, deps.builtinCodexUpdateSource)) return false;
    if (store.entries[key]) {
      delete store.entries[key];
      deps.writeStore(store);
    }
    return true;
  }
  for (const target of targets) {
    const key = targetKey(target);
    if (await skipDisabled(target, key)) continue;
    const installationPath = canonicalInstallationPath(target.binPath);
    const previous = store.entries[key];
    const sourceFingerprint = updateSourceFingerprint(target.provider, target.packageName);
    const previousSourceFingerprint = previous
      ? previous.sourceFingerprint
        ?? updateSourceFingerprint(previous.provider, previous.packageName)
      : undefined;
    const sameSource = previousSourceFingerprint === sourceFingerprint;
    if (previous && sameSource && !deps.forceProbes?.has(key) && !recheckMigrations.has(key)
      && now - previous.lastCheckedAt < CLI_RUNTIME_UPDATE_CHECK_INTERVAL_MS) continue;
    // Status and notification watermarks belong to one exact provider/package.
    // A source edit must start clean even when its first probe fails.
    const reusablePrevious = sameSource ? previous : undefined;

    let next: CliRuntimeUpdateEntry;
    try {
      const result = await deps.probe(target);
      if (target.provider === 'auto') {
        if (result.packageName !== undefined && result.packageName !== target.packageName) {
          throw new Error(`auto npm provenance changed while probing ${target.displayName}`);
        }
        if (result.managed && !target.packageName) {
          throw new Error(`auto npm provenance missing while probing ${target.displayName}`);
        }
      }
      next = {
        cliId: target.cliId,
        runtimeId: target.runtimeId,
        displayName: target.displayName,
        binPath: target.binPath,
        installationPath,
        provider: target.provider,
        ...(target.packageName ? { packageName: target.packageName } : {}),
        sourceFingerprint,
        managed: result.managed,
        current: result.current,
        latest: result.latest,
        updateAvailable: !!result.latest && cliUpdateIsNewer(target.cliId, result.latest, result.current),
        updateCommand: target.provider === 'auto' ? null : result.updateCommand,
        ...(result.installTarget ? { installTarget: result.installTarget } : {}),
        lastCheckedAt: now,
        ...(reusablePrevious?.lastNotifiedVersion ? { lastNotifiedVersion: reusablePrevious.lastNotifiedVersion } : {}),
      };
      log(`checked ${target.displayName} (${target.binPath}): ${result.current}${result.latest ? ` → ${result.latest}` : result.managed ? ' (latest unavailable)' : ' (unmanaged)'}`);
    } catch (error) {
      next = {
        cliId: target.cliId,
        runtimeId: target.runtimeId,
        displayName: target.displayName,
        binPath: target.binPath,
        installationPath,
        provider: target.provider,
        ...(target.packageName ? { packageName: target.packageName } : {}),
        sourceFingerprint,
        managed: reusablePrevious?.managed ?? (target.provider === 'internal' || target.provider === 'npm'),
        current: reusablePrevious?.current ?? null,
        latest: reusablePrevious?.latest ?? null,
        updateAvailable: reusablePrevious?.updateAvailable ?? false,
        updateCommand: reusablePrevious?.updateCommand ?? null,
        ...(reusablePrevious?.installTarget ? { installTarget: reusablePrevious.installTarget } : {}),
        lastCheckedAt: now,
        ...(reusablePrevious?.lastNotifiedVersion ? { lastNotifiedVersion: reusablePrevious.lastNotifiedVersion } : {}),
      };
      log(`check failed for ${target.displayName} (${target.binPath}): ${error instanceof Error ? error.message : error}`);
    }
    // A setting saved while a probe was in flight also applies to its result.
    if (await skipDisabled(target, key)) continue;
    const noticeKey = next.updateAvailable ? deps.upgradeNoticeKey?.(next, target) : undefined;
    if (next.updateAvailable && reusablePrevious?.lastNotifiedUpgradeKey) {
      next.lastNotifiedUpgradeKey = reusablePrevious.lastNotifiedUpgradeKey;
    }
    if (noticeKey && noticeKey === reusablePrevious?.lastNotifiedUpgradeKey && reusablePrevious?.upgradeCard) {
      next.upgradeCard = reusablePrevious.upgradeCard;
    }
    store.entries[key] = next;
    deps.writeStore(store);

    // Re-notify when the notice key is new, OR when the same key previously had
    // no card binding (e.g. one audit tick could not build an install plan and
    // dropped upgradeCard while retaining the watermark). Otherwise the owner
    // would keep an expired card and never receive a fresh actionable one.
    const needsActionNotice = !!noticeKey
      && (noticeKey !== next.lastNotifiedUpgradeKey || !next.upgradeCard);
    if (!next.updateAvailable || !next.latest || !deps.notify
      || (next.lastNotifiedVersion === next.latest && !needsActionNotice)) continue;
    try {
      const card = await deps.notify(next, target);
      if (card) {
        next.upgradeCard = card;
        next.lastNotifiedUpgradeKey = noticeKey;
      }
      next.lastNotifiedVersion = next.latest;
      store.entries[key] = next;
      deps.writeStore(store);
      log(`owner notified for ${target.displayName}: ${next.current} → ${next.latest}`);
    } catch (error) {
      log(`owner notification failed for ${target.displayName}: ${error instanceof Error ? error.message : error}`);
    }
  }

  // A later target's probe or notification can outlive an earlier target's
  // fresh-cache TTL continue. Re-read after all awaited work so opt-out cleanup
  // does not depend on target order or stop at the last per-target check.
  const hasInternalEntries = Object.values(store.entries).some(entry => entry.provider === 'internal');
  if (hasInternalEntries && (await deps.builtinCodexUpdateSource?.()) === 'none') {
    let swept = false;
    for (const [key, entry] of Object.entries(store.entries)) {
      if (entry.provider !== 'internal') continue;
      delete store.entries[key];
      swept = true;
    }
    if (swept) deps.writeStore(store);
  }
}

function inlineCode(value: string): string {
  return value.replace(/[\r\n\t\u2028\u2029]+/g, ' ').replace(/`/g, "'");
}

/** Escape runtime-controlled text before interpolating it into Lark Markdown. */
function escapeLarkMarkdown(value: string): string {
  return value.replace(/[\r\n\u2028\u2029]+/g, ' ').replace(/[*_~`\[\]\\<>]/g, (char) => `\\${char}`);
}

export const CLI_RUNTIME_UPGRADE_ACTION = 'cli_runtime_upgrade_run';

export function buildCliRuntimeUpdateCard(
  entry: CliRuntimeUpdateEntry,
  opts: {
    dashboardUrl?: string;
    locale?: Locale;
    nonce?: string;
    status?: 'running' | 'done' | 'failed' | 'stale';
    installedVersion?: string;
  } = {},
): string {
  const locale = opts.locale;
  const markdownDisplayName = escapeLarkMarkdown(entry.displayName);
  const titleKey = opts.status === 'done' ? 'cli_update.updated_title'
    : opts.status === 'running' ? 'cli_update.running_title'
    : opts.status === 'failed' ? 'cli_update.failed_title'
    : 'cli_update.card_title';
  const buttonKey = opts.status === 'running' ? 'cli_update.recheck'
    : opts.status === 'failed' ? 'cli_update.retry' : 'cli_update.button';
  const lines = [
    ...(!opts.status ? [t('cli_update.available', { cli: markdownDisplayName }, locale)] : []),
    t('cli_update.version_delta', { current: entry.current ?? '?', latest: entry.latest ?? '?' }, locale),
    t('cli_update.binary', { path: `\`${inlineCode(entry.binPath)}\`` }, locale),
  ];
  if (entry.installTarget) lines.push(t('cli_update.install_target', { path: `\`${inlineCode(entry.installTarget)}\`` }, locale));
  const updateCommand = normalizeUpdateCommand(entry.updateCommand);
  if (updateCommand && opts.status !== 'running' && opts.status !== 'done') {
    lines.push(t('cli_update.command', { command: `\`${inlineCode(updateCommand)}\`` }, locale));
  } else if (!opts.nonce && !opts.status) {
    lines.push(t('cli_update.command_unknown', undefined, locale));
  }
  if (opts.status === 'done') {
    lines.push(t('cli_update.done', { version: opts.installedVersion ?? entry.latest ?? '?' }, locale));
  } else if (opts.status) {
    lines.push(t(`cli_update.${opts.status}`, undefined, locale));
  } else {
    lines.push(t(opts.nonce ? 'cli_update.one_click' : 'cli_update.manual_only', undefined, locale));
  }
  if (opts.dashboardUrl) lines.push(t('cli_update.dashboard', { url: opts.dashboardUrl }, locale));
  return JSON.stringify({
    config: { wide_screen_mode: true },
    header: {
      template: opts.status === 'done' ? 'green' : 'orange',
      // A plain-text field does not parse Markdown; keep the user-facing name
      // byte-for-byte instead of exposing Markdown escape backslashes.
      title: {
        tag: 'plain_text',
        content: t(titleKey, { cli: entry.displayName }, locale),
      },
    },
    elements: [
      { tag: 'markdown', content: lines.join('\n') },
      ...(opts.nonce && opts.status !== 'done' && opts.status !== 'stale' ? [{
        tag: 'action',
        actions: [{
          tag: 'button',
          type: 'primary',
          text: { tag: 'plain_text', content: t(buttonKey, undefined, locale) },
          value: { action: CLI_RUNTIME_UPGRADE_ACTION, nonce: opts.nonce },
        }],
      }] : []),
    ],
  });
}

let monitorTimer: NodeJS.Timeout | undefined;
let initialTimer: NodeJS.Timeout | undefined;
let reconcileTimer: NodeJS.Timeout | undefined;
let monitorInFlight = false;
let monitorGeneration = 0;
let pendingNextTick: (() => void) | undefined;
let upgradeHandler: ReturnType<typeof createCliRuntimeUpgradeHandler> | undefined;
const refreshAfterUpgrade = new Map<string, number>();
let refreshSeq = 0;

function resolveCliRuntimeInstallPlan(
  target: CliRuntimeUpdateTarget,
  latest: string,
): CliRuntimeInstallPlan | null {
  if (target.wrapped || !isAbsolute(target.binPath) || !validCliUpdateVersion(target.cliId, latest)) return null;
  const base = { binPath: target.binPath, cliId: target.cliId, version: latest };
  const packageName = target.provider === 'internal' && target.cliId === 'codex' ? '@openai/codex'
    : target.provider === 'vendor' && target.cliId === 'claude-code' ? '@anthropic-ai/claude-code' : null;
  if (packageName && isCanonicalStableVersion(latest)) {
    const expectedLauncher = target.cliId === 'codex' ? 'codex' : 'claude';
    if (basename(target.binPath) !== expectedLauncher) return null;
    const owner = resolveNpmPackageForExecutable(target.binPath);
    if (owner?.packageName !== packageName) return null;
    const prefix = npmGlobalPrefix(target.binPath, owner.packageRoot, packageName);
    return prefix ? { ...base, binPath: join(prefix, 'bin', basename(target.binPath)), kind: 'npm', prefix, packageName } : null;
  }
  if (target.provider === 'vendor' && vendorSelfUpdateCommand(target.cliId, target.binPath)) {
    return { ...base, kind: 'self' };
  }
  return null;
}

export function getCliRuntimeUpgradeNoticeKey(
  entry: CliRuntimeUpdateEntry,
  target: CliRuntimeUpdateTarget,
  wiring: CliRuntimeUpdateMonitorWiring,
  owner: string | undefined,
): string | undefined {
  if (owner && wiring.cardUpgrade?.isAdmin(owner) && entry.latest
    && resolveCliRuntimeInstallPlan(target, entry.latest)) {
    return JSON.stringify([wiring.primaryLarkAppId, owner, entry.current, entry.latest]);
  }
}

export async function sendCliRuntimeUpgradeNotice(
  entry: CliRuntimeUpdateEntry,
  target: CliRuntimeUpdateTarget,
  wiring: CliRuntimeUpdateMonitorWiring,
  owner: string,
): Promise<CliRuntimeUpgradeCardBinding | void> {
  const nonce = getCliRuntimeUpgradeNoticeKey(entry, target, wiring, owner)
    ? randomBytes(24).toString('hex')
    : undefined;
  const card = buildCliRuntimeUpdateCard(entry, {
    nonce,
    dashboardUrl: wiring.dashboardUrl?.(),
    locale: localeForBot(wiring.primaryLarkAppId),
  });
  const messageId = await wiring.sendCard(owner, card);
  if (nonce && typeof messageId === 'string') {
    return { nonce, messageId, appId: wiring.primaryLarkAppId, ownerOpenId: owner };
  }
}

export interface CliRuntimeUpgradeClick {
  larkAppId: string;
  operatorOpenId?: string;
  messageId?: string;
  nonce?: unknown;
}

function installerLockPath(dataDir: string): string {
  return join(dataDir, 'cli-runtime-installer.lock');
}

const UPGRADE_JOB_NONCE_PATTERN = /^[a-f0-9]{48}$/;

function upgradeJobsDir(dataDir: string): string {
  return join(dataDir, 'cli-runtime-upgrade-jobs');
}

/** Each card/nonce owns its own recovery journal so two CLIs' installs can be
 * in flight without one overwriting the other's un-delivered terminal result. */
export function cliRuntimeUpgradeJobPathIn(dataDir: string, nonce: string): string {
  if (!UPGRADE_JOB_NONCE_PATTERN.test(nonce)) throw new Error('invalid CLI upgrade job nonce');
  return join(upgradeJobsDir(dataDir), `${nonce}.json`);
}

function timingSafeEqualString(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, 'utf8');
  const rightBuf = Buffer.from(right, 'utf8');
  if (leftBuf.length !== rightBuf.length) return false;
  return timingSafeEqual(leftBuf, rightBuf);
}

function clearStoredUpgradeCard(dataDir: string, entry: CliRuntimeUpdateEntry, nonce: string): void {
  const store = readCliRuntimeUpdateStoreFrom(dataDir);
  const key = entryKey(entry);
  let changed = false;
  for (const [storeKey, item] of Object.entries(store.entries)) {
    if ((storeKey === key || entryKey(item) === key)
      && typeof item.upgradeCard?.nonce === 'string'
      && timingSafeEqualString(item.upgradeCard.nonce, nonce)) {
      delete item.upgradeCard;
      changed = true;
    }
  }
  if (changed) writeCliRuntimeUpdateStoreTo(dataDir, store);
}

function writeUpgradeJob(dataDir: string, nonce: string, entry: CliRuntimeUpdateEntry, binPath: string): void {
  atomicWritePrivateFile(cliRuntimeUpgradeJobPathIn(dataDir, nonce), JSON.stringify({ entry, binPath }));
}

function clearUpgradeJob(dataDir: string, nonce: string): void {
  try { unlinkSync(cliRuntimeUpgradeJobPathIn(dataDir, nonce)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function listUpgradeJobFiles(dataDir: string): string[] {
  const dir = upgradeJobsDir(dataDir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => UPGRADE_JOB_NONCE_PATTERN.test(name.slice(0, -5)) && name.endsWith('.json'))
    .map((name) => join(dir, name));
}

function reachedCliVersion(id: CliUpdateId, installed: string | null, expected: string): installed is string {
  return !!installed && (installed === expected || cliUpdateIsNewer(id, installed, expected));
}

type InstallVerdict = 'done' | 'same-day' | 'behind';

/** Classify a post-install/reconcile launcher version against the advertised
 * target. Cursor same-release-day different-hash builds are unorderable and are
 * not failures: the official updater succeeded, but the card's exact target is
 * stale and a forced re-probe refreshes the advertised release. */
function classifyInstalledVersion(id: CliUpdateId, installed: string | null, expected: string): InstallVerdict {
  if (reachedCliVersion(id, installed, expected)) return 'done';
  if (cursorSameReleaseDay(installed, expected)) return 'same-day';
  return 'behind';
}

export interface CliUpgradeReconcileOutcome {
  status: 'done' | 'failed' | 'stale';
  nonce: string;
  messageId: string;
  entry: CliRuntimeUpdateEntry;
}

/** Repaint cards left in a terminal-but-unpatched state (daemon restart or a
 * failed result-card patch). Both the daemon-side job lock and the lock
 * inherited by the actual installer must be idle.
 *
 * With `scopeNonce` only that card's journal is reconciled (used by a click so
 * another CLI's job cannot be mistaken for this click's result); otherwise all
 * journals are reconciled (15s timer / hourly tick). Returns one outcome per
 * job whose terminal card was repainted and whose journal was cleared. */
export async function reconcileCliRuntimeUpgrade(
  wiring: CliRuntimeUpdateMonitorWiring,
  locale: Locale,
  readVersion = readCliInstallVersion,
  scopeNonce?: string,
): Promise<CliUpgradeReconcileOutcome[]> {
  const { cardUpgrade, dataDir } = wiring;
  if (!cardUpgrade) return [];
  const files = scopeNonce
    ? [cliRuntimeUpgradeJobPathIn(dataDir, scopeNonce)]
    : listUpgradeJobFiles(dataDir);
  const pending = files.filter((file) => existsSync(file));
  if (!pending.length) return [];
  const outcomes: CliUpgradeReconcileOutcome[] = [];
  try {
    await withFileLock(globalInstallUpdateLockTargetIn(dataDir), async () => {
      for (const file of pending) {
        if (!existsSync(file)) continue;
        try {
          const outcome = await reconcileOneUpgradeJob(wiring, locale, readVersion, file);
          if (outcome) outcomes.push(outcome);
        } catch {
          // One corrupt/busy job must not block the others. The 15s timer
          // retries retained journals; an invalid job is removed inside.
        }
      }
    }, { maxWaitMs: 0 });
  } catch {
    // Lock busy (an active installer owns it): nothing was repainted; the
    // journals remain for the next pass.
  }
  return outcomes;
}

async function reconcileOneUpgradeJob(
  wiring: CliRuntimeUpdateMonitorWiring,
  locale: Locale,
  readVersion: typeof readCliInstallVersion,
  file: string,
): Promise<CliUpgradeReconcileOutcome | null> {
  const { cardUpgrade, dataDir, primaryLarkAppId } = wiring;
  if (!cardUpgrade) return null;
  let raw: { entry?: unknown; binPath?: unknown };
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid CLI upgrade job');
  } catch {
    try { unlinkSync(file); } catch { /* best effort */ }
    return null;
  }
  const entry = validEntry(raw.entry)?.entry;
  const binding = entry?.upgradeCard;
  if (!entry?.latest || !binding || basename(file) !== `${binding.nonce}.json`
    || binding.appId !== primaryLarkAppId
    || binding.ownerOpenId !== wiring.ownerOpenId() || !cardUpgrade.isAdmin(binding.ownerOpenId)
    || typeof raw.binPath !== 'string' || !isAbsolute(raw.binPath)) {
    try { unlinkSync(file); } catch { /* best effort */ }
    return null;
  }
  const nonce = binding.nonce;
  const { binPath } = raw;
  const { latest } = entry;
  const flockResult = await withExclusiveFileLockAsync(installerLockPath(dataDir), 100, async () => {
    const installed = await readVersion(binPath);
    const verdict = classifyInstalledVersion(entry.cliId, installed, latest);
    const status: CliUpgradeReconcileOutcome['status'] = verdict === 'done' ? 'done' : verdict === 'same-day' ? 'stale' : 'failed';
    const opts = {
      status,
      installedVersion: installed ?? undefined,
      locale, dashboardUrl: wiring.dashboardUrl?.(),
    };
    let cardGone = false;
    try {
      await cardUpgrade.updateCard(binding.messageId, buildCliRuntimeUpdateCard(entry, { ...opts, nonce: binding.nonce }));
    } catch (error) {
      if (!cardUpgrade.isCardGone?.(error)) throw error;
      cardGone = true;
      await wiring.sendCard(binding.ownerOpenId, buildCliRuntimeUpdateCard(entry, opts));
    }
    clearUpgradeJob(dataDir, nonce);
    if (status === 'done' || status === 'stale' || cardGone) {
      clearStoredUpgradeCard(dataDir, entry, nonce);
    }
    return { status, nonce, messageId: binding.messageId, entry };
  });
  // The installer flock was busy: another installer is still writing, so
  // nothing was repainted and the journal must remain for a later pass.
  return flockResult.acquired ? flockResult.value : null;
}

export function createCliRuntimeUpgradeHandler(
  wiring: CliRuntimeUpdateMonitorWiring,
  deps: {
    install?: typeof installCliRuntime;
    readVersion?: typeof readCliInstallVersion;
    refresh?: (entry: CliRuntimeUpdateEntry) => void;
  } = {},
) {
  let upgrading = false;
  return (click: CliRuntimeUpgradeClick, locale: Locale) => {
    const reject = (key: 'stale' | 'running') => ({
      toast: { type: 'warning', content: t(`cli_update.${key}`, undefined, locale) },
    });
    const { cardUpgrade } = wiring;
    const { messageId, nonce, operatorOpenId } = click;
    if (!cardUpgrade || click.larkAppId !== wiring.primaryLarkAppId || !messageId
      || !operatorOpenId || operatorOpenId !== wiring.ownerOpenId() || !cardUpgrade.isAdmin(operatorOpenId) || typeof nonce !== 'string') {
      return reject('stale');
    }
    if (upgrading) return reject('running');
    const store = readCliRuntimeUpdateStoreFrom(wiring.dataDir);
    const matchesCard = (item: CliRuntimeUpdateEntry) => item.updateAvailable
      && typeof item.upgradeCard?.nonce === 'string'
      && timingSafeEqualString(item.upgradeCard.nonce, nonce)
      && item.upgradeCard.messageId === messageId
      && item.upgradeCard.appId === click.larkAppId && item.upgradeCard.ownerOpenId === operatorOpenId;
    const entry = Object.values(store.entries).find(matchesCard);
    if (!entry?.latest || !entry.current) return reject('stale');
    const findTarget = async () => dedupeTargets(await wiring.targets()).find(target =>
      targetKey(target) === entryKey(entry)
      && updateSourceFingerprint(target.provider, target.packageName) === entry.sourceFingerprint);
    upgrading = true;
    const readVersion = deps.readVersion ?? readCliInstallVersion;
    const paint = async (status: 'running' | 'done' | 'failed' | 'stale', installedVersion?: string) => {
      try {
        await cardUpgrade.updateCard(messageId, buildCliRuntimeUpdateCard(entry, {
          status, installedVersion, nonce, locale, dashboardUrl: wiring.dashboardUrl?.(),
        }));
        return true;
      } catch {
        wiring.log?.(`could not update CLI upgrade card (${status})`);
        return false;
      }
    };
    const afterAck = async () => {
      let terminalPainted = false;
      try {
        const target = await findTarget();
        const plan = target && entry.latest && resolveCliRuntimeInstallPlan(target, entry.latest);
        if (!plan || !target) {
          if (await paint('stale')) terminalPainted = true;
          return;
        }
        const checkAuthorizationAndPlan = async (): Promise<boolean> => {
          if (operatorOpenId !== wiring.ownerOpenId() || !cardUpgrade.isAdmin(operatorOpenId)) return false;
          const liveTarget = await findTarget();
          if (!liveTarget || !await cliRuntimeUpdateEnabled(liveTarget, wiring.builtinCodexUpdateSource)) return false;
          const livePlan = resolveCliRuntimeInstallPlan(liveTarget, plan.version);
          if (!livePlan || livePlan.kind !== plan.kind || livePlan.binPath !== plan.binPath
            || (livePlan.kind === 'npm' && (plan.kind !== 'npm'
              || livePlan.prefix !== plan.prefix || livePlan.packageName !== plan.packageName))) return false;
          const liveEntry = Object.values(readCliRuntimeUpdateStoreFrom(wiring.dataDir).entries)
            .find(item => entryKey(item) === entryKey(entry));
          return !!liveEntry && matchesCard(liveEntry);
        };
        const stillCurrent = async (): Promise<boolean> => {
          if (!await checkAuthorizationAndPlan()) return false;
          return await readVersion(plan.binPath) === entry.current;
        };
        if (!await checkAuthorizationAndPlan()) {
          if (await paint('stale')) terminalPainted = true;
          return;
        }
        // Recover THIS card's own previous attempt only. Reconcile is scoped by
        // nonce so another CLI's journal can never be mistaken for this click.
        // A green/stale terminal card is final; a failed recovery means the
        // install did not reach the target and this click is a retry.
        const outcomes = await reconcileCliRuntimeUpgrade(wiring, locale, readVersion, nonce);
        const recovered = outcomes.find((o) => o.nonce === nonce && o.messageId === messageId);
        if (recovered?.status === 'done' || recovered?.status === 'stale') {
          terminalPainted = true;
          deps.refresh?.(recovered.entry);
          return;
        }
        await withFileLock(globalInstallUpdateLockTargetIn(wiring.dataDir), async lease => {
          if (!await checkAuthorizationAndPlan()) {
            if (await paint('stale')) terminalPainted = true;
            return;
          }
          // Probe the installer flock before reading version or touching the
          // recovery journal/card: an orphaned installer from a restarted
          // daemon may still hold this lock while writing to the live prefix.
          // Use 100ms (matching reconcileOneUpgradeJob) so macOS perl fallback
          // never maps 0 to alarm(0) (which disables the alarm).
          const installerProbe = await withExclusiveFileLockAsync(
            installerLockPath(wiring.dataDir),
            100,
            async () => true,
          );
          if (!installerProbe.acquired) {
            wiring.log?.(`CLI installer lock busy for ${entry.runtimeId}; leaving card to the active installer`);
            return;
          }
          const liveVersion = await readVersion(plan.binPath);
          if (liveVersion !== entry.current) {
            // Authorization and plan are valid; only the baseline moved.
            // Distinguish an already-reached target (verified success) from
            // a real drift to another version.
            const verdict = classifyInstalledVersion(plan.cliId, liveVersion, plan.version);
            if (verdict === 'done') {
              if (await paint('done', liveVersion ?? undefined)) {
                terminalPainted = true;
                clearUpgradeJob(wiring.dataDir, nonce);
                clearStoredUpgradeCard(wiring.dataDir, entry, nonce);
              }
              deps.refresh?.(entry);
              return;
            }
            if (verdict === 'same-day') {
              // Cursor landed on another same-day build: not a failure; the
              // advertised hash is stale and a forced re-probe refreshes it.
              if (await paint('stale', liveVersion ?? undefined)) {
                terminalPainted = true;
                clearUpgradeJob(wiring.dataDir, nonce);
                clearStoredUpgradeCard(wiring.dataDir, entry, nonce);
              }
              deps.refresh?.(entry);
              return;
            }
            if (await paint('stale')) {
              terminalPainted = true;
              clearStoredUpgradeCard(wiring.dataDir, entry, nonce);
            }
            return;
          }
          writeUpgradeJob(wiring.dataDir, nonce, entry, plan.binPath);
          await paint('running');
          let status: 'done' | 'failed' | 'stale' = 'failed';
          let installed: string | null = null;
          try {
            const ok = await (deps.install ?? installCliRuntime)(plan, stillCurrent, installerLockPath(wiring.dataDir), lease);
            if (!ok && !await checkAuthorizationAndPlan()) {
              status = 'stale';
            } else {
              installed = await readVersion(plan.binPath);
              const verdict = classifyInstalledVersion(plan.cliId, installed, plan.version);
              if (verdict === 'done') {
                status = 'done';
                deps.refresh?.(entry);
              } else if (verdict === 'same-day') {
                // Official updater succeeded but installed a different
                // same-release-day Cursor hash: do not report failed/retry.
                status = 'stale';
                deps.refresh?.(entry);
              } else if (!ok) {
                status = 'stale';
              }
            }
          } catch {
            wiring.log?.(`CLI installer failed for ${entry.runtimeId}`);
          }
          if (await paint(status, installed ?? undefined)) {
            terminalPainted = true;
            clearUpgradeJob(wiring.dataDir, nonce);
            if (status === 'done' || status === 'stale') {
              clearStoredUpgradeCard(wiring.dataDir, entry, nonce);
            }
          }
        });
      } catch (error) {
        // Another process owns the shared install lock (e.g. a second daemon
        // received the same callback). Do not clobber its running card with a
        // failure: the active installer or the 15s reconcile converges it.
        if (error instanceof FileLockTimeoutError) {
          wiring.log?.(`CLI upgrade lock busy for ${entry.runtimeId}; leaving card to the active installer`);
        } else {
          wiring.log?.(`CLI upgrade failed for ${entry.runtimeId}`);
          if (!terminalPainted) await paint('failed');
        }
      } finally {
        upgrading = false;
      }
    };
    return { toast: { type: 'info', content: t('cli_update.running', undefined, locale) }, afterAck };
  };
}

export function handleCliRuntimeUpgradeClick(click: CliRuntimeUpgradeClick, locale: Locale) {
  return upgradeHandler?.(click, locale)
    ?? { toast: { type: 'warning', content: t('cli_update.stale', undefined, locale) } };
}

/** Start the host monitor. Call only in the primary daemon. */
export function startCliRuntimeUpdateMonitor(wiring: CliRuntimeUpdateMonitorWiring): void {
  if (monitorTimer || initialTimer) return;
  const generation = ++monitorGeneration;
  const log = wiring.log ?? (() => {});
  const tick = async () => {
    if (generation !== monitorGeneration) return;
    if (monitorInFlight) {
      pendingNextTick = () => {
        if (generation === monitorGeneration) void tick();
      };
      return;
    }
    monitorInFlight = true;
    const claimedRefresh = new Map(refreshAfterUpgrade);
    const startRefreshSeq = refreshSeq;
    const forceProbes = new Set(claimedRefresh.keys());
    let auditSucceeded = false;
    try {
      // A reconcile that repainted a terminal card means the launcher changed
      // outside the audit's TTL window; force a fresh probe this pass so the
      // persisted version and Dashboard badge converge immediately.
      const recovered = await reconcileCliRuntimeUpgrade(wiring, localeForBot(wiring.primaryLarkAppId));
      if (generation !== monitorGeneration) return;
      for (const outcome of recovered) forceProbes.add(entryKey(outcome.entry));
      await runCliRuntimeUpdateAudit({
        now: () => Date.now(),
        targets: wiring.targets,
        forceProbes,
        builtinCodexUpdateSource: wiring.builtinCodexUpdateSource,
        readStore: () => readCliRuntimeUpdateStoreFrom(wiring.dataDir),
        writeStore: (store) => writeCliRuntimeUpdateStoreTo(wiring.dataDir, store),
        probe: (target) => probeCliRuntimeUpdate(target),
        upgradeNoticeKey: (entry, target) => getCliRuntimeUpgradeNoticeKey(entry, target, wiring, wiring.ownerOpenId()),
        notify: async (entry, target) => {
          const owner = wiring.ownerOpenId();
          if (!owner) throw new Error('no primary owner configured');
          return sendCliRuntimeUpgradeNotice(entry, target, wiring, owner);
        },
        log,
      });
      auditSucceeded = true;
      if (generation === monitorGeneration) {
        for (const [key, seq] of claimedRefresh) {
          if (refreshAfterUpgrade.get(key) === seq) {
            refreshAfterUpgrade.delete(key);
          }
        }
      }
    } catch (error) {
      log(`audit failed: ${error instanceof Error ? error.message : error}`);
    } finally {
      monitorInFlight = false;
      const next = pendingNextTick;
      pendingNextTick = undefined;
      if (generation === monitorGeneration) {
        if ((auditSucceeded && refreshAfterUpgrade.size > 0) || refreshSeq > startRefreshSeq) {
          void tick();
        }
      } else if (next) {
        next();
      }
    }
  };
  if (wiring.cardUpgrade) {
    upgradeHandler = createCliRuntimeUpgradeHandler(wiring, {
      refresh: entry => {
        if (generation !== monitorGeneration) return;
        refreshAfterUpgrade.set(entryKey(entry), ++refreshSeq);
        void tick();
      },
    });
  }
  initialTimer = setTimeout(() => {
    initialTimer = undefined;
    void tick();
  }, CLI_RUNTIME_UPDATE_INITIAL_DELAY_MS);
  initialTimer.unref?.();
  monitorTimer = setInterval(() => { void tick(); }, CLI_RUNTIME_UPDATE_TICK_MS);
  monitorTimer.unref?.();
  if (wiring.cardUpgrade) {
    reconcileTimer = setInterval(() => {
      if (generation !== monitorGeneration) return;
      void reconcileCliRuntimeUpgrade(wiring, localeForBot(wiring.primaryLarkAppId))
        .then((outcomes) => {
          if (generation !== monitorGeneration || !outcomes.length) return;
          // A terminal repaint means the launcher changed: force a probe so
          // the store/Dashboard converge instead of waiting out the 24h TTL.
          for (const outcome of outcomes) refreshAfterUpgrade.set(entryKey(outcome.entry), ++refreshSeq);
          void tick();
        })
        .catch(() => {});
    }, 15_000);
    reconcileTimer.unref?.();
  }
  log('timer started (primary daemon, read-only daily audit)');
}

export function stopCliRuntimeUpdateMonitor(): void {
  monitorGeneration += 1;
  if (initialTimer) clearTimeout(initialTimer);
  if (reconcileTimer) clearInterval(reconcileTimer);
  reconcileTimer = undefined;
  if (monitorTimer) clearInterval(monitorTimer);
  initialTimer = undefined;
  monitorTimer = undefined;
  pendingNextTick = undefined;
  upgradeHandler = undefined;
  refreshAfterUpgrade.clear();
}
