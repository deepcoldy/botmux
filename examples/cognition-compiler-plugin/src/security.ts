import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
  type Stats,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
export const STRICT_GIT_SHA_RE = /^[0-9a-f]{7,40}$/;
export const SAFE_ID_RE = /^[A-Za-z0-9._:/-]{1,128}$/;
export const SAFE_FILENAME_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
export const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const CONTROL_CHAR_GLOBAL_RE = /[\x00-\x1f\x7f]/g;
const MULTILINE_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const MAX_TOKEN_FILE_BYTES = 4096;
const MAX_JSON_DEPTH = 64;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;

export class SecurityError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = 'SecurityError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function assertLoopbackBindHost(host: string): '127.0.0.1' {
  if (typeof host !== 'string' || host.trim() !== '127.0.0.1') {
    throw new SecurityError(
      'non_loopback_host',
      'Server must strictly bind to 127.0.0.1',
      400,
    );
  }
  return '127.0.0.1';
}

export function isAllowedLoopbackHostHeader(
  hostHeader: string | string[] | undefined,
  expectedPort?: number,
): boolean {
  if (typeof hostHeader !== 'string') return false;
  const trimmed = hostHeader.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || trimmed.includes('@') || trimmed.includes('/')) {
    return false;
  }
  const match = /^(127\.0\.0\.1|localhost)(?::([1-9]\d{0,4}))?$/i.exec(trimmed);
  if (!match) return false;
  if (match[2] !== undefined) {
    const port = Number(match[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
    if (expectedPort !== undefined && expectedPort > 0 && port !== expectedPort) return false;
  }
  return true;
}

export function isAllowedLoopbackOrigin(
  originHeader: string | string[] | undefined,
  expectedPort: number,
): boolean {
  if (originHeader === undefined) return true;
  if (typeof originHeader !== 'string') return false;
  const trimmed = originHeader.trim();
  if (!trimmed || trimmed === 'null' || CONTROL_CHAR_RE.test(trimmed)) return false;
  const allowed1 = `http://127.0.0.1:${expectedPort}`;
  const allowed2 = `http://localhost:${expectedPort}`;
  return trimmed === allowed1 || trimmed === allowed2;
}

export function timingSafeTokenEqual(a: string | undefined, b: string | undefined): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length === 0 || b.length === 0) {
    return false;
  }
  // Compare fixed-length SHA-256 digests so token length cannot leak via timing.
  const digestA = createHash('sha256').update(a, 'utf8').digest();
  const digestB = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(digestA, digestB);
}

export function extractBearerToken(authHeader: string | string[] | undefined): string | undefined {
  if (typeof authHeader !== 'string') return undefined;
  const match = /^Bearer\s+([^\s\x00-\x1f\x7f]{1,512})$/i.exec(authHeader.trim());
  return match ? match[1] : undefined;
}

export function readTokenFileStrict(filePath: string): string {
  if (typeof filePath !== 'string' || !filePath.trim() || CONTROL_CHAR_RE.test(filePath)) {
    throw new SecurityError('invalid_token_path', 'Token file path is invalid', 400);
  }
  const abs = resolve(filePath.trim());
  const flags =
    constants.O_RDONLY
    | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW)
    | (constants.O_NONBLOCK ?? 0);

  let fd: number | undefined;
  try {
    fd = openSync(abs, flags);
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new SecurityError('token_file_not_regular', 'Token path must be a regular file', 400);
    }
    if (process.platform !== 'win32') {
      if ((stat.mode & 0o077) !== 0) {
        throw new SecurityError(
          'token_file_permissions_too_open',
          'Token file must not be accessible by group or others (expected mode 0600)',
          400,
        );
      }
      if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
        throw new SecurityError(
          'token_file_owner_mismatch',
          'Token file must be owned by the current process user',
          400,
        );
      }
    }
    if (stat.size > MAX_TOKEN_FILE_BYTES) {
      throw new SecurityError('token_file_too_large', 'Token file exceeds maximum size', 400);
    }
    const buf = readBoundedFd(fd, MAX_TOKEN_FILE_BYTES);
    const token = buf.toString('utf8').trim();
    if (!token || /[\s\x00-\x1f\x7f]/.test(token)) {
      throw new SecurityError('token_file_empty_or_invalid', 'Token file contains empty or invalid token', 400);
    }
    return token;
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP') {
      throw new SecurityError('token_file_symlink', 'Token file must not be a symbolic link', 400);
    }
    if (code === 'ENOENT') {
      throw new SecurityError('token_file_missing', 'Token file does not exist', 400);
    }
    throw new SecurityError('token_file_read_error', 'Failed to read token file safely', 400);
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function readBoundedFd(fd: number, maxBytes: number): Buffer {
  const chunks: Buffer[] = [];
  let total = 0;
  const step = Math.min(65536, maxBytes + 1);
  const scratch = Buffer.allocUnsafe(step);
  while (true) {
    const remaining = maxBytes - total + 1;
    const toRead = Math.min(step, remaining);
    const n = readSync(fd, scratch, 0, toRead, null);
    if (n === 0) break;
    total += n;
    if (total > maxBytes) {
      throw new SecurityError('file_too_large', `File exceeds ${maxBytes} byte limit`, 413);
    }
    chunks.push(Buffer.from(scratch.subarray(0, n)));
  }
  return Buffer.concat(chunks, total);
}

export function readBoundedFileNoFollow(filePath: string, maxBytes: number): Buffer {
  if (typeof filePath !== 'string' || !filePath || CONTROL_CHAR_RE.test(filePath)) {
    throw new SecurityError('invalid_path', 'Invalid file path', 400);
  }
  const flags =
    constants.O_RDONLY
    | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW)
    | (constants.O_NONBLOCK ?? 0);
  let fd: number | undefined;
  try {
    fd = openSync(filePath, flags);
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new SecurityError('not_regular_file', 'Expected a regular file', 400);
    }
    if (stat.size > maxBytes) {
      throw new SecurityError('file_too_large', `File exceeds ${maxBytes} byte limit`, 413);
    }
    return readBoundedFd(fd, maxBytes);
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP') {
      throw new SecurityError('symlink_rejected', 'Symbolic links are not allowed', 403);
    }
    if (code === 'ENOENT') {
      throw new SecurityError('not_found', 'File not found', 404);
    }
    throw new SecurityError('read_failed', 'Failed to read file', 500);
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function assertNoForbiddenKeys(value: unknown, depth = 0): void {
  if (depth > MAX_JSON_DEPTH) {
    throw new SecurityError('json_too_deep', 'JSON nesting depth limit exceeded', 400);
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoForbiddenKeys(value[i], depth + 1);
    }
    return;
  }
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (FORBIDDEN_OBJECT_KEYS.has(key)) {
        throw new SecurityError('forbidden_json_key', `Forbidden property name: ${key}`, 400);
      }
      assertNoForbiddenKeys((value as Record<string, unknown>)[key], depth + 1);
    }
  }
}

export function safeJsonParse<T = unknown>(raw: string): T {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw, (key, value) => {
      if (FORBIDDEN_OBJECT_KEYS.has(key)) {
        throw new SecurityError('forbidden_json_key', `Forbidden property name: ${key}`, 400);
      }
      return value;
    });
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    throw new SecurityError('invalid_json', 'Malformed JSON payload', 400);
  }
  assertNoForbiddenKeys(parsed, 0);
  return parsed as T;
}

export function tryLstat(target: string): Stats | undefined {
  try {
    return lstatSync(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined;
    throw err;
  }
}

export function isPathInsideRoot(candidateAbs: string, canonicalRoot: string): boolean {
  const rel = relative(canonicalRoot, candidateAbs);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../')) return false;
  return !isAbsolute(rel);
}

export interface ResolveSafePathOptions {
  allowLeadingSlash?: boolean;
  allowRoot?: boolean;
  mustExist?: boolean;
  allowedDotfiles?: ReadonlySet<string>;
}

export function resolveSafePath(
  rootDir: string,
  relInput: string,
  opts: ResolveSafePathOptions = {},
): { absPath: string; relPath: string; canonicalRoot: string } {
  if (typeof relInput !== 'string' || CONTROL_CHAR_RE.test(relInput) || relInput.includes('\0')) {
    throw new SecurityError('invalid_path', 'Path contains invalid characters', 400);
  }
  if (relInput.includes('\\') || WINDOWS_DRIVE_RE.test(relInput)) {
    throw new SecurityError('invalid_path', 'Path must use forward-slash relative segments', 400);
  }

  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(resolve(rootDir));
  } catch {
    throw new SecurityError('root_not_found', 'Root directory does not exist', 404);
  }

  let normalizedInput = relInput;
  if (opts.allowLeadingSlash && normalizedInput.startsWith('/')) {
    normalizedInput = normalizedInput.slice(1);
  } else if (normalizedInput.startsWith('/')) {
    throw new SecurityError('invalid_path', 'Absolute path is not allowed', 400);
  }

  if (normalizedInput === '' || normalizedInput === '/') {
    if (opts.allowRoot) {
      return { absPath: canonicalRoot, relPath: '', canonicalRoot };
    }
    throw new SecurityError('invalid_path', 'Path must not be empty', 400);
  }

  const rawSegments = normalizedInput.split('/');
  const segments: string[] = [];
  for (const seg of rawSegments) {
    if (seg === '' || seg === '.') {
      throw new SecurityError('invalid_path', 'Path contains empty or dot segment', 400);
    }
    if (seg === '..') {
      throw new SecurityError('path_traversal', 'Path traversal segment is forbidden', 403);
    }
    if (seg.startsWith('.') && !opts.allowedDotfiles?.has(seg)) {
      throw new SecurityError('dotfile_forbidden', 'Access to dotfiles is forbidden', 403);
    }
    segments.push(seg);
  }

  const candidate = resolve(canonicalRoot, ...segments);
  if (!isPathInsideRoot(candidate, canonicalRoot)) {
    throw new SecurityError('path_traversal', 'Path escapes root directory', 403);
  }
  if (!opts.allowRoot && candidate === canonicalRoot) {
    throw new SecurityError('invalid_path', 'Path must reference an entry inside root', 400);
  }

  // Verify every existing segment is not a symlink and stays strictly inside canonicalRoot.
  let current = canonicalRoot;
  for (let i = 0; i < segments.length; i += 1) {
    current = join(current, segments[i]!);
    const st = tryLstat(current);
    if (!st) {
      if (opts.mustExist) {
        throw new SecurityError('not_found', 'Requested path does not exist', 404);
      }
      break;
    }
    if (st.isSymbolicLink()) {
      throw new SecurityError('symlink_rejected', 'Symbolic links are not allowed', 403);
    }
    let realCurrent: string;
    try {
      realCurrent = realpathSync(current);
    } catch {
      throw new SecurityError('not_found', 'Requested path cannot be resolved', 404);
    }
    if (!isPathInsideRoot(realCurrent, canonicalRoot)) {
      throw new SecurityError('symlink_escape', 'Path resolves outside root directory', 403);
    }
  }

  return {
    absPath: candidate,
    relPath: segments.join('/'),
    canonicalRoot,
  };
}

export function atomicWriteFile(
  targetPath: string,
  content: string | Buffer,
  mode = 0o600,
): void {
  const abs = resolve(targetPath);
  const parent = dirname(abs);
  mkdirSync(parent, { recursive: true, mode: 0o700 });

  const parentStat = tryLstat(parent);
  if (!parentStat || parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new SecurityError('unsafe_parent_dir', 'Parent directory is missing or unsafe', 400);
  }

  const existing = tryLstat(abs);
  if (existing && (existing.isSymbolicLink() || existing.isDirectory())) {
    throw new SecurityError('unsafe_target_file', 'Target file is a symlink or directory', 400);
  }

  const tmpPath = join(parent, `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  const flags =
    constants.O_CREAT
    | constants.O_EXCL
    | constants.O_WRONLY
    | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW);

  const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  const fd = openSync(tmpPath, flags, mode);
  try {
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    }
    fsyncSync(fd);
  } catch (err) {
    try { closeSync(fd); } catch { /* ignore */ }
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
  closeSync(fd);

  try {
    const preRename = tryLstat(abs);
    if (preRename && (preRename.isSymbolicLink() || preRename.isDirectory())) {
      throw new SecurityError('unsafe_target_file', 'Target file became unsafe before rename', 400);
    }
    renameSync(tmpPath, abs);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
}

export function appendLineDurable(targetPath: string, line: string, mode = 0o600): void {
  const abs = resolve(targetPath);
  const parent = dirname(abs);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const existing = tryLstat(abs);
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new SecurityError('unsafe_target_file', 'Append target is unsafe', 400);
  }
  const flags =
    constants.O_CREAT
    | constants.O_APPEND
    | constants.O_WRONLY
    | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW);
  const payload = Buffer.from(line.endsWith('\n') ? line : `${line}\n`, 'utf8');
  const fd = openSync(abs, flags, mode);
  try {
    let offset = 0;
    while (offset < payload.length) {
      offset += writeSync(fd, payload, offset, payload.length - offset);
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function validateGitSha(sha: unknown): string {
  if (typeof sha !== 'string' || !STRICT_GIT_SHA_RE.test(sha)) {
    throw new SecurityError('invalid_sha', 'Commit SHA must be 7-40 lowercase hex characters', 400);
  }
  return sha;
}

export function validateSafeId(id: unknown, field = 'id'): string {
  if (
    typeof id !== 'string'
    || !SAFE_ID_RE.test(id)
    || id.includes('..')
    || id === '.'
    || CONTROL_CHAR_RE.test(id)
  ) {
    throw new SecurityError(`invalid_${field}`, `Invalid ${field}`, 400);
  }
  return id;
}

export function validateSafeFilenameId(id: unknown, field = 'id'): string {
  if (
    typeof id !== 'string'
    || !SAFE_FILENAME_ID_RE.test(id)
    || id.includes('..')
    || id.startsWith('.')
    || CONTROL_CHAR_RE.test(id)
  ) {
    throw new SecurityError(`invalid_${field}`, `Invalid ${field}`, 400);
  }
  return id;
}

export function sanitizeSingleLine(value: unknown, maxLen = 512): string {
  if (typeof value !== 'string') return '';
  return value.replace(CONTROL_CHAR_GLOBAL_RE, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

export function sanitizeMultiline(value: unknown, maxLen = 65536): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\r\n?/g, '\n')
    .replace(MULTILINE_CONTROL_RE, '')
    .trim()
    .slice(0, maxLen);
}

export function countLines(text: string): number {
  if (text.length === 0) return 0;
  const normalized = text.endsWith('\n') ? text.slice(0, -1) : text;
  if (normalized.length === 0) return 1;
  return normalized.split(/\r?\n/).length;
}

export function truncateUtf8Bytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (maxBytes <= 0) return { text: '', truncated: text.length > 0 };
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true };
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => (item === undefined || typeof item === 'function' || typeof item === 'symbol' ? 'null' : canonicalJson(item)));
    return `[${items.join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const pairs: string[] = [];
  for (const key of keys) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) continue;
    const item = record[key];
    if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue;
    pairs.push(`${JSON.stringify(key)}:${canonicalJson(item)}`);
  }
  return `{${pairs.join(',')}}`;
}

export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

export function toSlug(raw: string, maxLen = 40): string {
  const ascii = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
    .replace(/-+$/g, '');
  if (ascii.length > 0) return ascii;
  return `u-${sha256Hex(raw).slice(0, 8)}`;
}

// Secret patterns aligned with src/core/wiki/linter.ts (Gate 4) plus extra credential forms.
const SECRET_REPLACE_RULES: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  {
    pattern: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g,
    replacement: '[REDACTED_PRIVATE_KEY]',
  },
  {
    pattern: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g,
    replacement: '[REDACTED_PRIVATE_KEY]',
  },
  {
    pattern: /(?<![A-Za-z0-9_-])sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
    replacement: '[REDACTED_API_KEY]',
  },
  {
    pattern: /(?<![A-Za-z0-9_])(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g,
    replacement: '[REDACTED_GH_TOKEN]',
  },
  {
    pattern: /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g,
    replacement: '[REDACTED_AWS_KEY]',
  },
  {
    pattern: /(?<![A-Za-z0-9])AKLT[A-Za-z0-9_-]{16,}\b/g,
    replacement: '[REDACTED_CLOUD_KEY]',
  },
  {
    pattern: /(?<![A-Za-z0-9-])xox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    replacement: '[REDACTED_SLACK_TOKEN]',
  },
  {
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/gi,
    replacement: 'Bearer [REDACTED]',
  },
  {
    pattern: /\b(postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|mssql|sqlserver|https?):\/\/([^\s:@/]*):([^\s@/]+)@([^\s/]+)/gi,
    replacement: '$1://[REDACTED]:[REDACTED]@$4',
  },
  {
    pattern: /\b(api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|app[_-]?secret|private[_-]?key|password|passwd|pwd|token|secret)(\s*[:=]\s*)(['"`])(?![\s*]*\3)[^'"`\r\n]{6,}\3/gi,
    replacement: '$1$2$3[REDACTED]$3',
  },
  {
    pattern: /\b(api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|app[_-]?secret|private[_-]?key|password|passwd|pwd|secret|token)(\s*[:=]\s*)(?!\s|[*]{2,}|<|\[|\{|your[_-]|example|placeholder|changeme|REDACTED)[A-Za-z0-9_./+=-]{12,}\b/gi,
    replacement: '$1$2[REDACTED]',
  },
  {
    pattern: /(https?:\/\/[^\s"'<>)]+[?&](?:X-Amz-Signature|X-Tos-Signature|X-Goog-Signature|Signature|token|viewToken|cardViewToken)=)[^&\s"'<>)]+/gi,
    replacement: '$1[REDACTED]',
  },
  {
    pattern: /\b(set-cookie|cookie)(\s*:\s*)[^\s;][^\r\n]{6,}/gi,
    replacement: '$1$2[REDACTED]',
  },
  {
    pattern: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: '[REDACTED_JWT]',
  },
];

// Matches raw Feishu / private IM IDs while preserving pseudonyms (u_, c_, app_, m_) and common words like on_error.
const RAW_IM_ID_RE = /(?<![A-Za-z0-9_])(oc|ou|om|omt|on|cli)_[A-Za-z0-9]{8,}\b/g;

const HOST_PATH_RES: readonly RegExp[] = [
  /\/Users\/[A-Za-z0-9._-]+(?:\/[^\s"'`<>),;]*)?/g,
  /\/home\/[A-Za-z0-9._-]+(?:\/[^\s"'`<>),;]*)?/g,
  /\/private\/var\/folders\/[^\s"'`<>),;]+/g,
  /\/root\/[^\s"'`<>),;]+/g,
  /[A-Za-z]:\\Users\\[A-Za-z0-9._-]+(?:\\[^\s"'`<>),;]*)?/g,
];

export function pseudonymizeImId(rawId: string, salt: string): string {
  const digest = createHmac('sha256', salt).update(rawId, 'utf8').digest('hex').slice(0, 12);
  if (rawId.startsWith('oc_')) return `c_${digest}`;
  if (rawId.startsWith('cli_')) return `app_${digest}`;
  if (rawId.startsWith('om_') || rawId.startsWith('omt_')) return `m_${digest}`;
  return `u_${digest}`;
}

export interface ScrubOptions {
  salt?: string;
  redactImIds?: boolean;
  stripHostPaths?: boolean;
  extraHostPaths?: readonly string[];
}

export function scrubText(input: string, opts: ScrubOptions = {}): string {
  if (!input) return '';
  let out = input;
  for (const rule of SECRET_REPLACE_RULES) {
    out = out.replace(rule.pattern, rule.replacement);
  }
  if (opts.redactImIds !== false) {
    const salt = opts.salt ?? 'cognition-compiler-default-redaction';
    out = out.replace(RAW_IM_ID_RE, (match) => pseudonymizeImId(match, salt));
  }
  if (opts.stripHostPaths) {
    const extras = opts.extraHostPaths ?? [];
    for (const hostPath of extras) {
      if (hostPath && hostPath.length >= 2) {
        out = out.split(hostPath).join('<workspace>');
      }
    }
    const home = homedir();
    if (home && home.length >= 2 && !extras.includes(home)) {
      out = out.split(home).join('<workspace>');
    }
    for (const re of HOST_PATH_RES) {
      out = out.replace(re, '<workspace>');
    }
  }
  return out;
}

export function scrubValue(value: unknown, opts: ScrubOptions = {}, depth = 0): unknown {
  if (depth > MAX_JSON_DEPTH) return '[TRUNCATED]';
  if (typeof value === 'string') return scrubText(value, opts);
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, opts, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_OBJECT_KEYS.has(k)) continue;
      if (opts.stripHostPaths && (k === 'transcriptPath' || k === 'workingDir' || k === 'cwd' || k === 'oncallTraceDir' || k === 'oncallTraceRoot')) {
        if (typeof v === 'string' && v.length > 0) {
          out[k] = '<workspace>';
          continue;
        }
      }
      const lowerKey = k.toLowerCase();
      if (
        lowerKey === 'authorization'
        || lowerKey === 'cookie'
        || lowerKey === 'set-cookie'
        || lowerKey.endsWith('secret')
        || lowerKey.endsWith('password')
        || lowerKey === 'apikey'
        || lowerKey === 'api_key'
        || lowerKey === 'accesstoken'
        || lowerKey === 'access_token'
      ) {
        out[k] = '[REDACTED]';
        continue;
      }
      out[k] = scrubValue(v, opts, depth + 1);
    }
    return out;
  }
  return value;
}

export function hasSecretOrRawImId(text: string, strictPrivacy = true): boolean {
  for (const rule of SECRET_REPLACE_RULES) {
    rule.pattern.lastIndex = 0;
    if (rule.pattern.test(text)) return true;
  }
  if (strictPrivacy) {
    RAW_IM_ID_RE.lastIndex = 0;
    if (RAW_IM_ID_RE.test(text)) return true;
  }
  return false;
}

export function neutralizeMarkdownLinks(text: string): string {
  // Prevent untrusted prose from forming relative markdown links that break lint Gate 3.
  return text.replace(/\]\s*\(/g, '] (');
}

export function loadOrCreateRedactionSalt(stateDir: string): string {
  const saltPath = join(resolve(stateDir), 'redaction-salt');
  const existing = tryLstat(saltPath);
  if (existing && existing.isFile() && !existing.isSymbolicLink()) {
    try {
      return readTokenFileStrict(saltPath);
    } catch {
      // Regenerate if unreadable/corrupt; prefer failing closed over weak salt.
    }
  }
  const salt = randomBytes(32).toString('hex');
  atomicWriteFile(saltPath, `${salt}\n`, 0o600);
  return salt;
}
