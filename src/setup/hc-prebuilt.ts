/**
 * Pinned herdr-core installation and standalone-asset materialization.
 *
 * The installer never writes ~/.local/bin/hc. It accepts only the exact
 * versioned archive + SHA256 in hc-prebuilt-manifest.ts, extracts exactly one
 * top-level regular file, verifies its size + SHA256 + --version, and promotes
 * it with a same-directory atomic rename. An existing unmanaged binary is
 * never overwritten; managed upgrades are recognised by our manifest.
 */
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync, closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync,
  realpathSync,
  renameSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { withFileLock } from '../utils/file-lock.js';
import {
  HC_MIN_VERSION, compareHcVersion, discoverHcBinary, hcBotmuxRoot, parseHcVersion,
  probeHcAvailability, resetHcAvailabilityCache, type HcAvailability,
} from './ensure-hc.js';
import {
  HC_PREBUILT_VERSION, HC_PREBUILT_TARGETS, hcPrebuiltFor, type HcPrebuiltTarget,
} from './hc-prebuilt-manifest.js';
import { hcEmbeddedAsset } from './hc-embedded-asset.js';

export interface HcArchiveContents {
  binary: Buffer;
  license: Buffer;
  thirdPartyNotices: Buffer;
}

export interface ManagedHcManifest {
  schema: 1;
  version: string;
  releaseTarget: HcPrebuiltTarget['releaseTarget'];
  source: string;
  archiveSha256: string;
  binarySha256: string;
  licenseSha256: string;
  thirdPartyNoticesSha256: string;
  installedAt: string;
}

export type ManagedHcInspection =
  | { state: 'absent' }
  | { state: 'valid'; binarySha256: string; manifest?: ManagedHcManifest }
  | { state: 'foreign'; reason: string };

export interface HcInstallIo {
  download(url: string, maxBytes: number): Promise<Buffer>;
  probeVersion(bin: string): Promise<{ ok: boolean; output: string }>;
  now(): Date;
}

export type HcInstallResult =
  | { ok: true; bin: string; alreadyInstalled?: boolean }
  | { ok: false; reason: string };

const LICENSE_NAME = 'herdr-core.LICENSE';
const NOTICES_NAME = 'herdr-core.THIRD-PARTY-NOTICES';
const MANIFEST_NAME = 'herdr-core.manifest.json';
const HEX_64 = /^[0-9a-f]{64}$/;
/** Covers the 120s download cap + version probe + another worker's startup work. */
const HC_INSTALL_LOCK_WAIT_MS = 180_000;

export function sha256Hex(bytes: Buffer | Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function managedHcBin(env: NodeJS.ProcessEnv = process.env): string {
  return join(hcBotmuxRoot(env), 'bin', 'herdr-core');
}

export function managedHcManifestPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(dirname(managedHcBin(env)), MANIFEST_NAME);
}

export function parseManagedHcManifest(
  raw: string,
  targets: readonly HcPrebuiltTarget[] = Object.values(HC_PREBUILT_TARGETS),
): ManagedHcManifest | undefined {
  try {
    const value = JSON.parse(raw) as Partial<ManagedHcManifest>;
    if (value.schema !== 1 || value.version !== HC_PREBUILT_VERSION
      || !targets.some(target => target.releaseTarget === value.releaseTarget
        && target.archiveSha256 === value.archiveSha256 && target.binarySha256 === value.binarySha256)
      || typeof value.source !== 'string' || !value.source.startsWith('https://releases.herdr.dev/')
      || typeof value.installedAt !== 'string' || !HEX_64.test(value.archiveSha256 ?? '')
      || !HEX_64.test(value.binarySha256 ?? '') || !HEX_64.test(value.licenseSha256 ?? '')
      || !HEX_64.test(value.thirdPartyNoticesSha256 ?? '')) return undefined;
    return value as ManagedHcManifest;
  } catch {
    return undefined;
  }
}

/** Classify the managed path without following a symlink or modifying it. */
export function inspectManagedHc(
  env: NodeJS.ProcessEnv = process.env,
  targets: readonly HcPrebuiltTarget[] = Object.values(HC_PREBUILT_TARGETS),
): ManagedHcInspection {
  const bin = managedHcBin(env);
  let stat;
  try { stat = lstatSync(bin); } catch { return { state: 'absent' }; }
  if (!stat.isFile() || stat.isSymbolicLink()) return { state: 'foreign', reason: `${bin} 不是普通文件` };
  const actual = sha256Hex(readFileSync(bin));
  let manifest: ManagedHcManifest | undefined;
  try { manifest = parseManagedHcManifest(readFileSync(managedHcManifestPath(env), 'utf8'), targets); } catch { /* absent */ }
  const pinned = targets.some(target => target.binarySha256 === actual);
  if (manifest?.binarySha256 === actual) return { state: 'valid', binarySha256: actual, manifest };
  // Exact pinned bytes are safe to adopt. Anything else may be a binary the
  // user deliberately placed at the historically documented discovery path;
  // an adjacent manifest must never make replacement bytes look botmux-owned.
  if (pinned) return { state: 'valid', binarySha256: actual };
  return { state: 'foreign', reason: `${bin} 不是 botmux 托管的固定版本（sha256=${actual}）` };
}

function regularFileSha256(path: string): string | undefined {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
    return sha256Hex(readFileSync(path));
  } catch {
    return undefined;
  }
}

/** A binary alone is not a completed install: the legal notices and their
 * content hashes in the manifest are part of the published artifact too. */
function managedHcComplete(inspection: ManagedHcInspection, env: NodeJS.ProcessEnv): boolean {
  if (inspection.state !== 'valid' || !inspection.manifest) return false;
  return regularFileSha256(join(dirname(managedHcBin(env)), LICENSE_NAME)) === inspection.manifest.licenseSha256
    && regularFileSha256(join(dirname(managedHcBin(env)), NOTICES_NAME)) === inspection.manifest.thirdPartyNoticesSha256;
}

/** Does the executable selected by discovery name botmux's managed path, while
 * its install is absent or incomplete? PATH-only and foreign binaries are never
 * claimed by this check. Used by BOTH production preparation entrypoints. */
export function managedHcRepairNeeded(
  env: NodeJS.ProcessEnv,
  selectedBin: string,
  targets: readonly HcPrebuiltTarget[] = Object.values(HC_PREBUILT_TARGETS),
): boolean {
  const managed = managedHcBin(env);
  try {
    if (realpathSync(selectedBin) !== realpathSync(managed)) return false;
  } catch {
    if (selectedBin !== managed) return false;
  }
  const inspected = inspectManagedHc(env, targets);
  if (inspected.state === 'foreign') {
    try {
      if (lstatSync(managed).isFile() && !lstatSync(managedHcManifestPath(env), { throwIfNoEntry: false })) {
        return false;
      }
    } catch {
      return true;
    }
  }
  return !managedHcComplete(inspected, env);
}

interface ManagedHcTargetSnapshot {
  inspection: ManagedHcInspection;
  identity?: string;
}

function snapshotManagedHcTarget(env: NodeJS.ProcessEnv, target: HcPrebuiltTarget): ManagedHcTargetSnapshot {
  const inspection = inspectManagedHc(env, [target]);
  let identity: string | undefined;
  if (inspection.state === 'valid') {
    const stat = lstatSync(managedHcBin(env));
    identity = `${stat.dev}:${stat.ino}`;
  }
  return { inspection, identity };
}

/** Revalidate after download + --version. For an initially absent target the
 * publisher additionally uses link(2), closing the final check/rename window. */
function assertManagedHcTargetUnchanged(
  env: NodeJS.ProcessEnv,
  target: HcPrebuiltTarget,
  initial: ManagedHcTargetSnapshot,
): void {
  const current = snapshotManagedHcTarget(env, target);
  if (initial.inspection.state === 'absent' && current.inspection.state === 'absent') return;
  if (initial.inspection.state === 'valid' && current.inspection.state === 'valid'
    && initial.inspection.binarySha256 === current.inspection.binarySha256
    && initial.identity !== undefined && initial.identity === current.identity) return;
  throw new Error('安装期间 herdr-core 目标被创建或替换；拒绝覆盖该文件');
}

function tarNumber(field: Buffer): number {
  const text = field.toString('ascii').replace(/\0.*$/s, '').trim();
  if (!/^[0-7]+$/.test(text)) throw new Error('herdr-core 归档包含非法 tar 数字字段');
  return Number.parseInt(text, 8);
}

function tarString(field: Buffer): string {
  return field.toString('utf8').replace(/\0.*$/s, '');
}

/** Extract only the three expected regular files; ignore every other entry. */
export function extractHcArchive(archive: Buffer): HcArchiveContents {
  let bytes: Buffer;
  try { bytes = gunzipSync(archive, { maxOutputLength: 32 * 1024 * 1024 }); }
  catch (err) { throw new Error(`herdr-core 归档不是有效的 tar.gz：${(err as Error).message}`); }
  const found = new Map<string, Buffer>();
  for (let offset = 0; offset + 512 <= bytes.length;) {
    const header = bytes.subarray(offset, offset + 512);
    if (header.every(value => value === 0)) break;
    const name = tarString(header.subarray(0, 100));
    const prefix = tarString(header.subarray(345, 500));
    const path = prefix ? `${prefix}/${name}` : name;
    const size = tarNumber(header.subarray(124, 136));
    const type = header[156];
    if (size < 0 || offset + 512 + size > bytes.length) throw new Error('herdr-core 归档被截断');
    const data = bytes.subarray(offset + 512, offset + 512 + size);
    if ((path === 'herdr-core' || path === 'LICENSE' || path === 'THIRD-PARTY-NOTICES')) {
      if (type !== 0 && type !== 48) throw new Error(`herdr-core 归档中的 ${path} 不是普通文件`);
      if (found.has(path)) throw new Error(`herdr-core 归档包含重复的 ${path}`);
      found.set(path, Buffer.from(data));
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  const binary = found.get('herdr-core');
  const license = found.get('LICENSE');
  const thirdPartyNotices = found.get('THIRD-PARTY-NOTICES');
  if (!binary || !license || !thirdPartyNotices) throw new Error('herdr-core 归档缺少二进制或许可证文件');
  return { binary, license, thirdPartyNotices };
}

export function verifyHcArchive(archive: Buffer, target: HcPrebuiltTarget): HcArchiveContents {
  if (archive.length !== target.archiveBytes) {
    throw new Error(`herdr-core 归档大小不符：${archive.length}（期望 ${target.archiveBytes}）`);
  }
  const archiveSha = sha256Hex(archive);
  if (archiveSha !== target.archiveSha256) {
    throw new Error(`herdr-core 归档 SHA256 不符：${archiveSha}（期望 ${target.archiveSha256}）`);
  }
  const extracted = extractHcArchive(archive);
  if (extracted.binary.length !== target.binaryBytes
    || sha256Hex(extracted.binary) !== target.binarySha256) {
    throw new Error('herdr-core 归档内的二进制大小或 SHA256 不符');
  }
  return extracted;
}

async function downloadWithCap(url: string, maxBytes: number): Promise<Buffer> {
  // Only the actual runtime download needs the global release/proxy config;
  // standalone asset verification and offline tests must not load that graph.
  const { getReleaseStream, resolveHttpProxy } = await import('../core/release-download.js');
  const signal = AbortSignal.timeout(120_000);
  const response = await getReleaseStream(url, resolveHttpProxy(), 'botmux-hc-prebuilt', 5, {
    signal, respectNoProxy: true,
  });
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of response) {
    const bytes = Buffer.from(chunk);
    total += bytes.length;
    if (total > maxBytes) {
      response.destroy();
      throw new Error(`response larger than ${maxBytes} bytes`);
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

function probeVersion(bin: string): Promise<{ ok: boolean; output: string }> {
  return new Promise(resolve => {
    try {
      execFile(bin, ['--version'], {
        encoding: 'utf8', timeout: 15_000, maxBuffer: 64 * 1024,
        env: { PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', HOME: dirname(bin) },
      }, (error, stdout, stderr) => resolve({ ok: !error, output: `${stdout ?? ''}${stderr ?? ''}` }));
    } catch (err) {
      resolve({ ok: false, output: (err as Error).message });
    }
  });
}

export function defaultHcInstallIo(): HcInstallIo {
  return { download: downloadWithCap, probeVersion, now: () => new Date() };
}

function atomicWriteVerified(path: string, bytes: Buffer, mode: number, options: { noReplace?: boolean } = {}): void {
  const temp = `${path}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  let fd: number | undefined;
  try {
    fd = openSync(temp, 'wx', mode);
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    chmodSync(temp, mode);
    // link(2) publishes the fully written inode only when the destination is
    // still absent. Unlike rename(2), a foreign file appearing now wins EEXIST.
    if (options.noReplace) linkSync(temp, path);
    else renameSync(temp, path);
  } finally {
    if (fd !== undefined) closeSync(fd);
    try { unlinkSync(temp); } catch { /* renamed, or best-effort cleanup */ }
  }
}

function manifestFor(
  target: HcPrebuiltTarget,
  now: Date,
  contents: Pick<HcArchiveContents, 'license' | 'thirdPartyNotices'>,
): ManagedHcManifest {
  return {
    schema: 1,
    version: HC_PREBUILT_VERSION,
    releaseTarget: target.releaseTarget,
    source: target.url,
    archiveSha256: target.archiveSha256,
    binarySha256: target.binarySha256,
    licenseSha256: sha256Hex(contents.license),
    thirdPartyNoticesSha256: sha256Hex(contents.thirdPartyNotices),
    installedAt: now.toISOString(),
  };
}

export async function installManagedHc(opts: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
  /** Test fixture override; production always uses the pinned host target. */
  target?: HcPrebuiltTarget;
  io?: HcInstallIo;
  onLine?: (line: string) => void;
} = {}): Promise<HcInstallResult> {
  const env = opts.env ?? process.env;
  const target = opts.target ?? hcPrebuiltFor(opts.platform ?? process.platform, opts.arch ?? process.arch);
  if (!target) return { ok: false, reason: `没有适用于 ${opts.platform ?? process.platform}/${opts.arch ?? process.arch} 的固定 herdr-core` };
  const bin = managedHcBin(env);
  const io = opts.io ?? defaultHcInstallIo();
  const onLine = opts.onLine ?? (() => {});
  try { mkdirSync(dirname(bin), { recursive: true, mode: 0o700 }); }
  catch (err) { return { ok: false, reason: `无法创建 ${dirname(bin)}：${(err as Error).message}` }; }

  return withFileLock(bin, async (): Promise<HcInstallResult> => {
    const initial = snapshotManagedHcTarget(env, target);
    const inspected = initial.inspection;
    if (inspected.state === 'foreign') return { ok: false, reason: `拒绝覆盖未由 botmux 托管的二进制：${inspected.reason}` };
    if (inspected.state === 'valid') {
      const current = discoverHcBinary({ env: { ...env, BOTMUX_HC_BIN: bin }, platform: opts.platform ?? process.platform });
      if (current.ok && managedHcComplete(inspected, env)) return { ok: true, bin, alreadyInstalled: true };
      // A partial earlier install has exact pinned bytes but lacks some legal
      // metadata. Continue through the verified archive and repair every file.
    }

    onLine(`下载 ${target.url}`);
    let contents: HcArchiveContents;
    try {
      const archive = await io.download(target.url, target.archiveBytes + 1);
      contents = verifyHcArchive(archive, target);
    } catch (err) {
      return { ok: false, reason: `herdr-core ${HC_PREBUILT_VERSION} 下载或校验失败：${(err as Error).message}` };
    }

    const staging = `${bin}.staging-${process.pid}-${randomBytes(6).toString('hex')}`;
    try {
      writeFileSync(staging, contents.binary, { mode: 0o755, flag: 'wx' });
      chmodSync(staging, 0o755);
      if (sha256Hex(readFileSync(staging)) !== target.binarySha256) throw new Error('暂存二进制落盘后的 SHA256 不符');
      const version = await io.probeVersion(staging);
      const parsed = parseHcVersion(version.output);
      if (!version.ok || !parsed || parsed.join('.') !== HC_PREBUILT_VERSION
        || compareHcVersion(parsed, HC_MIN_VERSION) < 0) {
        throw new Error(`--version 验证失败：${version.output.trim().slice(0, 200) || '无输出'}`);
      }
      assertManagedHcTargetUnchanged(env, target, initial);
      atomicWriteVerified(bin, readFileSync(staging), 0o755, { noReplace: initial.inspection.state === 'absent' });
      atomicWriteVerified(join(dirname(bin), LICENSE_NAME), contents.license, 0o600);
      atomicWriteVerified(join(dirname(bin), NOTICES_NAME), contents.thirdPartyNotices, 0o600);
      atomicWriteVerified(managedHcManifestPath(env), Buffer.from(`${JSON.stringify(manifestFor(target, io.now(), contents), null, 2)}\n`), 0o600);
      resetHcAvailabilityCache();
      onLine(`已安装 herdr-core ${HC_PREBUILT_VERSION} → ${bin}`);
      return { ok: true, bin };
    } catch (err) {
      return { ok: false, reason: `herdr-core 安装失败：${(err as Error).message}` };
    } finally {
      rmSync(staging, { force: true });
    }
  }, { maxWaitMs: HC_INSTALL_LOCK_WAIT_MS }).catch(err => ({ ok: false as const, reason: `herdr-core 安装锁失败：${(err as Error).message}` }));
}

/** Release an embedded asset without any network access. */
export async function materializeEmbeddedHc(opts: {
  env?: NodeJS.ProcessEnv;
  onLine?: (line: string) => void;
} = {}): Promise<HcInstallResult> {
  const env = opts.env ?? process.env;
  const asset = hcEmbeddedAsset;
  if (!asset) return { ok: false, reason: '当前运行形态没有内嵌 herdr-core' };
  const target = hcPrebuiltFor();
  if (!target || target.binarySha256 !== asset.sha256) {
    return { ok: false, reason: '内嵌 herdr-core 与当前平台或固定哈希不匹配' };
  }
  const io: HcInstallIo = {
    download: async () => { throw new Error('embedded asset must not download'); },
    probeVersion,
    now: () => new Date(),
  };
  // Reuse the same ownership/atomic-install discipline with verified in-memory
  // bytes. The fake URL is never fetched; installEmbedded below is explicit.
  const bin = managedHcBin(env);
  try { mkdirSync(dirname(bin), { recursive: true, mode: 0o700 }); }
  catch (err) { return { ok: false, reason: (err as Error).message }; }
  return withFileLock(bin, async (): Promise<HcInstallResult> => {
    const initial = snapshotManagedHcTarget(env, target);
    const inspected = initial.inspection;
    if (inspected.state === 'foreign') return { ok: false, reason: `拒绝覆盖未由 botmux 托管的二进制：${inspected.reason}` };
    if (inspected.state === 'valid' && inspected.binarySha256 === asset.sha256) {
      const current = discoverHcBinary({ env: { ...env, BOTMUX_HC_BIN: bin } });
      if (current.ok && managedHcComplete(inspected, env)) return { ok: true, bin, alreadyInstalled: true };
    }
    try {
      const bytes = readFileSync(asset.path);
      if (bytes.length !== target.binaryBytes || sha256Hex(bytes) !== asset.sha256) {
        throw new Error('内嵌 herdr-core 的大小或 SHA256 不符');
      }
      const staging = `${bin}.staging-${process.pid}-${randomBytes(6).toString('hex')}`;
      try {
        writeFileSync(staging, bytes, { mode: 0o755, flag: 'wx' });
        chmodSync(staging, 0o755);
        const version = await io.probeVersion(staging);
        if (!version.ok || parseHcVersion(version.output)?.join('.') !== HC_PREBUILT_VERSION) {
          throw new Error(`--version 验证失败：${version.output.trim().slice(0, 200)}`);
        }
        assertManagedHcTargetUnchanged(env, target, initial);
        atomicWriteVerified(bin, bytes, 0o755, { noReplace: initial.inspection.state === 'absent' });
        atomicWriteVerified(join(dirname(bin), LICENSE_NAME), Buffer.from(asset.license), 0o600);
        atomicWriteVerified(join(dirname(bin), NOTICES_NAME), Buffer.from(asset.thirdPartyNotices), 0o600);
        const contents = { license: Buffer.from(asset.license), thirdPartyNotices: Buffer.from(asset.thirdPartyNotices) };
        atomicWriteVerified(managedHcManifestPath(env), Buffer.from(`${JSON.stringify(manifestFor(target, io.now(), contents), null, 2)}\n`), 0o600);
      } finally {
        rmSync(staging, { force: true });
      }
      resetHcAvailabilityCache();
      opts.onLine?.(`已释放内嵌 herdr-core ${HC_PREBUILT_VERSION} → ${bin}`);
      return { ok: true, bin };
    } catch (err) {
      return { ok: false, reason: `内嵌 herdr-core 释放失败：${(err as Error).message}` };
    }
  }, { maxWaitMs: HC_INSTALL_LOCK_WAIT_MS }).catch(err => ({ ok: false as const, reason: `herdr-core 安装锁失败：${(err as Error).message}` }));
}

export function hcDownloadsDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.BOTMUX_HC_BIN?.trim()) return true;
  if (env.BOTMUX_FENCED_RUN === '1' || env.BOTMUX_HC_OFFLINE === '1' || env.BOTMUX_OFFLINE === '1'
    || env.NODE_ENV === 'test' || env.VITEST || env.BUN_TEST || env.CI === 'true') return true;
  return false;
}

/** Discovery → embedded/managed preparation → fixed-version download. */
export async function prepareHc(opts: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
  allowDownload?: boolean;
  onLine?: (line: string) => void;
  /** Dependency seam for offline preparation tests; production uses the pinned installer. */
  installHc?: (options: Parameters<typeof installManagedHc>[0]) => Promise<HcInstallResult>;
  /** A test fixture's pinned target; production always resolves the host target. */
  target?: HcPrebuiltTarget;
} = {}): Promise<HcAvailability> {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const target = opts.target ?? hcPrebuiltFor(platform, opts.arch ?? process.arch);
  const repairTargets = target ? [target] : undefined;
  const initial = probeHcAvailability({ env, platform });
  const repairNeeded = initial.ok && managedHcRepairNeeded(env, initial.bin, repairTargets);
  if ((initial.ok && !repairNeeded) || env.BOTMUX_HC_BIN?.trim()) return initial;

  if (hcEmbeddedAsset) {
    const embedded = await materializeEmbeddedHc({ env, ...(opts.onLine ? { onLine: opts.onLine } : {}) });
    if (embedded.ok) {
      resetHcAvailabilityCache();
      const available = probeHcAvailability({ env, platform });
      if (available.ok && !managedHcRepairNeeded(env, available.bin, repairTargets)) return available;
    }
  }
  if (opts.allowDownload === false || hcDownloadsDisabled(env)) {
    if (repairNeeded) {
      return {
        ok: false,
        reason: `${managedHcBin(env)} 的 botmux 托管安装不完整（许可证、notices 或 manifest 缺失/不匹配），且当前环境禁止下载或没有可用内嵌资产`,
      };
    }
    return initial;
  }

  const install = opts.installHc ?? installManagedHc;
  const installed = await install({
    env, platform, arch: opts.arch ?? process.arch,
    ...(target ? { target } : {}), ...(opts.onLine ? { onLine: opts.onLine } : {}),
  });
  if (!installed.ok) return { ok: false, reason: `${initial.ok ? '' : initial.reason}；自动准备失败：${installed.reason}` };
  resetHcAvailabilityCache();
  return probeHcAvailability({ env, platform });
}
