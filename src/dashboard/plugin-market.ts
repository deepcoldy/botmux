import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import { resolveCliSpawn } from '../core/self-spawn.js';
import type { InstalledPluginSource } from '../core/plugins/types.js';
import { parsePluginPackageManifest } from '../core/plugins/manifest.js';
import { assertPluginServiceStopped } from '../core/plugins/service-manager.js';
import { getInstalledPlugin } from '../services/plugin-registry-store.js';
import { pluginRecordHash, pluginRegistryRevision, type PluginMutationGuard } from '../core/plugins/mutation-guard.js';
import {
  assertAllowedGithubReleaseUrl,
  computeSha256Hex,
  downloadGithubReleaseAssetToFile,
  GITHUB_REPO_RE,
  GithubReleaseError,
  resolveGithubReleaseAsset,
  SHA256_HEX_RE,
  SRI_SHA512_RE,
  type GithubReleaseClientOptions,
} from '../core/plugins/github-release.js';
import { readPackageManifestFromTgz } from '../core/plugins/tar-archive.js';
import { redactChildEnv } from '../utils/child-env.js';

const CATALOG_URL = 'https://raw.githubusercontent.com/botmux-ai/plugin-market/main/index.json';
const REGISTRY = '--registry=https://registry.npmjs.org/';
const packageName = z.string().max(214).regex(/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/);
const pluginId = z.string().regex(/^[a-z][a-z0-9._-]{0,63}$/);
const version = z.string().regex(/^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?(?:\+[a-z0-9.-]+)?$/i);
const httpsUrl = z.url().refine(value => new URL(value).protocol === 'https:');
const githubRepo = z.string().regex(GITHUB_REPO_RE).refine(value => {
  const repo = value.split('/')[1];
  return repo !== '.' && repo !== '..';
});
const assetPattern = z.string().min(1).max(128)
  .regex(/^[A-Za-z0-9._@*?+-]+$/)
  .refine(value => !value.includes('..'));
const distributionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('npm') }),
  z.object({
    type: z.literal('github-release'),
    repo: githubRepo,
    assetPattern: assetPattern.optional(),
  }),
]);
const localeKey = z.string().regex(/^[a-z]{2}(?:-[A-Za-z0-9]{2,8})?$/);
const localizedEntrySchema = z.object({
  displayName: z.string().min(1).max(120).optional(),
  description: z.string().max(1000).optional(),
}).strict();
const entryI18nSchema = z.record(localeKey, localizedEntrySchema)
  .refine(value => Object.keys(value).length <= 16, { message: 'too_many_locales' });
const entrySchema = z.object({
  id: pluginId, package: packageName, displayName: z.string().min(1).max(120),
  description: z.string().max(1000), repo: httpsUrl, docs: httpsUrl.optional(),
  categories: z.array(z.string().regex(/^[a-z][a-z0-9-]{0,31}$/)).max(12),
  compatibility: z.object({ botmux: z.string().max(100) }),
  official: z.boolean().optional(),
  distribution: distributionSchema.optional(),
  i18n: entryI18nSchema.optional(),
});
export type PluginMarketLocalizedText = z.infer<typeof localizedEntrySchema>;
export type PluginMarketEntry = z.infer<typeof entrySchema>;
export type PluginInstallSourceType = 'npm' | 'github-release';
export interface PluginInstallPlan {
  nonce: string;
  id: string;
  packageName: string;
  version: string;
  integrity: string;
  sourceType?: PluginInstallSourceType;
  downloadUrl?: string;
  releaseRepo?: string;
  releaseTag?: string;
  releaseAsset?: string;
  expectedSha256?: string;
  expiresAt: number;
  expectedState: string | null;
  expectedRevision: string;
  authorityDigest?: string;
}
interface PendingPlan extends PluginInstallPlan { principal: string }
export interface MarketInstalledPlugin {
  id: string; packageName: string; version: string;
  source?: InstalledPluginSource;
  integrity?: string;
}
export interface GithubReleasePlanMetadata {
  version: string;
  integrity: string;
  downloadUrl: string;
  releaseTag: string;
  releaseRepo: string;
  releaseAsset: string;
  expectedSha256?: string;
}
export interface PluginMarketDependencies {
  fetchCatalog(): Promise<unknown>;
  metadata(packageName: string): Promise<{ version: string; integrity: string }>;
  resolveGithubRelease?(target: { repo: string; assetPattern?: string }): Promise<GithubReleasePlanMetadata>;
  installed(id: string): MarketInstalledPlugin | undefined;
  assertStopped(id: string): void;
  isEnabled(id: string): boolean;
  install(plan: PluginInstallPlan): Promise<void>;
  uninstall(guard: PluginMutationGuard): Promise<void>;
  now(): number;
  revision(): string;
}
export class PluginMarketError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}
export function normalizePluginMarket(value: unknown): PluginMarketEntry[] {
  const parsed = z.object({ schemaVersion: z.literal(1), plugins: z.array(entrySchema).max(500) }).safeParse(value);
  if (!parsed.success) throw new PluginMarketError(502, '插件目录格式无效');
  const seen = new Set<string>();
  for (const entry of parsed.data.plugins) {
    if (seen.has(entry.id)) throw new PluginMarketError(502, '插件目录包含重复 ID');
    seen.add(entry.id);
  }
  return parsed.data.plugins;
}

const NPM_VIEW_VERSION_KEY = 'version';
const NPM_VIEW_INTEGRITY_KEY = 'dist.integrity';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function npmViewMetadataError(): PluginMarketError {
  return new PluginMarketError(502, '无法核验软件包版本或完整性');
}

/**
 * 解析 `npm view <package> version dist.integrity --json` 的 stdout。
 *
 * npm 11 及更早把多个字段放在单个对象里（`{ version, 'dist.integrity' }`）；
 * npm 12 起改成只含一个元素的数组（`[{ version, 'dist.integrity' }]`）。
 * 数组长度必须恰好为 1：多元素意味着命令命中了多个版本，静默取第一个会错配
 * 版本与完整性。同时兼容 `dist.integrity` 的嵌套写法。JSON 非法、顶层为
 * null/基本类型、空数组/多元素数组、元素不是对象、或缺少非空 string 字段时
 * 一律抛出 502，由 prepare() 拒绝安装，绝不猜测或降级取值。
 */
export function parseNpmViewMetadata(stdout: string): { version: string; integrity: string } {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    throw npmViewMetadataError();
  }
  if (Array.isArray(value)) {
    if (value.length !== 1 || !isPlainRecord(value[0])) throw npmViewMetadataError();
    value = value[0];
  }
  if (!isPlainRecord(value)) throw npmViewMetadataError();

  const version = nonEmptyString(value[NPM_VIEW_VERSION_KEY]);
  let integrity: string | undefined;
  if (Object.prototype.hasOwnProperty.call(value, NPM_VIEW_INTEGRITY_KEY)) {
    // 显式请求的扁平键存在却不是非空字符串时，不回退到其他位置猜测。
    integrity = nonEmptyString(value[NPM_VIEW_INTEGRITY_KEY]);
  } else if (isPlainRecord(value.dist)) {
    integrity = nonEmptyString(value.dist.integrity);
  }
  if (!version || !integrity) throw npmViewMetadataError();
  return { version, integrity };
}

export function createPluginMarket(deps: PluginMarketDependencies) {
  let cache: { items: PluginMarketEntry[]; at: number } | undefined;
  let loading: Promise<{ items: PluginMarketEntry[]; stale: boolean; available: boolean }> | undefined;
  let busy = false;
  const plans = new Map<string, PendingPlan>();
  async function catalog(force = false) {
    if (!force && cache && deps.now() - cache.at < 300_000) {
      return { items: cache.items, stale: false, available: true };
    }
    if (loading) return loading;
    loading = (async () => {
      try {
        const items = normalizePluginMarket(await deps.fetchCatalog());
        cache = { items, at: deps.now() };
        return { items, stale: false, available: true };
      } catch {
        return { items: cache?.items ?? [], stale: true, available: !!cache };
      } finally {
        loading = undefined;
      }
    })();
    return loading;
  }
  function prune() {
    for (const [key, plan] of plans) if (plan.expiresAt <= deps.now()) plans.delete(key);
  }
  function assertPackageIdentity(id: string, name: string) {
    const current = deps.installed(id);
    if (current && current.packageName !== name) {
      throw new PluginMarketError(409, '此 ID 已被另一个已安装的软件包使用，不能覆盖');
    }
  }
  function stopped(id: string) {
    try { deps.assertStopped(id); }
    catch { throw new PluginMarketError(409, '请先停止插件后台服务，再更新或卸载'); }
  }
  type CurrentRelease = { currentVersion: string };
  function prepare(rawId: unknown, principal: string): Promise<PluginInstallPlan>;
  function prepare(rawId: unknown, principal: string, checkInstalled: true): Promise<PluginInstallPlan | CurrentRelease>;
  async function prepare(rawId: unknown, principal: string, checkInstalled = false): Promise<PluginInstallPlan | CurrentRelease> {
    if (!pluginId.safeParse(rawId).success) throw new PluginMarketError(400, '插件 ID 无效');
    const entry = (await catalog()).items.find(item => item.id === rawId);
    if (!entry) throw new PluginMarketError(404, '目录中找不到此插件');
    assertPackageIdentity(entry.id, entry.package);
    const expectedState = pluginRecordHash(deps.installed(entry.id));
    const expectedRevision = deps.revision();
    if (!checkInstalled && deps.installed(entry.id)) stopped(entry.id);

    let planFields: Omit<PendingPlan, 'nonce' | 'id' | 'packageName' | 'expiresAt' | 'principal' | 'expectedState' | 'expectedRevision'>;
    if (entry.distribution?.type === 'github-release') {
      if (!deps.resolveGithubRelease) {
        throw new PluginMarketError(502, '当前市场不支持 GitHub Release 安装源');
      }
      const release = await deps.resolveGithubRelease({
        repo: entry.distribution.repo,
        assetPattern: entry.distribution.assetPattern,
      });
      if (
        !version.safeParse(release.version).success
        || !SRI_SHA512_RE.test(release.integrity)
        || release.releaseRepo !== entry.distribution.repo
        || typeof release.releaseTag !== 'string' || !release.releaseTag.trim()
        || typeof release.releaseAsset !== 'string'
        || basename(release.releaseAsset) !== release.releaseAsset
        || !release.releaseAsset.endsWith('.tgz')
        || (release.expectedSha256 !== undefined && !SHA256_HEX_RE.test(release.expectedSha256))
      ) {
        throw new PluginMarketError(502, '无法核验 GitHub Release 版本或完整性');
      }
      let safeDownloadUrl: string;
      try {
        safeDownloadUrl = assertAllowedGithubReleaseUrl(release.downloadUrl).toString();
      } catch {
        throw new PluginMarketError(502, 'GitHub Release 下载地址不在允许的安全白名单内，已拒绝');
      }
      planFields = {
        version: release.version,
        integrity: release.integrity,
        sourceType: 'github-release',
        downloadUrl: safeDownloadUrl,
        releaseRepo: release.releaseRepo,
        releaseTag: release.releaseTag,
        releaseAsset: release.releaseAsset,
        ...(release.expectedSha256 ? { expectedSha256: release.expectedSha256.toLowerCase() } : {}),
      };
    } else {
      const metadata = await deps.metadata(entry.package);
      if (!version.safeParse(metadata.version).success || !SRI_SHA512_RE.test(metadata.integrity)) {
        throw new PluginMarketError(502, '无法核验软件包版本或完整性');
      }
      planFields = {
        version: metadata.version,
        integrity: metadata.integrity,
        sourceType: 'npm',
      };
    }
    if (checkInstalled) {
      const current = deps.installed(entry.id);
      if (!current || pluginRecordHash(current) !== expectedState || deps.revision() !== expectedRevision) {
        throw new PluginMarketError(409, '插件安装状态已变化，请重新检查更新');
      }
      const source = current.source;
      const sameArchive = planFields.sourceType === 'github-release'
        ? source?.type === 'github-release' && source.repo === planFields.releaseRepo
          && source.tag === planFields.releaseTag && source.asset === planFields.releaseAsset
          && source.integrity === planFields.integrity
        : source?.type === 'npm' && current.integrity === planFields.integrity;
      if (current.packageName === entry.package && current.version === planFields.version && sameArchive) {
        return { currentVersion: current.version };
      }
      stopped(entry.id);
    }
    prune();
    if (plans.size >= 100) throw new PluginMarketError(429, '待确认的安装过多，请稍后重试');
    const plan: PendingPlan = {
      nonce: randomUUID(), id: entry.id, packageName: entry.package,
      ...planFields,
      expiresAt: deps.now() + 300_000, principal,
      expectedState, expectedRevision,
    };
    plans.set(plan.nonce, plan);
    const { principal: _principal, ...publicPlan } = plan;
    return publicPlan;
  }
  async function install(nonce: unknown, confirm: unknown, principal: string, authorityDigest?: string) {
    prune();
    const plan = typeof nonce === 'string' ? plans.get(nonce) : undefined;
    if (!plan || plan.principal !== principal || confirm !== true) {
      throw new PluginMarketError(409, '安装确认已过期或无效，请重新选择');
    }
    if (busy) throw new PluginMarketError(409, '已有插件操作进行中');
    assertPackageIdentity(plan.id, plan.packageName);
    if (pluginRecordHash(deps.installed(plan.id)) !== plan.expectedState || deps.revision() !== plan.expectedRevision) {
      throw new PluginMarketError(409, '插件状态已变化，请重新确认安装');
    }
    stopped(plan.id);
    busy = true;
    plans.delete(plan.nonce);
    try {
      await deps.install({ ...plan, authorityDigest });
      const actual = deps.installed(plan.id);
      if (actual?.packageName !== plan.packageName || actual?.version !== plan.version) {
        throw new PluginMarketError(409, '安装结果未通过核对，请刷新已安装列表');
      }
      for (const [key, pending] of plans) if (pending.id === plan.id) plans.delete(key);
      return { id: actual.id, version: actual.version };
    } finally { busy = false; }
  }
  async function uninstall(value: unknown, authorityDigest?: string) {
    const parsed = z.object({
      id: pluginId, packageName, version, expectedState: z.string().regex(/^[a-f0-9]{64}$/), confirm: z.literal(true),
    }).safeParse(value);
    if (!parsed.success) throw new PluginMarketError(400, '卸载需要明确确认');
    if (busy) throw new PluginMarketError(409, '已有插件操作进行中');
    const current = deps.installed(parsed.data.id);
    if (!current || current.version !== parsed.data.version || current.packageName !== parsed.data.packageName
      || pluginRecordHash(current) !== parsed.data.expectedState) {
      throw new PluginMarketError(409, '插件版本已变化，请刷新后重新确认');
    }
    if (deps.isEnabled(current.id)) throw new PluginMarketError(409, '请先关闭插件的全部启用范围，再卸载');
    stopped(current.id);
    busy = true;
    try {
      await deps.uninstall({
        id: current.id, packageName: current.packageName, version: current.version,
        expectedState: parsed.data.expectedState, authorityDigest,
        expectedRevision: deps.revision(),
      });
      if (deps.installed(current.id)) throw new PluginMarketError(409, '卸载结果未通过核对，请刷新已安装列表');
      for (const [key, pending] of plans) if (pending.id === current.id) plans.delete(key);
    } finally { busy = false; }
  }
  return { catalog, prepare, install, uninstall };
}

const exec = promisify(execFile);
async function run(command: string, args: string[], timeout = 120_000) {
  return exec(command, args, {
    timeout, maxBuffer: 2 * 1024 * 1024, shell: false,
    env: { ...redactChildEnv(process.env), npm_config_audit: 'false', npm_config_fund: 'false', npm_config_registry: 'https://registry.npmjs.org/' },
  });
}
async function runCli(args: string[]) {
  const command = resolveCliSpawn(join(dirname(fileURLToPath(import.meta.url)), '../cli.js'), args);
  await run(command.command, command.args, 180_000);
}
export function verifyPluginArchive(bytes: Uint8Array, manifest: unknown, plan: PluginInstallPlan): void {
  const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  if (integrity !== plan.integrity) throw new PluginMarketError(409, '软件包完整性与确认版本不一致，已取消安装');
  if (plan.expectedSha256 && computeSha256Hex(bytes) !== plan.expectedSha256.toLowerCase()) {
    throw new PluginMarketError(409, '软件包完整性与确认版本不一致，已取消安装');
  }
  const pkg = parsePluginPackageManifest(manifest);
  if (pkg.name !== plan.packageName || pkg.version !== plan.version || pkg.botmux.id !== plan.id) {
    throw new PluginMarketError(409, '软件包声明与目录不一致，已取消安装');
  }
}

function mapGithubReleaseMarketError(error: unknown): PluginMarketError {
  if (error instanceof PluginMarketError) return error;
  if (!(error instanceof GithubReleaseError)) {
    return new PluginMarketError(502, '无法从 GitHub Release 获取插件元数据或安装包');
  }
  switch (error.code) {
    case 'rate_limited':
      return new PluginMarketError(429, 'GitHub API 请求频率受限，可配置 GITHUB_TOKEN 或登录 gh auth 后重试');
    case 'disallowed_url':
    case 'invalid_redirect':
    case 'too_many_redirects':
      return new PluginMarketError(502, 'GitHub Release 下载地址不在允许的安全白名单内，已拒绝');
    case 'asset_too_large':
      return new PluginMarketError(502, 'GitHub Release 插件包体积超出 50 MiB 上限，已拒绝');
    case 'integrity_asset_not_found':
    case 'invalid_integrity_file':
      return new PluginMarketError(502, 'GitHub Release 缺少有效的完整性校验文件 (.tgz.sha512)，已拒绝安装');
    case 'integrity_mismatch':
    case 'sha256_mismatch':
      return new PluginMarketError(409, '软件包完整性与确认版本不一致，已取消安装');
    case 'manifest_mismatch':
      return new PluginMarketError(409, '软件包声明与目录不一致，已取消安装');
    case 'timeout':
      return new PluginMarketError(504, '连接 GitHub Release 超时，请检查网络或代理设置后重试');
    case 'http_error':
      if (error.statusCode === 404) return new PluginMarketError(404, 'GitHub Release 中未找到此插件的正式发布版本');
      return new PluginMarketError(502, '无法从 GitHub Release 获取插件元数据或安装包');
    default:
      return new PluginMarketError(502, 'GitHub Release 缺少可核验的正式插件包');
  }
}

export interface HostPluginMarketOptions {
  githubRelease?: GithubReleaseClientOptions;
  runCli?: (args: string[]) => Promise<void>;
}

export function createHostPluginMarket(isEnabled: (id: string) => boolean, options: HostPluginMarketOptions = {}) {
  const execCli = options.runCli ?? runCli;
  return createPluginMarket({
    now: Date.now, revision: pluginRegistryRevision, installed: getInstalledPlugin, isEnabled,
    assertStopped: id => assertPluginServiceStopped(id, 'update'),
    async fetchCatalog() {
      const response = await fetch(CATALOG_URL, { signal: AbortSignal.timeout(8000), redirect: 'error' });
      if (!response.ok) throw new Error('catalog_unavailable');
      const text = await response.text();
      if (text.length > 500_000) throw new Error('catalog_too_large');
      return JSON.parse(text);
    },
    async metadata(name) {
      const { stdout } = await run('npm', ['view', name, 'version', 'dist.integrity', '--json', REGISTRY], 30_000);
      return parseNpmViewMetadata(stdout);
    },
    async resolveGithubRelease(target) {
      try {
        const resolved = await resolveGithubReleaseAsset(
          { repo: target.repo, assetPattern: target.assetPattern },
          options.githubRelease,
        );
        if (!resolved.version) {
          throw new PluginMarketError(502, '无法从 GitHub Release 核验语义化版本号');
        }
        return {
          version: resolved.version,
          integrity: resolved.integrity,
          downloadUrl: resolved.downloadUrl,
          releaseTag: resolved.tag,
          releaseRepo: resolved.repo,
          releaseAsset: resolved.asset,
          ...(resolved.expectedSha256 ? { expectedSha256: resolved.expectedSha256 } : {}),
        };
      } catch (error) {
        throw mapGithubReleaseMarketError(error);
      }
    },
    async install(plan) {
      const dir = await mkdtemp(join(tmpdir(), 'botmux-market-'));
      try {
        if (plan.sourceType === 'github-release') {
          if (!plan.downloadUrl || !plan.releaseRepo || !plan.releaseTag || !plan.releaseAsset) {
            throw new PluginMarketError(409, '安装计划缺少有效的 GitHub Release 下载信息');
          }
          let safeDownloadUrl: string;
          try {
            safeDownloadUrl = assertAllowedGithubReleaseUrl(plan.downloadUrl).toString();
          } catch (error) {
            throw mapGithubReleaseMarketError(error);
          }
          const filename = basename(plan.releaseAsset);
          if (filename !== plan.releaseAsset || !filename.endsWith('.tgz')) {
            throw new PluginMarketError(502, '下载的软件包格式无效');
          }
          const archive = join(dir, filename);
          try {
            await downloadGithubReleaseAssetToFile(safeDownloadUrl, archive, {
              ...options.githubRelease,
              expectedIntegrity: plan.integrity,
              expectedSha256: plan.expectedSha256,
            });
          } catch (error) {
            throw mapGithubReleaseMarketError(error);
          }
          const bytes = await readFile(archive);
          if (`sha512-${createHash('sha512').update(bytes).digest('base64')}` !== plan.integrity) {
            throw new PluginMarketError(409, '软件包完整性与确认版本不一致，已取消安装');
          }
          let manifest: unknown;
          try {
            manifest = readPackageManifestFromTgz(bytes);
          } catch {
            throw new PluginMarketError(409, '软件包声明无效，已取消安装');
          }
          verifyPluginArchive(bytes, manifest, plan);
          const current = getInstalledPlugin(plan.id);
          if (current && current.packageName !== plan.packageName) throw new PluginMarketError(409, '已安装软件包发生变化，已取消安装');
          const guard: PluginMutationGuard = {
            id: plan.id, packageName: plan.packageName, version: plan.version,
            expectedState: plan.expectedState, integrity: plan.integrity, authorityDigest: plan.authorityDigest,
            expectedRevision: plan.expectedRevision,
            source: {
              type: 'github-release',
              repo: plan.releaseRepo,
              tag: plan.releaseTag,
              asset: plan.releaseAsset,
            },
          };
          await execCli(['plugin', 'install-verified', `file:${archive}`, '--guard-json', JSON.stringify(guard)]);
          return;
        }
        const { stdout } = await run('npm', [
          'pack', `${plan.packageName}@${plan.version}`, '--ignore-scripts', '--json', '--pack-destination', dir, REGISTRY,
        ]);
        const archive = join(dir, parseNpmPackFilename(stdout, plan));
        if (dirname(archive) !== dir) throw invalidNpmPack();
        const stat = await lstat(archive).catch(() => undefined);
        if (!stat?.isFile()) throw invalidNpmPack();
        const bytes = await readFile(archive);
        if (`sha512-${createHash('sha512').update(bytes).digest('base64')}` !== plan.integrity) {
          throw new PluginMarketError(409, '软件包完整性与确认版本不一致，已取消安装');
        }
        const extracted = await run('tar', ['-xOf', archive, 'package/package.json'], 10_000);
        verifyPluginArchive(bytes, JSON.parse(extracted.stdout), plan);
        const current = getInstalledPlugin(plan.id);
        if (current && current.packageName !== plan.packageName) throw new PluginMarketError(409, '已安装软件包发生变化，已取消安装');
        const guard: PluginMutationGuard = {
          id: plan.id, packageName: plan.packageName, version: plan.version,
          expectedState: plan.expectedState, integrity: plan.integrity, authorityDigest: plan.authorityDigest,
          expectedRevision: plan.expectedRevision,
        };
        await execCli(['plugin', 'install-verified', `file:${archive}`, '--guard-json', JSON.stringify(guard)]);
      } finally { await rm(dir, { recursive: true, force: true }); }
    },
    async uninstall(guard) { await execCli(['plugin', 'uninstall-verified', guard.id, '--guard-json', JSON.stringify(guard)]); },
  });
}

function invalidNpmPack() {
  return new PluginMarketError(502, '下载的软件包格式无效');
}

function isPackMapRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPackRecord(value: unknown): value is Record<string, unknown> {
  return isPackMapRecord(value)
    && !['__proto__', 'constructor', 'prototype'].some(key => Object.hasOwn(value, key));
}

export function parseNpmPackFilename(
  stdout: string,
  plan: Pick<PluginInstallPlan, 'packageName' | 'version' | 'integrity'>,
): string {
  let result: unknown;
  try { result = JSON.parse(stdout); }
  catch { throw invalidNpmPack(); }

  // npm <= 11 returns an array; npm 12 keys the result by the full package name.
  let entry: unknown;
  if (Array.isArray(result) && result.length === 1) {
    entry = result[0];
  } else if (
    isPackMapRecord(result)
    && Object.keys(result).length === 1
    && Object.hasOwn(result, plan.packageName)
    // `constructor` and `prototype` are valid npm package names; only `__proto__`
    // is rejected by the package-name schema and has special prototype semantics.
    && plan.packageName !== '__proto__'
  ) {
    entry = result[plan.packageName];
  } else {
    throw invalidNpmPack();
  }

  if (!isPackRecord(entry)
    || (Object.hasOwn(entry, 'name') && entry.name !== plan.packageName)
    || (Object.hasOwn(entry, 'version') && entry.version !== plan.version)
    || (Object.hasOwn(entry, 'integrity') && entry.integrity !== plan.integrity)
    || !Object.hasOwn(entry, 'filename') || typeof entry.filename !== 'string'
    || !/^[A-Za-z0-9._@+-]+\.tgz$/.test(entry.filename)) {
    throw invalidNpmPack();
  }
  return entry.filename;
}
