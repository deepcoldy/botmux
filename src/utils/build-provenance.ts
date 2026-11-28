import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeRuntimeBuildId, resolveRuntimeBuildIdentity, type RuntimeBuildEntry } from './runtime-build-id.js';

export const BUILD_PROVENANCE_FILE = '.build-provenance.json';

// Substituted by Bun.build for the compiled binary; absent under Node/source runs.
declare const __BOTMUX_BUILD_PROVENANCE__: string | undefined;

/**
 * 构建来源：dist 由哪个提交、哪份 src 编译出来。
 *
 * 编译版二进制是从磁盘上现成的 dist/ 打包的（不跑 tsc）。dist 落后于 src 时，
 * 版本号照样能注入、smoke 照样绿，但里面是旧代码——这里记下 dist 编译时的
 * src 指纹，打包时与当前 src 比对，并把结果烧进二进制供部署端核对。
 */
export interface BuildProvenance {
  /** git HEAD at `bun run build` time; null outside a git checkout. */
  commit: string | null;
  /** Whether src/ had uncommitted changes at build time; null when unknown. */
  dirty: boolean | null;
  /** sha256 over src/**\/*.ts content at build time. */
  sourceId: string;
  /** sha256 over every file the build left in dist/ (except this record): what gets bundled. */
  distId: string;
}

const HEX40 = /^[a-f0-9]{40}$/;
const HEX64 = /^[a-f0-9]{64}$/;

export function parseBuildProvenance(raw: unknown): BuildProvenance | undefined {
  let value = raw;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return undefined; }
  }
  if (!value || typeof value !== 'object') return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.sourceId !== 'string' || !HEX64.test(v.sourceId)) return undefined;
  if (v.commit !== null && !(typeof v.commit === 'string' && HEX40.test(v.commit))) return undefined;
  if (v.dirty !== null && typeof v.dirty !== 'boolean') return undefined;
  if (typeof v.distId !== 'string' || !HEX64.test(v.distId)) return undefined;
  return { commit: v.commit as string | null, dirty: v.dirty as boolean | null, sourceId: v.sourceId, distId: v.distId };
}

/** Fingerprint of the TypeScript sources under `sourceRoot`, or undefined. */
export function sourceFingerprint(sourceRoot: string): string | undefined {
  const identity = resolveRuntimeBuildIdentity({ artifactPath: join(sourceRoot, '.no-artifact'), sourceRoot });
  return identity.status === 'known' ? identity.id : undefined;
}

/**
 * dist 下全部文件（provenance 记录本身除外）的内容指纹。打包读的是 dist，单换一份 .js、
 * 或换 dashboard 静态资源，都必须让它变。
 */
export function distFingerprint(distRoot: string): string | undefined {
  if (!existsSync(distRoot)) return undefined;
  const entries: RuntimeBuildEntry[] = [];
  const visit = (directory: string): void => {
    for (const item of readdirSync(directory, { withFileTypes: true })) {
      const absolute = join(directory, item.name);
      const rel = relative(distRoot, absolute).split(sep).join('/');
      if (item.isDirectory()) visit(absolute);
      else if (rel !== BUILD_PROVENANCE_FILE) entries.push({ path: rel, content: readFileSync(absolute) });
    }
  };
  visit(distRoot);
  return entries.length > 0 ? computeRuntimeBuildId(entries) : undefined;
}

export type DistFreshness =
  | { ok: true; provenance: BuildProvenance }
  | {
    ok: false;
    reason: 'provenance_missing' | 'source_changed' | 'source_unavailable' | 'dist_changed' | 'commit_changed' | 'dirty_tree';
    detail: string;
  };

/**
 * 打包前核对 dist 是否由当前 src、当前提交编译且构建后未被改动；任何一项对不上都拒绝，绝不静默打旧产物。
 * 脏树只能显式 allowDirty 放行（CI 的临时 checkout 自动放行），产物照实自报 dirty。
 */
export function checkDistFreshness(
  recorded: unknown,
  currentSourceId: string | undefined,
  options: { currentDistId: string | undefined; currentCommit: string | null; allowDirty: boolean },
): DistFreshness {
  const provenance = parseBuildProvenance(recorded);
  if (!provenance) {
    return { ok: false, reason: 'provenance_missing', detail: 'dist 缺少有效的构建来源记录，请先 bun run build' };
  }
  if (!currentSourceId) {
    return { ok: false, reason: 'source_unavailable', detail: '读不到当前 src，无法确认 dist 新鲜度' };
  }
  if (provenance.sourceId !== currentSourceId) {
    return {
      ok: false,
      reason: 'source_changed',
      detail: `dist 编译自 src ${provenance.sourceId.slice(0, 12)}，当前 src 为 ${currentSourceId.slice(0, 12)}；请先 bun run build`,
    };
  }
  if (provenance.distId !== options.currentDistId) {
    return {
      ok: false,
      reason: 'dist_changed',
      detail: 'dist 在构建完成后被改动或混入了其它产物；请先 bun run build',
    };
  }
  if (provenance.commit !== options.currentCommit) {
    return {
      ok: false,
      reason: 'commit_changed',
      detail: `dist 构建于提交 ${provenance.commit ?? '(无 git)'}，当前 HEAD 为 ${options.currentCommit ?? '(无 git)'}；请先 bun run build`,
    };
  }
  // 无 git 的构建（发版容器只拷源码不带 .git）记为 dirty=null 照常打包，二进制如实自报 null；
  // 部署门禁只接受 dirty=false，所以这类包进不了线上。
  if (provenance.dirty === true && !options.allowDirty) {
    return {
      ok: false,
      reason: 'dirty_tree',
      detail: 'dist 编译时工作区有未提交改动；先提交再 bun run build，或显式 --allow-dirty（产物自报 dirty=true，不得部署）',
    };
  }
  return { ok: true, provenance };
}

let cached: BuildProvenance | null | undefined;

/** Provenance of the running build: embedded in the binary, else dist/.build-provenance.json. */
export function runningBuildProvenance(): BuildProvenance | null {
  if (cached !== undefined) return cached;
  if (typeof __BOTMUX_BUILD_PROVENANCE__ === 'string') {
    cached = parseBuildProvenance(__BOTMUX_BUILD_PROVENANCE__) ?? null;
    return cached;
  }
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  // Keep the '.build-provenance.json' literal inline so audit-embedded-assets.mjs tracks this reader via READER_EXEMPTIONS.
  const file = join(projectRoot, 'dist', '.build-provenance.json');
  try {
    cached = existsSync(file) ? parseBuildProvenance(readFileSync(file, 'utf8')) ?? null : null;
  } catch {
    cached = null;
  }
  return cached;
}
