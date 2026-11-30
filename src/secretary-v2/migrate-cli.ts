/**
 * `botmux secretary migrate`：宿主机运维入口（SPEC r6 §3）。
 * 只覆盖旧个人秘书的 SQLite 任务库与 v1 看板；旧群秘书（群内 /secretary on）的
 * group-secretary*.json 不迁移、不读取，升级后需按 docs/secretary.md 重新开启。
 * - 默认干跑，输出计数、隔离清单与旧数据快照指纹。
 * - `--apply --fingerprint <干跑指纹>` 才发布；指纹对不上（旧数据在干跑后变过）或一条绑定都迁不过来时拒绝，
 *   避免先发布空总账、之后被已存在目录保护挡住补迁。
 * 旧绑定没有 ownerUnionId 时，用旧版从主人真实入站事件学到的映射（secretary-owner-unions-<appId>.json）补齐。
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runSecretaryV2Migration, type MigrationDryRunSummary } from './migrate.js';
import { SecretaryV2Error } from './types.js';

const APP_ID_RE = /^cli_[A-Za-z0-9]+$/;
const OPEN_ID_RE = /^ou_[A-Za-z0-9_-]+$/;
const UNION_ID_RE = /^on_[A-Za-z0-9_-]+$/;

/** 旧版主人 union 映射：只认格式合法的 `ou_ → on_` 条目，读不到或不合法一律返回 null（进隔离清单）。 */
export function legacyOwnerUnionResolver(dataDir: string): (secretaryAppId: string, ownerOpenId: string) => string | null {
  return (secretaryAppId, ownerOpenId) => {
    if (!APP_ID_RE.test(secretaryAppId) || !OPEN_ID_RE.test(ownerOpenId)) return null;
    const path = join(dataDir, `secretary-owner-unions-${secretaryAppId}.json`);
    if (!existsSync(path)) return null;
    try {
      const value = (JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>)[ownerOpenId];
      return typeof value === 'string' && UNION_ID_RE.test(value) ? value : null;
    } catch {
      return null;
    }
  };
}

export const SECRETARY_MIGRATE_USAGE = '用法：botmux secretary migrate [--dry-run] | --apply --fingerprint <干跑输出的 legacySnapshotFingerprint>';

export function runSecretaryV2MigrateCommand(dataDir: string, argv: string[]): { code: number; output: string } {
  let apply = false;
  let dryRunFlag = false;
  let fingerprint: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--apply') apply = true;
    else if (arg === '--dry-run') dryRunFlag = true;
    else if (arg === '--fingerprint') fingerprint = argv[++i];
    else if (arg.startsWith('--fingerprint=')) fingerprint = arg.slice('--fingerprint='.length);
    else return { code: 1, output: SECRETARY_MIGRATE_USAGE };
  }
  if (apply && dryRunFlag) return { code: 1, output: SECRETARY_MIGRATE_USAGE };
  const resolveUnionId = legacyOwnerUnionResolver(dataDir);
  const dry: MigrationDryRunSummary = runSecretaryV2Migration({ dataDir, dryRun: true, resolveUnionId });
  if (!apply) return { code: 0, output: JSON.stringify(dry, null, 2) };
  if (!fingerprint) return { code: 1, output: `--apply 必须带 --fingerprint；先干跑核对，再用干跑输出的 legacySnapshotFingerprint（当前 ${dry.legacySnapshotFingerprint}）` };
  if (fingerprint !== dry.legacySnapshotFingerprint) {
    return { code: 1, output: `旧数据快照指纹不一致：干跑核对的是 ${fingerprint}，现在是 ${dry.legacySnapshotFingerprint}。请重新干跑核对后再发布。` };
  }
  // 真正的指纹与非空核对在迁移内核里、针对本次实际发布的快照、在写盘前完成；上面的预检只为给出更早的提示。
  let applied: MigrationDryRunSummary;
  try {
    applied = runSecretaryV2Migration({ dataDir, dryRun: false, resolveUnionId, expectedFingerprint: fingerprint, requireNonEmpty: true });
  } catch (error) {
    if (error instanceof SecretaryV2Error && error.code === 'secretary_migration_fingerprint_mismatch') {
      return { code: 1, output: `旧数据在核对后发生变化（现在是 ${String(error.detail?.actual ?? '?')}），未发布任何内容；请重新干跑核对。` };
    }
    if (error instanceof SecretaryV2Error && error.code === 'secretary_migration_empty') {
      return { code: 1, output: '没有一条可迁移的绑定，拒绝发布空总账；请先处理隔离清单。未发布任何内容。' };
    }
    throw error;
  }
  if (applied.skippedExisting) {
    return { code: 0, output: `同一旧数据快照已发布过（${applied.publishedDir ?? 'secretary-v2'}），本次未改动。` };
  }
  return { code: 0, output: JSON.stringify(applied, null, 2) };
}
