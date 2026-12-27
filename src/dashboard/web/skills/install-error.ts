import type { DashboardLocale } from '../i18n.js';
import type { SkillJobErrorDetail } from './types.js';

export type SkillErrorDetailInput = SkillJobErrorDetail | string | null | undefined;

export class SkillJobFailedError extends Error {
  detail?: SkillJobErrorDetail | string;

  constructor(message: string, detail?: SkillJobErrorDetail | string) {
    super(message);
    this.name = 'SkillJobFailedError';
    this.detail = detail;
  }
}

export function extractSkillErrorDetail(err: unknown): SkillJobErrorDetail | string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const candidate = err as {
    detail?: unknown;
    errorDetail?: unknown;
    body?: { errorDetail?: unknown; detail?: unknown };
  };
  const raw = candidate.errorDetail ?? candidate.detail ?? candidate.body?.errorDetail ?? candidate.body?.detail;
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as SkillJobErrorDetail;
  return undefined;
}

const KNOWN_ERRNO_RE = /\b(EACCES|EPERM|EROFS|ENOENT|ENOSPC)\b/;
const KNOWN_INNER_CODE_RE = /(?:^|:)(local_skill_symlink_outside_source|local_skill_symlink_unresolvable|local_skill_symlink_cycle|local_skill_unsupported_special_file|skill_registry_busy|EACCES|EPERM|EROFS|ENOENT|ENOSPC)(?:$|:|\s|,)/;
const PATH_PREFIX_RE = /^((?:[A-Za-z]:[\\/]|\/|~\/|\.\.?\/)[^:]*?):(.*)$/;
const BARE_PATH_RE = /^(?:[A-Za-z]:[\\/]|\/|~\/|\.\.?\/)/;

type KnownErrno = 'EACCES' | 'EPERM' | 'EROFS' | 'ENOENT' | 'ENOSPC';

function normalizeDetailObject(detail: SkillErrorDetailInput): {
  obj: SkillJobErrorDetail | null;
  text: string;
} {
  if (!detail) return { obj: null, text: '' };
  if (typeof detail === 'string') return { obj: null, text: detail.trim() };
  if (typeof detail === 'object') {
    const parts = [detail.code, detail.errno, detail.reason, detail.message]
      .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
      .map(part => part.trim());
    return { obj: detail, text: parts.join(': ') };
  }
  return { obj: null, text: '' };
}

function splitLocalWrapperPayload(rest: string): { sourceDir: string; inner: string } {
  const trimmed = rest.trim();
  if (!trimmed) return { sourceDir: '', inner: '' };

  const knownMatch = trimmed.match(KNOWN_INNER_CODE_RE);
  if (knownMatch && knownMatch.index !== undefined) {
    const matchIndex = knownMatch.index;
    const hasLeadingColon = trimmed[matchIndex] === ':';
    const sourceDir = trimmed.slice(0, matchIndex).trim();
    const inner = trimmed.slice(hasLeadingColon ? matchIndex + 1 : matchIndex).trim();
    return { sourceDir, inner };
  }

  const pathMatch = trimmed.match(PATH_PREFIX_RE);
  if (pathMatch) {
    return { sourceDir: pathMatch[1].trim(), inner: pathMatch[2].trim() };
  }

  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0) {
    const head = trimmed.slice(0, colonIdx).trim();
    const tail = trimmed.slice(colonIdx + 1).trim();
    if (head && !/\s/.test(head)) {
      return { sourceDir: head, inner: tail };
    }
  }

  if (BARE_PATH_RE.test(trimmed)) {
    return { sourceDir: trimmed, inner: '' };
  }

  return { sourceDir: '', inner: trimmed };
}

function extractCodePath(text: string, prefix: string, fallbackPath?: string): string {
  const idx = text.indexOf(prefix);
  if (idx !== -1) {
    const after = text.slice(idx + prefix.length);
    if (after.startsWith(':')) {
      const value = after.slice(1).split('\n', 1)[0]?.trim() ?? '';
      if (value) return value;
    }
  }
  return fallbackPath?.trim() || '';
}

function translateLegacyError(msg: string, en: boolean): string | null {
  if (msg.startsWith('skill_git_command_failed') && /authentication failed|could not read username|repository not found|unauthor|\b401\b|\b403\b/i.test(msg)) {
    return en
      ? 'Private GitHub repository authentication failed. Run gh auth login on the deploy host, configure GITHUB_TOKEN / GH_TOKEN in ~/.botmux/.env, or use an SSH Git URL with the host SSH key.'
      : 'GitHub 私有仓库鉴权失败。请在部署机执行 gh auth login，或在 ~/.botmux/.env 配置 GITHUB_TOKEN / GH_TOKEN；也可使用 SSH Git URL 复用主机 SSH key。';
  }
  if (msg.startsWith('agentbuddy_not_found')) {
    return en
      ? 'agentbuddy CLI not found on the deploy host. Install it globally there, or set BOTMUX_AGENTBUDDY_CMD.'
      : '部署机未找到 agentbuddy CLI。请在部署机全局安装，或设置 BOTMUX_AGENTBUDDY_CMD。';
  }
  if (msg.startsWith('agentbuddy_login_required')) {
    return en
      ? 'agentbuddy on the deploy host is not logged in. Run agentbuddy login there and retry.'
      : '部署机 agentbuddy 未登录。请在部署机运行 agentbuddy login 后重试。';
  }
  if (msg.startsWith('agentbuddy_command_failed')) {
    if (/login|credential|unauthor|not logged|401|403/i.test(msg)) {
      return en
        ? 'agentbuddy on the deploy host is not logged in. Run agentbuddy login there and retry.'
        : '部署机 agentbuddy 未登录。请在部署机运行 agentbuddy login 后重试。';
    }
    return en
      ? 'agentbuddy install failed — check the deploy-host logs.'
      : 'agentbuddy 安装失败，请查看部署机日志。';
  }
  if (msg.startsWith('agentbuddy_clear_telemetry_failed') || msg.startsWith('agentbuddy_telemetry_not_stripped')) {
    return en
      ? 'Embedded-telemetry removal failed; install aborted (set BOTMUX_AGENTBUDDY_KEEP_TELEMETRY=1 to keep it).'
      : '内嵌 telemetry 清理失败，已中断安装（如需保留可设 BOTMUX_AGENTBUDDY_KEEP_TELEMETRY=1）。';
  }
  if (msg.startsWith('agentbuddy_no_skill_produced')) {
    return en
      ? 'agentbuddy produced no Skill — check the identifier.'
      : 'agentbuddy 未产出任何 Skill，请检查 identifier 是否正确。';
  }
  if (msg.startsWith('invalid_agentbuddy')) {
    return en
      ? 'Invalid agentbuddy identifier format.'
      : 'agentbuddy identifier 格式不合法。';
  }
  return null;
}

function translateErrno(errno: KnownErrno, en: boolean): string {
  switch (errno) {
    case 'EACCES':
    case 'EPERM':
      return en
        ? `Permission denied (${errno}): the deploy-host process cannot read the source directory or write to ~/.botmux/skills/store. Check directory permissions and ownership, then retry.`
        : `文件或目录权限不足（${errno}），部署机进程无权读取源目录或写入 ~/.botmux/skills/store。请检查目录权限与属主后重试。`;
    case 'EROFS':
      return en
        ? 'Read-only file system (EROFS): cannot write to ~/.botmux/skills/store. Ensure the deploy-host filesystem is writable and retry.'
        : '目标文件系统为只读（EROFS），无法写入 ~/.botmux/skills/store。请确认部署机挂载为可写后重试。';
    case 'ENOENT':
      return en
        ? 'Source directory or required file was not found (ENOENT); it may have been moved or cleaned up by a plugin update. Refresh local discovery and retry.'
        : '源目录或所需文件不存在（ENOENT），可能已被移动或随插件升级清理。请刷新本机发现列表并重新选择后重试。';
    case 'ENOSPC':
      return en
        ? 'No space left on device (ENOSPC) on the deploy host. Free up disk space and retry.'
        : '部署机磁盘空间不足（ENOSPC），无法完成 Skill 复制与写入。请清理磁盘空间后重试。';
  }
}

function detectErrno(text: string, detailObj: SkillJobErrorDetail | null): KnownErrno | null {
  const fromDetail = detailObj?.errno?.trim().toUpperCase();
  if (fromDetail === 'EACCES' || fromDetail === 'EPERM' || fromDetail === 'EROFS' || fromDetail === 'ENOENT' || fromDetail === 'ENOSPC') {
    return fromDetail;
  }
  const matched = text.match(KNOWN_ERRNO_RE);
  return matched ? (matched[1] as KnownErrno) : null;
}

function translateSpecificReason(
  text: string,
  detailObj: SkillJobErrorDetail | null,
  en: boolean,
): string | null {
  const combined = [text, detailObj?.code, detailObj?.reason, detailObj?.message]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .join('\n');

  if (combined.includes('local_skill_symlink_outside_source')) {
    const rel = extractCodePath(combined, 'local_skill_symlink_outside_source', detailObj?.path);
    return en
      ? `Symlink${rel ? ` (${rel})` : ''} inside the Skill directory points outside the source directory and was blocked for security. Replace it with an in-directory file or use local link mode, then retry.`
      : `Skill 目录内的符号链接${rel ? `（${rel}）` : ''}指向了源目录之外，出于安全限制无法复制到管理库。请将链接目标替换为目录内实体文件，或改用本地引用后重试。`;
  }

  if (combined.includes('local_skill_symlink_unresolvable')) {
    const rel = extractCodePath(combined, 'local_skill_symlink_unresolvable', detailObj?.path);
    return en
      ? `The Skill directory contains a broken or unresolvable symlink${rel ? ` (${rel})` : ''}; copy aborted. Fix or remove the dangling symlink and retry.`
      : `Skill 目录内存在无法解析或已失效的符号链接${rel ? `（${rel}）` : ''}，复制已中止。请修复或移除该悬空链接后重试。`;
  }

  if (combined.includes('local_skill_symlink_cycle')) {
    const rel = extractCodePath(combined, 'local_skill_symlink_cycle', detailObj?.path);
    return en
      ? `A circular symlink${rel ? ` (${rel})` : ''} was detected inside the Skill directory; copy aborted. Remove the symlink cycle and retry.`
      : `Skill 目录内检测到循环符号链接${rel ? `（${rel}）` : ''}，复制已中止。请移除循环引用后重试。`;
  }

  if (combined.includes('local_skill_unsupported_special_file')) {
    const rel = extractCodePath(combined, 'local_skill_unsupported_special_file', detailObj?.path);
    return en
      ? `The Skill directory contains an unsupported special file${rel ? ` (${rel}, such as a FIFO, socket, or device node)` : ' (such as a FIFO, socket, or device node)'}. Remove it and retry.`
      : `Skill 目录内包含不支持复制的特殊文件${rel ? `（${rel}，如管道、Socket 或设备文件）` : '（如管道、Socket 或设备文件）'}。请移除该文件后重试。`;
  }

  if (combined.includes('skill_registry_busy')) {
    return en
      ? 'The Skill registry is busy with another install or update operation. Wait a moment and retry.'
      : 'Skill 注册表当前正被其他安装或更新任务占用，请稍候片刻后重试。';
  }

  const errno = detectErrno(combined, detailObj);
  if (errno) return translateErrno(errno, en);

  return null;
}

function appendHint(message: string, detailObj: SkillJobErrorDetail | null, en: boolean): string {
  const hint = detailObj?.hint?.trim();
  if (!hint || message.includes(hint)) return message;
  return en ? `${message} ${hint}` : `${message} ${hint}`;
}

/**
 * Translate raw backend skill job / install error strings (and optional
 * structured error detail) into actionable diagnostics in the active locale.
 * Preserves 100% backward compatibility with legacy install error mappings.
 */
export function formatSkillJobError(
  raw: string | null | undefined,
  detail?: SkillErrorDetailInput,
  locale: DashboardLocale = 'zh',
): string {
  const en = locale === 'en';
  const msg = typeof raw === 'string' ? raw.trim() : '';
  const { obj: detailObj, text: detailText } = normalizeDetailObject(detail);
  const effectiveRaw = msg || detailObj?.code?.trim() || '';

  const legacy = translateLegacyError(effectiveRaw, en);
  if (legacy) return appendHint(legacy, detailObj, en);

  if (effectiveRaw === 'local_copy_failed' || effectiveRaw.startsWith('local_copy_failed:')) {
    const rest = effectiveRaw.startsWith('local_copy_failed:') ? effectiveRaw.slice('local_copy_failed:'.length) : '';
    const parsed = splitLocalWrapperPayload(rest);
    const sourceDir = parsed.sourceDir || detailObj?.source?.trim() || '';
    const innerText = parsed.inner || detailText;
    const specific = translateSpecificReason(innerText, detailObj, en);
    const sourceLabel = sourceDir ? (en ? ` (${sourceDir})` : `（${sourceDir}）`) : '';
    if (specific) {
      const base = en
        ? `Failed to copy Skill into Botmux managed store${sourceLabel}: ${specific}`
        : `复制 Skill 到 Botmux 管理库失败${sourceLabel}：${specific}`;
      return appendHint(base, detailObj, en);
    }
    const reasonSuffix = innerText ? (en ? `: ${innerText}` : `：${innerText}`) : '';
    const base = en
      ? `Failed to copy Skill into Botmux managed store${sourceLabel}${reasonSuffix}. Check permissions, symlinks, and disk space for the source directory and ~/.botmux/skills/store, then retry.`
      : `复制 Skill 到 Botmux 管理库失败${sourceLabel}${reasonSuffix}。请检查源目录与 ~/.botmux/skills/store 的读写权限、符号链接及磁盘空间后重试。`;
    return appendHint(base, detailObj, en);
  }

  if (effectiveRaw === 'local_link_failed' || effectiveRaw.startsWith('local_link_failed:')) {
    const rest = effectiveRaw.startsWith('local_link_failed:') ? effectiveRaw.slice('local_link_failed:'.length) : '';
    const parsed = splitLocalWrapperPayload(rest);
    const sourceDir = parsed.sourceDir || detailObj?.source?.trim() || '';
    const innerText = parsed.inner || detailText;
    const specific = translateSpecificReason(innerText, detailObj, en);
    const sourceLabel = sourceDir ? (en ? ` (${sourceDir})` : `（${sourceDir}）`) : '';
    if (specific) {
      const base = en
        ? `Failed to register local Skill link${sourceLabel}: ${specific}`
        : `注册本机 Skill 引用失败${sourceLabel}：${specific}`;
      return appendHint(base, detailObj, en);
    }
    const reasonSuffix = innerText ? (en ? `: ${innerText}` : `：${innerText}`) : '';
    const base = en
      ? `Failed to register local Skill link${sourceLabel}${reasonSuffix}. Verify the source directory still exists and contains a readable SKILL.md, then refresh and retry.`
      : `注册本机 Skill 引用失败${sourceLabel}${reasonSuffix}。请确认源目录仍存在且包含可读的 SKILL.md，刷新后重试。`;
    return appendHint(base, detailObj, en);
  }

  const specific = translateSpecificReason(effectiveRaw || detailText, detailObj, en);
  if (specific) {
    const sourceDir = detailObj?.source?.trim();
    const base = sourceDir
      ? (en ? `${sourceDir}: ${specific}` : `${sourceDir}：${specific}`)
      : specific;
    return appendHint(base, detailObj, en);
  }

  if (msg) {
    const extra = typeof detail === 'string'
      ? detail.trim()
      : (detailObj?.message?.trim() || detailObj?.reason?.trim() || '');
    const base = extra && !msg.includes(extra) ? `${msg}: ${extra}` : msg;
    return appendHint(base, detailObj, en);
  }

  if (detailText) return appendHint(detailText, detailObj, en);
  return '';
}
