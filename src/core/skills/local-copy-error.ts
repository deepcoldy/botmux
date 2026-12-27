import { basename, isAbsolute, relative } from 'node:path';

export type LocalCopyStage = 'prepare' | 'copy' | 'validate' | 'commit' | 'rollback';

export type LocalCopyErrorCode =
  | 'local_skill_source_overlaps_store_target'
  | 'local_skill_symlink_outside_source'
  | 'local_skill_symlink_unresolvable'
  | 'local_skill_symlink_cycle'
  | 'local_skill_unsupported_special_file'
  | 'local_skill_identity_changed'
  | 'local_skill_missing_manifest'
  | 'local_skill_entrypoint_outside_root'
  | 'local_skill_entrypoint_not_file'
  | 'local_skill_invalid_name'
  | 'local_copy_permission_denied'
  | 'local_copy_not_found'
  | 'local_copy_no_space'
  | 'local_copy_too_many_open_files'
  | 'local_copy_io_error'
  | 'local_copy_commit_failed'
  | 'local_copy_rollback_failed';

export interface LocalCopyDiagnostic {
  code: LocalCopyErrorCode;
  stage: LocalCopyStage;
  sourceLabel?: string;
  relativePath?: string;
  errno?: string;
  detail?: string;
}

export interface LocalCopyErrorOptions extends LocalCopyDiagnostic {
  cause?: unknown;
  rollbackErrors?: readonly unknown[];
}

export interface WrapLocalCopyErrorOptions {
  stage: LocalCopyStage;
  sourceLabel?: string;
  relativePath?: string;
  redactRoots?: readonly string[];
}

const PERMISSION_ERRNOS = new Set(['EACCES', 'EPERM', 'EROFS']);
const NOT_FOUND_ERRNOS = new Set(['ENOENT', 'ENOTDIR']);
const NO_SPACE_ERRNOS = new Set(['ENOSPC', 'EDQUOT']);
const TOO_MANY_FILES_ERRNOS = new Set(['EMFILE', 'ENFILE']);

const MAX_DETAIL_LENGTH = 240;

/** Derive a safe, basename-only label for a local Skill source so host paths
 *  never appear in error messages or structured diagnostics. */
export function sanitizeLocalCopySourceLabel(sourcePathOrName: string | undefined): string | undefined {
  if (!sourcePathOrName) return undefined;
  const trimmed = sourcePathOrName.trim().replace(/[\\/]+$/, '');
  if (!trimmed) return undefined;
  const label = basename(trimmed.replace(/\\/g, '/'));
  if (!label || label === '.' || label === '..' || label === '/') return undefined;
  return label;
}

/** Normalize a path relative to `rootDir` into a POSIX relative path.
 *  Returns `undefined` if the path escapes `rootDir` or remains absolute. */
export function sanitizeLocalCopyRelativePath(
  rootDir: string | undefined,
  targetPath: string | undefined,
): string | undefined {
  if (!targetPath) return undefined;
  const trimmed = targetPath.trim();
  if (!trimmed) return undefined;
  let rel: string;
  if (rootDir) {
    rel = relative(rootDir, trimmed);
  } else {
    if (isAbsolute(trimmed) || /^[a-zA-Z]:[\\/]/.test(trimmed)) return undefined;
    rel = trimmed;
  }
  const posix = rel.replace(/\\/g, '/').replace(/^\.\/+/, '');
  if (!posix || posix === '.') return '.';
  if (posix === '..' || posix.startsWith('../') || posix.startsWith('/') || /^[a-zA-Z]:\//.test(posix)) {
    return undefined;
  }
  return posix;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Strip known root prefixes and any remaining POSIX/Windows absolute paths
 *  from free-form error text before surfacing it to callers or UI. */
export function redactLocalCopyText(
  text: string,
  redactRoots: readonly string[] = [],
): string {
  let out = text;
  const roots = [...new Set(redactRoots.map(r => r.trim().replace(/[\\/]+$/, '')).filter(Boolean))]
    .sort((a, b) => b.length - a.length);
  for (const root of roots) {
    const pattern = new RegExp(`${escapeRegExp(root)}(?:[\\\\/][^'"\`,;:\\r\\n)\\]]*)?`, 'g');
    out = out.replace(pattern, '<path>');
  }
  // Quoted POSIX paths (may contain spaces)
  out = out.replace(/'\/[^'\r\n]+'/g, "'<path>'");
  out = out.replace(/"\/[^"\r\n]+"/g, '"<path>"');
  out = out.replace(/`\/[^`\r\n]+`/g, '`<path>`');
  // Quoted Windows paths (may contain spaces)
  out = out.replace(/'[a-zA-Z]:[\\/][^'\r\n]+'/g, "'<path>'");
  out = out.replace(/"[a-zA-Z]:[\\/][^"\r\n]+"/g, '"<path>"');
  out = out.replace(/`[a-zA-Z]:[\\/][^`\r\n]+`/g, '`<path>`');
  // Bare POSIX absolute paths
  out = out.replace(/(^|[\s:=(\[,])\/(?:[^\s'",;:)\]]+\/)*[^\s'",;:)\]]+/g, '$1<path>');
  // Bare Windows absolute paths
  out = out.replace(/(^|[\s:=(\[,])[a-zA-Z]:[\\/][^\s'",;:)\]]+/g, '$1<path>');
  out = out.replace(/\s+/g, ' ').trim();
  if (out.length > MAX_DETAIL_LENGTH) {
    out = `${out.slice(0, MAX_DETAIL_LENGTH - 3)}...`;
  }
  return out;
}

export function extractErrno(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string' && /^E[A-Z0-9_]{2,}$/.test(code)) return code;
  const cause = (err as { cause?: unknown }).cause;
  if (cause && cause !== err) return extractErrno(cause);
  return undefined;
}

export function classifyLocalCopyErrno(errno: string): LocalCopyErrorCode {
  if (PERMISSION_ERRNOS.has(errno)) return 'local_copy_permission_denied';
  if (NOT_FOUND_ERRNOS.has(errno)) return 'local_copy_not_found';
  if (NO_SPACE_ERRNOS.has(errno)) return 'local_copy_no_space';
  if (TOO_MANY_FILES_ERRNOS.has(errno)) return 'local_copy_too_many_open_files';
  return 'local_copy_io_error';
}

function classifyKnownMessage(
  rawMessage: string,
  stage: LocalCopyStage,
  redactRoots: readonly string[],
): { code: LocalCopyErrorCode; relativePath?: string; detail?: string } | undefined {
  if (rawMessage === 'local_skill_source_overlaps_store_target') {
    return { code: 'local_skill_source_overlaps_store_target' };
  }
  if (rawMessage === 'missing_skill_md') {
    return { code: 'local_skill_missing_manifest', detail: 'missing_skill_md' };
  }
  if (rawMessage === 'skill_entrypoint_outside_root') {
    return { code: 'local_skill_entrypoint_outside_root' };
  }
  if (rawMessage === 'skill_entrypoint_not_file') {
    return { code: 'local_skill_entrypoint_not_file' };
  }
  if (rawMessage.startsWith('invalid_skill_name:')) {
    const rawName = rawMessage.slice('invalid_skill_name:'.length);
    return {
      code: 'local_skill_invalid_name',
      detail: redactLocalCopyText(rawName, redactRoots) || undefined,
    };
  }
  const relPrefixedCodes: readonly LocalCopyErrorCode[] = [
    'local_skill_symlink_outside_source',
    'local_skill_symlink_unresolvable',
    'local_skill_symlink_cycle',
    'local_skill_unsupported_special_file',
  ];
  for (const code of relPrefixedCodes) {
    if (rawMessage === code) return { code };
    if (rawMessage.startsWith(`${code}:`)) {
      const rel = sanitizeLocalCopyRelativePath(undefined, rawMessage.slice(code.length + 1));
      return { code, ...(rel ? { relativePath: rel } : {}) };
    }
  }
  if (rawMessage.startsWith('local_skill_identity_changed:')) {
    return {
      code: 'local_skill_identity_changed',
      detail: redactLocalCopyText(rawMessage.slice('local_skill_identity_changed:'.length), redactRoots) || undefined,
    };
  }
  if (stage === 'rollback' || rawMessage === 'local_copy_rollback_failed') {
    return { code: 'local_copy_rollback_failed' };
  }
  return undefined;
}

function isStandardNodeFsErrorMessage(message: string, errno: string): boolean {
  return message.startsWith(`${errno}:`);
}

export function formatLocalCopyErrorMessage(diag: LocalCopyDiagnostic): string {
  const parts: string[] = ['local_copy_failed'];
  if (diag.sourceLabel) parts.push(diag.sourceLabel);
  parts.push(diag.stage);
  parts.push(diag.code);
  if (diag.errno) parts.push(diag.errno);
  if (diag.relativePath) parts.push(diag.relativePath);
  if (diag.detail && diag.detail !== diag.code && diag.detail !== diag.errno) {
    parts.push(diag.detail);
  }
  return parts.join(':');
}

export class LocalCopyError extends Error {
  readonly code: LocalCopyErrorCode;
  readonly stage: LocalCopyStage;
  readonly sourceLabel?: string;
  readonly relativePath?: string;
  readonly errno?: string;
  readonly detail?: string;
  readonly rollbackErrors?: readonly unknown[];

  constructor(options: LocalCopyErrorOptions) {
    const sourceLabel = sanitizeLocalCopySourceLabel(options.sourceLabel);
    const relativePath = options.relativePath
      ? sanitizeLocalCopyRelativePath(undefined, options.relativePath)
      : undefined;
    const detail = options.detail
      ? redactLocalCopyText(options.detail) || undefined
      : undefined;
    const diag: LocalCopyDiagnostic = {
      code: options.code,
      stage: options.stage,
      ...(sourceLabel ? { sourceLabel } : {}),
      ...(relativePath ? { relativePath } : {}),
      ...(options.errno ? { errno: options.errno } : {}),
      ...(detail ? { detail } : {}),
    };
    super(
      formatLocalCopyErrorMessage(diag),
      options.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = 'LocalCopyError';
    this.code = diag.code;
    this.stage = diag.stage;
    if (diag.sourceLabel) this.sourceLabel = diag.sourceLabel;
    if (diag.relativePath) this.relativePath = diag.relativePath;
    if (diag.errno) this.errno = diag.errno;
    if (diag.detail) this.detail = diag.detail;
    if (options.rollbackErrors) this.rollbackErrors = options.rollbackErrors;
  }

  toDiagnostic(): LocalCopyDiagnostic {
    return {
      code: this.code,
      stage: this.stage,
      ...(this.sourceLabel ? { sourceLabel: this.sourceLabel } : {}),
      ...(this.relativePath ? { relativePath: this.relativePath } : {}),
      ...(this.errno ? { errno: this.errno } : {}),
      ...(this.detail ? { detail: this.detail } : {}),
    };
  }
}

export function isLocalCopyError(err: unknown): err is LocalCopyError {
  return err instanceof LocalCopyError;
}

export function isLocalCopyRollbackError(err: unknown): err is LocalCopyError {
  return err instanceof LocalCopyError && err.stage === 'rollback';
}

export function wrapLocalCopyError(err: unknown, options: WrapLocalCopyErrorOptions): LocalCopyError {
  const sourceLabel = sanitizeLocalCopySourceLabel(options.sourceLabel);
  if (err instanceof LocalCopyError) {
    const nextSourceLabel = err.sourceLabel ?? sourceLabel;
    const nextRelativePath = err.relativePath ?? options.relativePath;
    if (nextSourceLabel === err.sourceLabel && nextRelativePath === err.relativePath) {
      return err;
    }
    return new LocalCopyError({
      code: err.code,
      stage: err.stage,
      sourceLabel: nextSourceLabel,
      relativePath: nextRelativePath,
      errno: err.errno,
      detail: err.detail,
      cause: err.cause ?? err,
      rollbackErrors: err.rollbackErrors,
    });
  }

  const redactRoots = options.redactRoots ?? [];
  const rawMessage = err instanceof Error ? err.message : String(err);
  const errno = extractErrno(err);
  const known = classifyKnownMessage(rawMessage, options.stage, redactRoots);

  if (known) {
    return new LocalCopyError({
      code: known.code,
      stage: options.stage,
      sourceLabel,
      relativePath: options.relativePath ?? known.relativePath,
      errno,
      detail: known.detail,
      cause: err,
    });
  }

  if (errno) {
    const code = classifyLocalCopyErrno(errno);
    const detail = isStandardNodeFsErrorMessage(rawMessage, errno)
      ? undefined
      : redactLocalCopyText(rawMessage, redactRoots) || undefined;
    return new LocalCopyError({
      code,
      stage: options.stage,
      sourceLabel,
      relativePath: options.relativePath,
      errno,
      detail,
      cause: err,
    });
  }

  const code: LocalCopyErrorCode = options.stage === 'commit'
    ? 'local_copy_commit_failed'
    : options.stage === 'rollback'
      ? 'local_copy_rollback_failed'
      : 'local_copy_io_error';
  const detail = redactLocalCopyText(rawMessage, redactRoots) || undefined;

  return new LocalCopyError({
    code,
    stage: options.stage,
    sourceLabel,
    relativePath: options.relativePath,
    detail,
    cause: err,
  });
}

export function createLocalCopyRollbackError(
  primaryError: unknown,
  rollbackErrors: readonly unknown[],
  options: { sourceLabel?: string; redactRoots?: readonly string[] } = {},
): LocalCopyError {
  const redactRoots = options.redactRoots ?? [];
  const rawPrimary = primaryError instanceof Error ? primaryError.message : String(primaryError);
  const primaryErrno = extractErrno(primaryError);
  const detail = primaryError instanceof LocalCopyError
    ? primaryError.detail ?? primaryError.code
    : primaryErrno && isStandardNodeFsErrorMessage(rawPrimary, primaryErrno)
      ? undefined
      : redactLocalCopyText(rawPrimary, redactRoots) || undefined;
  return new LocalCopyError({
    code: 'local_copy_rollback_failed',
    stage: 'rollback',
    sourceLabel: options.sourceLabel,
    errno: primaryErrno,
    detail,
    cause: primaryError,
    rollbackErrors,
  });
}
