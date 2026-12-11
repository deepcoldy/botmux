import { closeSync, constants, existsSync, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { isNewerVersion, parseVersion } from './update-check.js';

export const CLI_UPDATE_COMMANDS = {
  codex: 'codex',
  'claude-code': 'claude',
  antigravity: 'agy',
  cursor: 'cursor-agent',
} as const;
export type CliUpdateId = keyof typeof CLI_UPDATE_COMMANDS;
export type VendorCliUpdateId = Exclude<CliUpdateId, 'codex'>;

export const VENDOR_CLI_NAMES: Record<VendorCliUpdateId, string> = {
  'claude-code': 'Claude Code',
  antigravity: 'Antigravity CLI',
  cursor: 'Cursor CLI',
};

export function updateCliId(id: string): CliUpdateId | undefined {
  if (id === 'codex-app') return 'codex';
  if (id === 'codex' || id === 'claude-code' || id === 'antigravity' || id === 'cursor') return id;
  return undefined;
}

const CURSOR_RELEASE = /^(\d{4}\.\d{2}\.\d{2})-[a-f0-9]{7,40}$/;
const AGY_MANIFEST_BASE = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests';
const CURSOR_INSTALLER = 'https://cursor.com/install';

export function validCliUpdateVersion(id: CliUpdateId, value: string): boolean {
  return id === 'cursor' ? CURSOR_RELEASE.test(value) : !!parseVersion(value);
}

export function cliUpdateIsNewer(id: CliUpdateId, latest: string, current: string): boolean {
  if (id !== 'cursor') return isNewerVersion(latest, current);
  const latestDate = CURSOR_RELEASE.exec(latest)?.[1];
  const currentDate = CURSOR_RELEASE.exec(current)?.[1];
  // The suffix is a commit hash. Same-day builds have no reliable ordering.
  return !!(latestDate && currentDate && latestDate > currentDate);
}

/** Two Cursor release strings that carry the same release day but different
 * commit hashes. The product deliberately does not order same-day builds; after
 * a successful official updater this must not be reported as a failed update. */
export function cursorSameReleaseDay(current: string | null | undefined, expected: string): boolean {
  if (!current) return false;
  const currentDate = CURSOR_RELEASE.exec(current)?.[1];
  const expectedDate = CURSOR_RELEASE.exec(expected)?.[1];
  return !!currentDate && !!expectedDate && currentDate === expectedDate;
}

function nativeExecutable(path: string): boolean {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) return false;
    const header = Buffer.alloc(4);
    if (readSync(fd, header, 0, header.length, 0) !== header.length) return false;
    return ['7f454c46', 'feedfacf', 'cffaedfe', 'cafebabe', 'cafebabf'].includes(header.toString('hex'));
  } finally {
    closeSync(fd);
  }
}

/** These launchers are rewritten by the official installers/updaters. A
 * versioned target or a custom wrapper may continue to point to the old CLI. */
export function vendorSelfUpdateCommand(
  id: CliUpdateId,
  binPath: string,
  home = homedir(),
): string | undefined {
  if (process.platform !== 'linux' && process.platform !== 'darwin') return undefined;
  try {
    const localBin = realpathSync(join(home, '.local', 'bin'));
    if (realpathSync(dirname(binPath)) !== localBin) return undefined;
    const realBin = realpathSync(binPath);
    if (id === 'antigravity' && basename(binPath) === 'agy' && realBin === join(localBin, 'agy')
      && nativeExecutable(realBin)) return 'agy';
    if (id === 'cursor' && ['agent', 'cursor-agent'].includes(basename(binPath))) {
      const versions = realpathSync(join(home, '.local', 'share', 'cursor-agent', 'versions'));
      const versionDir = dirname(realBin);
      if (basename(realBin) === 'cursor-agent' && dirname(versionDir) === versions
        && CURSOR_RELEASE.test(basename(versionDir))) return basename(binPath);
    }
  } catch { /* missing or unrecognised installation */ }
  return undefined;
}

function agyManifestUrl(): string | null {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return null;
  const arch = process.arch === 'x64' ? 'amd64' : process.arch === 'arm64' ? 'arm64' : null;
  if (!arch) return null;
  const muslArch = process.arch === 'x64' ? 'x86_64' : 'aarch64';
  const musl = process.platform === 'linux' && existsSync(`/lib/libc.musl-${muslArch}.so.1`);
  return `${AGY_MANIFEST_BASE}/${process.platform}_${arch}${musl ? '_musl' : ''}.json`;
}

export async function fetchNativeCliLatest(
  id: 'antigravity' | 'cursor',
  request: typeof fetch = fetch,
): Promise<string | null> {
  const url = id === 'antigravity' ? agyManifestUrl() : CURSOR_INSTALLER;
  if (!url) return null;
  try {
    const response = await request(url, { signal: AbortSignal.timeout(8_000) });
    if (!response.ok) return null;
    if (id === 'antigravity') {
      const info = await response.json() as { version?: unknown };
      return typeof info.version === 'string' && parseVersion(info.version) ? info.version : null;
    }
    // Cursor's official installer embeds its release in the download URL.
    // Read it as text only, and reject missing or conflicting release data.
    const script = await response.text();
    const versions = new Set(Array.from(
      script.matchAll(/https:\/\/downloads\.cursor\.com\/lab\/(\d{4}\.\d{2}\.\d{2}-[a-f0-9]{7,40})\//g),
      match => match[1]!,
    ));
    return versions.size === 1 ? [...versions][0]! : null;
  } catch {
    return null;
  }
}
