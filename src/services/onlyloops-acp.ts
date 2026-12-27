/** Persistent ACP v1 stdio transport for OnlyLoops, preserving exact native session IDs and warm MCP connections across turns. */
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
  type Stats,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';
import { attachmentsRoot, hostAttachmentsRoot } from '../core/attachment-path.js';
import { spawnOwnedModelProcess } from './constrained-invocation/native-process.js';
import { applySessionOwnerEnv } from '../utils/child-env.js';
import { ONLYLOOPS_REASONING_EFFORTS, type CodexReasoningEffort } from './codex-reasoning-effort.js';
import {
  hasOnlyLoopsSystemPromptReceipt,
  recordOnlyLoopsSystemPromptReceipt,
} from './onlyloops-system-prompt-receipt.js';

type JsonObject = Record<string, unknown>;

export interface OnlyLoopsUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
}

export interface OnlyLoopsAcpImageBlock {
  type: 'image';
  data: string;
  mimeType: string;
  uri?: string;
}

export type OnlyLoopsAcpPromptBlock =
  | { type: 'text'; text: string }
  | OnlyLoopsAcpImageBlock;

export interface ExtractedAttachmentImage {
  path: string;
  mimeType?: string;
}

export interface LoadedOnlyLoopsImagesResult {
  images: OnlyLoopsAcpImageBlock[];
  skipped: Array<{ path: string; reason: string }>;
}

export interface OnlyLoopsAcpController {
  /** Attempt to steer the active ACP prompt via `session/steer`. Returns true only when accepted by the running turn. */
  steer(content: string, images?: readonly OnlyLoopsAcpImageBlock[]): Promise<boolean>;
}

export interface OnlyLoopsAcpMcpNameValue {
  name: string;
  value: string;
}

export type OnlyLoopsAcpMcpServer =
  | {
      name: string;
      command: string;
      args: string[];
      env: OnlyLoopsAcpMcpNameValue[];
    }
  | {
      name: string;
      type: 'http';
      url: string;
      headers: OnlyLoopsAcpMcpNameValue[];
    };

export interface OnlyLoopsMcpServerConfig {
  name?: string;
  type?: string;
  transport?: string;
  disabled?: boolean;
  command?: string;
  args?: string[];
  env?: Record<string, string> | OnlyLoopsAcpMcpNameValue[];
  url?: string;
  serverUrl?: string;
  headers?: Record<string, string> | OnlyLoopsAcpMcpNameValue[];
}

export type OnlyLoopsMcpServersInput =
  | OnlyLoopsMcpServerConfig[]
  | Record<string, OnlyLoopsMcpServerConfig>
  | { mcpServers?: Record<string, OnlyLoopsMcpServerConfig>; servers?: Record<string, OnlyLoopsMcpServerConfig> }
  | undefined;

export interface OnlyLoopsAcpRuntimeState {
  nativeSessionId?: string;
  model?: string;
  reasoningEffort?: CodexReasoningEffort | null;
}

export interface OnlyLoopsLiveConfigResult {
  status: 'applied' | 'future_only' | 'invalid' | 'unavailable' | 'error';
  choices?: string[];
  reason?: 'cli_next_turn';
}

export interface OnlyLoopsAcpSessionOptions {
  executable: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  sessionsDir?: string;
  nativeSessionId?: string;
  forkFromSessionId?: string;
  model?: string;
  reasoningEffort?: string;
  appendSystemPrompt?: string;
  mcpConfig?: string;
  mcpOAuthTokens?: string;
  mcpServers?: OnlyLoopsMcpServersInput;
  onSession?: (id: string) => void;
  onRuntimeState?: (state: OnlyLoopsAcpRuntimeState) => void;
}

export interface OnlyLoopsAcpTurnCallbacks {
  onSession?: (id: string) => void;
  onController?: (controller: OnlyLoopsAcpController) => void;
  onText?: (text: string) => void;
  onThought?: (text: string) => void;
  onTool?: (title: string) => void;
  onUpdate?: (update: Record<string, unknown>) => void;
}

export interface OnlyLoopsAcpResult {
  content: string;
  usage?: OnlyLoopsUsage;
}

export const SUPPORTED_ONLYLOOPS_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]);
export const MAX_ONLYLOOPS_ACP_IMAGES_PER_TURN = 8;
export const MAX_ONLYLOOPS_ACP_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_ONLYLOOPS_ACP_TOTAL_IMAGE_BYTES = 20 * 1024 * 1024;

// Accommodate base64 image replay frames during session/load (up to 20 MiB raw ~= 26.7 MiB base64).
const MAX_FRAME_BYTES = 32 * 1024 * 1024;
const MAX_CONTENT_BYTES = 2 * 1024 * 1024;
const CONTROL_RPC_TIMEOUT_MS = 30_000;
const CONFIG_UPDATE_TIMEOUT_MS = 12_000;
const EXPIRED_RPC_ID_CAP = 256;
const EOF_GRACE_MS = 150;
const SIGKILL_GRACE_MS = 1_000;
/**
 * Bounded fallback grace after `session/cancel` for peers that never answer with
 * a cancelled-prompt result. The normal path waits for that ACK (deterministic
 * proof the frame was read); this cap only covers ACK-less peers and stays well
 * below `SIGKILL_GRACE_MS` so cancellation latency remains bounded.
 */
const CANCEL_ACK_GRACE_MS = 150;

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function unescapeXmlAttr(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseXmlTagAttr(attrs: string, name: string): string | undefined {
  const re = new RegExp(`(?:^|\\s)${name}="([^"]*)"`);
  const match = re.exec(attrs);
  return match ? unescapeXmlAttr(match[1]!) : undefined;
}

/** Detect PNG/JPEG/GIF/WEBP magic bytes from image file contents. */
export function sniffOnlyLoopsImageMimeType(buffer: Buffer): string | undefined {
  if (buffer.length < 12) return undefined;
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  const sig6 = buffer.subarray(0, 6).toString('ascii');
  if (sig6 === 'GIF87a' || sig6 === 'GIF89a') {
    return 'image/gif';
  }
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return undefined;
}

const UNTRUSTED_ENVELOPE_BLOCK_TAGS = [
  'user_message',
  'group_history',
  'shared_group_context',
  'quoted_message',
  'chat_context',
  'related_topics',
  'summary_memory',
  'substitute_trigger',
] as const;

const USER_MESSAGE_ENVELOPE_RE = /<user_message\b[^>]*>[\s\S]*<\/user_message>/;

interface CanonicalAllowedRoot {
  raw: string;
  real: string;
}

function stripUntrustedEnvelopeBlocks(content: string): string {
  const excluded: Array<[number, number]> = [];
  for (const tag of UNTRUSTED_ENVELOPE_BLOCK_TAGS) {
    const re = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*<\\/${tag}>`, 'gi');
    let match: RegExpExecArray | null;
    while ((match = re.exec(content)) !== null) {
      excluded.push([match.index, match.index + match[0].length]);
    }
  }
  if (excluded.length === 0) return content;
  excluded.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of excluded) {
    const prev = merged.at(-1);
    if (prev && start <= prev[1]) {
      if (end > prev[1]) prev[1] = end;
    } else {
      merged.push([start, end]);
    }
  }
  let stripped = '';
  let cursor = 0;
  for (const [start, end] of merged) {
    if (start > cursor) stripped += content.slice(cursor, start);
    cursor = Math.max(cursor, end);
  }
  if (cursor < content.length) stripped += content.slice(cursor);
  const trailingUnclosed = /<(?:user_message|group_history|shared_group_context|quoted_message|chat_context)\b[^>]*>/i.exec(stripped);
  if (trailingUnclosed) {
    stripped = stripped.slice(0, trailingUnclosed.index);
  }
  return stripped;
}

function isStrictChildOfRoot(candidate: string, root: string): boolean {
  const rel = relative(root, candidate);
  return (
    rel !== ''
    && rel !== '..'
    && !rel.startsWith(`..${sep}`)
    && !rel.startsWith('../')
    && !rel.startsWith('..\\')
    && !isAbsolute(rel)
  );
}

function isEloopError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === 'ELOOP';
}

function resolveCanonicalAllowedRoots(roots: readonly string[]): CanonicalAllowedRoot[] {
  const out: CanonicalAllowedRoot[] = [];
  const seen = new Set<string>();
  for (const rawEntry of roots) {
    const trimmed = typeof rawEntry === 'string' ? rawEntry.trim() : '';
    if (!trimmed || !isAbsolute(trimmed) || trimmed.includes('\0')) continue;
    const resolvedRaw = resolve(trimmed);
    let real: string;
    try {
      real = realpathSync(resolvedRaw);
      if (!statSync(real).isDirectory()) continue;
    } catch {
      continue;
    }
    const key = `${resolvedRaw}\0${real}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ raw: resolvedRaw, real });
  }
  return out;
}

/**
 * Inspect every raw path segment strictly below the matched allowed root with `lstatSync`.
 * Rejects any intermediate or leaf symlink inside the root as well as `..` traversals escaping the root,
 * while tolerating OS-level symlink ancestors strictly above the root (e.g. macOS `/var -> /private/var`).
 */
function inspectRelativeSegmentsNoSymlink(
  rawPath: string,
  root: CanonicalAllowedRoot,
): 'ok' | 'symlink_not_allowed' | 'path_outside_allowed_root' | 'unreadable_file' {
  const normalizedPrefixes = [root.real, root.raw];
  let suffix: string | undefined;
  for (const prefix of normalizedPrefixes) {
    const withSep = prefix.endsWith(sep) ? prefix : `${prefix}${sep}`;
    if (rawPath.startsWith(withSep)) {
      suffix = rawPath.slice(withSep.length);
      break;
    }
  }
  if (suffix === undefined) {
    let parentReal: string;
    try {
      parentReal = realpathSync(dirname(rawPath));
    } catch {
      return 'path_outside_allowed_root';
    }
    if (parentReal !== root.real && !isStrictChildOfRoot(parentReal, root.real)) {
      return 'path_outside_allowed_root';
    }
    const leafSegments: string[] = [];
    let cur = rawPath;
    while (true) {
      const parent = dirname(cur);
      if (parent === cur) return 'path_outside_allowed_root';
      const seg = cur.slice(parent.endsWith(sep) ? parent.length : parent.length + 1);
      if (seg === '..') return 'path_outside_allowed_root';
      leafSegments.push(seg);
      try {
        const pst = lstatSync(parent);
        if (pst.isSymbolicLink()) return 'symlink_not_allowed';
        if (realpathSync(parent) === root.real) {
          suffix = leafSegments.reverse().join(sep);
          break;
        }
      } catch (err) {
        return isEloopError(err) ? 'symlink_not_allowed' : 'path_outside_allowed_root';
      }
      cur = parent;
    }
  }

  const segments = suffix.split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0) return 'path_outside_allowed_root';

  let cur = root.real;
  for (const seg of segments) {
    if (seg === '.') continue;
    if (seg === '..') {
      if (cur === root.real) return 'path_outside_allowed_root';
      cur = dirname(cur);
      if (cur !== root.real && !isStrictChildOfRoot(cur, root.real)) {
        return 'path_outside_allowed_root';
      }
      continue;
    }
    cur = join(cur, seg);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) return 'symlink_not_allowed';
    } catch (err) {
      return isEloopError(err) ? 'symlink_not_allowed' : 'unreadable_file';
    }
  }
  return cur !== root.real && isStrictChildOfRoot(cur, root.real) ? 'ok' : 'path_outside_allowed_root';
}

function readBoundedFromFd(fd: number, maxBytes: number): Buffer | 'exceeded' {
  const chunks: Buffer[] = [];
  let total = 0;
  const chunkSize = Math.min(64 * 1024, Math.max(1024, maxBytes + 1));
  const scratch = Buffer.allocUnsafe(chunkSize);
  while (true) {
    const remaining = maxBytes - total;
    const toRead = Math.min(scratch.length, remaining + 1);
    const bytesRead = readSync(fd, scratch, 0, toRead, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) return 'exceeded';
    chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
  }
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
}

/**
 * Extract local image attachment paths emitted by Botmux `<attachments>...<image path="..." /></attachments>` blocks.
 * Fails closed (returns `[]`) when `content` does not carry a Botmux `<user_message>...</user_message>` envelope
 * (e.g. solo bare text, passthrough commands, or mid-turn bare steer), and globally strips all untrusted body
 * blocks (`<user_message>`, `<group_history>`, etc.) before scanning external `<attachments>` blocks.
 */
export function extractAttachmentImagePaths(
  content: string,
  maxImages = MAX_ONLYLOOPS_ACP_IMAGES_PER_TURN,
): ExtractedAttachmentImage[] {
  if (maxImages <= 0 || !content.includes('<attachments')) return [];
  if (!USER_MESSAGE_ENVELOPE_RE.test(content)) return [];
  const trustedEnvelope = stripUntrustedEnvelopeBlocks(content);
  if (!trustedEnvelope.includes('<attachments')) return [];
  const seen = new Set<string>();
  const out: ExtractedAttachmentImage[] = [];
  const attachRe = /<attachments\b[^>]*>([\s\S]*?)<\/attachments>/g;
  let blockMatch: RegExpExecArray | null;
  while ((blockMatch = attachRe.exec(trustedEnvelope)) !== null) {
    const block = blockMatch[1]!;
    const imgRe = /<image\b([^>]*?)\/?>/g;
    let imgMatch: RegExpExecArray | null;
    while ((imgMatch = imgRe.exec(block)) !== null) {
      const attrs = imgMatch[1]!;
      const rawPath = parseXmlTagAttr(attrs, 'path')?.trim();
      if (!rawPath || seen.has(rawPath)) continue;
      seen.add(rawPath);
      const mimeType = parseXmlTagAttr(attrs, 'mime_type')?.trim().toLowerCase() || undefined;
      out.push({ path: rawPath, ...(mimeType ? { mimeType } : {}) });
      if (out.length >= maxImages) return out;
    }
  }
  return out;
}

/**
 * Read and validate local image files into ACP `image` content blocks.
 * Enforces absolute paths, strict no-symlink containment within `allowedRoots` (defaulting to
 * `attachmentsRoot()` and `hostAttachmentsRoot()`), non-blocking TOCTOU-safe FD open/fstat verification
 * (`O_RDONLY | O_NOFOLLOW | O_NONBLOCK`), magic-byte verification (PNG/JPEG/GIF/WEBP), and size caps.
 * Never throws on unreadable/unsupported/disallowed files; records them in `skipped` so text turns still succeed.
 */
export function loadLocalOnlyLoopsAcpImages(
  entries: readonly ExtractedAttachmentImage[],
  opts?: {
    maxImages?: number;
    maxImageBytes?: number;
    maxTotalBytes?: number;
    allowedRoots?: readonly string[];
  },
): LoadedOnlyLoopsImagesResult {
  const maxImages = opts?.maxImages ?? MAX_ONLYLOOPS_ACP_IMAGES_PER_TURN;
  const maxImageBytes = opts?.maxImageBytes ?? MAX_ONLYLOOPS_ACP_IMAGE_BYTES;
  const maxTotalBytes = opts?.maxTotalBytes ?? MAX_ONLYLOOPS_ACP_TOTAL_IMAGE_BYTES;
  const canonicalRoots = resolveCanonicalAllowedRoots(
    opts?.allowedRoots ?? [attachmentsRoot(), hostAttachmentsRoot()],
  );
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  const images: OnlyLoopsAcpImageBlock[] = [];
  const skipped: Array<{ path: string; reason: string }> = [];
  let totalBytes = 0;

  for (const entry of entries) {
    if (images.length >= maxImages) {
      skipped.push({ path: entry.path, reason: 'image_count_limit' });
      continue;
    }
    if (!entry.path || !isAbsolute(entry.path)) {
      skipped.push({ path: entry.path, reason: 'non_absolute_path' });
      continue;
    }
    if (entry.path.includes('\0')) {
      skipped.push({ path: entry.path, reason: 'invalid_path' });
      continue;
    }
    if (canonicalRoots.length === 0) {
      skipped.push({ path: entry.path, reason: 'path_outside_allowed_root' });
      continue;
    }

    let matchedRoot: CanonicalAllowedRoot | undefined;
    let sawSymlink = false;
    let sawUnreadable = false;
    for (const root of canonicalRoots) {
      const verdict = inspectRelativeSegmentsNoSymlink(entry.path, root);
      if (verdict === 'ok') {
        matchedRoot = root;
        break;
      }
      if (verdict === 'symlink_not_allowed') sawSymlink = true;
      else if (verdict === 'unreadable_file') sawUnreadable = true;
    }
    if (!matchedRoot) {
      skipped.push({
        path: entry.path,
        reason: sawSymlink
          ? 'symlink_not_allowed'
          : sawUnreadable
            ? 'unreadable_file'
            : 'path_outside_allowed_root',
      });
      continue;
    }

    let lst: Stats;
    try {
      lst = lstatSync(entry.path);
    } catch (err) {
      skipped.push({ path: entry.path, reason: isEloopError(err) ? 'symlink_not_allowed' : 'unreadable_file' });
      continue;
    }
    if (lst.isSymbolicLink()) {
      skipped.push({ path: entry.path, reason: 'symlink_not_allowed' });
      continue;
    }
    if (!lst.isFile()) {
      skipped.push({ path: entry.path, reason: 'not_a_regular_file' });
      continue;
    }

    let realPath: string;
    try {
      realPath = realpathSync(entry.path);
    } catch (err) {
      skipped.push({ path: entry.path, reason: isEloopError(err) ? 'symlink_not_allowed' : 'unreadable_file' });
      continue;
    }
    if (!isStrictChildOfRoot(realPath, matchedRoot.real)) {
      skipped.push({ path: entry.path, reason: 'path_outside_allowed_root' });
      continue;
    }

    let fd: number;
    try {
      fd = openSync(realPath, openFlags);
    } catch (err) {
      skipped.push({ path: entry.path, reason: isEloopError(err) ? 'symlink_not_allowed' : 'unreadable_file' });
      continue;
    }

    let buf: Buffer | 'exceeded';
    try {
      const fst = fstatSync(fd);
      if (!fst.isFile()) {
        skipped.push({ path: entry.path, reason: 'not_a_regular_file' });
        continue;
      }
      if (fst.dev !== lst.dev || fst.ino !== lst.ino) {
        skipped.push({ path: entry.path, reason: 'symlink_not_allowed' });
        continue;
      }
      if (fst.size === 0) {
        skipped.push({ path: entry.path, reason: 'empty_file' });
        continue;
      }
      if (fst.size > maxImageBytes) {
        skipped.push({ path: entry.path, reason: 'exceeds_max_image_bytes' });
        continue;
      }
      if (totalBytes + fst.size > maxTotalBytes) {
        skipped.push({ path: entry.path, reason: 'exceeds_total_image_bytes' });
        continue;
      }
      const allowedBytes = Math.min(maxImageBytes, maxTotalBytes - totalBytes);
      buf = readBoundedFromFd(fd, allowedBytes);
    } catch {
      skipped.push({ path: entry.path, reason: 'unreadable_file' });
      continue;
    } finally {
      try {
        closeSync(fd);
      } catch { /* ignore close error */ }
    }

    if (buf === 'exceeded') {
      skipped.push({ path: entry.path, reason: 'exceeds_image_bytes' });
      continue;
    }
    if (buf.length === 0) {
      skipped.push({ path: entry.path, reason: 'empty_file' });
      continue;
    }
    const mimeType = sniffOnlyLoopsImageMimeType(buf);
    if (!mimeType || !SUPPORTED_ONLYLOOPS_IMAGE_MIME_TYPES.has(mimeType)) {
      skipped.push({ path: entry.path, reason: 'unsupported_image_format' });
      continue;
    }
    totalBytes += buf.length;
    images.push({
      type: 'image',
      data: buf.toString('base64'),
      mimeType,
      uri: pathToFileURL(realPath).href,
    });
  }

  return { images, skipped };
}

function buildPromptBlocks(
  text: string,
  images: readonly OnlyLoopsAcpImageBlock[] | undefined,
  imageSupported: boolean,
): OnlyLoopsAcpPromptBlock[] {
  const deliverable = imageSupported && images && images.length > 0 ? images : undefined;
  const blocks: OnlyLoopsAcpPromptBlock[] = [];
  if (text.length > 0 || !deliverable) {
    blocks.push({ type: 'text', text });
  }
  if (deliverable) {
    for (const img of deliverable) {
      blocks.push({
        type: 'image',
        data: img.data,
        mimeType: img.mimeType,
        ...(img.uri ? { uri: img.uri } : {}),
      });
    }
  }
  return blocks;
}

function normalizeNameValuePairs(
  raw: unknown,
  field: 'env' | 'headers',
  serverName: string,
): OnlyLoopsAcpMcpNameValue[] {
  if (raw === undefined || raw === null) return [];
  if (Array.isArray(raw)) {
    const out: OnlyLoopsAcpMcpNameValue[] = [];
    for (const item of raw) {
      if (!isObject(item) || typeof item.name !== 'string' || !item.name.trim() || typeof item.value !== 'string') {
        throw new Error(`onlyloops_acp_mcp_invalid_${field}: "${serverName}"`);
      }
      out.push({ name: item.name.trim(), value: item.value });
    }
    return out;
  }
  if (isObject(raw)) {
    const out: OnlyLoopsAcpMcpNameValue[] = [];
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v !== 'string') {
        throw new Error(`onlyloops_acp_mcp_invalid_${field}: "${serverName}"`);
      }
      const key = k.trim();
      if (key) out.push({ name: key, value: v });
    }
    return out;
  }
  throw new Error(`onlyloops_acp_mcp_invalid_${field}: "${serverName}"`);
}

/**
 * Normalize user/host MCP server definitions (ACP array, `{ mcpServers: {...} }`, or `{ name: {...} }`)
 * into ACP v1 `session/new` / `session/load` `mcpServers` entries supported by OnlyLoops (`stdio` and `http`).
 * Skips `disabled: true` and unsupported legacy `sse` entries; never echoes raw credential values in errors.
 */
export function normalizeOnlyLoopsAcpMcpServers(input: OnlyLoopsMcpServersInput): OnlyLoopsAcpMcpServer[] {
  if (input === undefined || input === null) return [];

  let entries: Array<{ fallbackName?: string; config: unknown }>;
  if (Array.isArray(input)) {
    entries = input.map(config => ({ config }));
  } else if (isObject(input)) {
    const container = isObject(input.mcpServers)
      ? input.mcpServers
      : isObject(input.servers)
        ? input.servers
        : input;
    entries = Object.entries(container).map(([key, config]) => ({ fallbackName: key, config }));
  } else {
    throw new Error('onlyloops_acp_mcp_invalid_input');
  }

  const seenNames = new Set<string>();
  const out: OnlyLoopsAcpMcpServer[] = [];

  for (let index = 0; index < entries.length; index++) {
    const { fallbackName, config } = entries[index]!;
    if (!isObject(config)) {
      throw new Error(`onlyloops_acp_mcp_invalid_server: entry #${index + 1} must be an object`);
    }
    if (config.disabled === true) continue;

    const rawName = typeof config.name === 'string' && config.name.trim()
      ? config.name.trim()
      : typeof fallbackName === 'string' && fallbackName.trim()
        ? fallbackName.trim()
        : '';
    if (!rawName) {
      throw new Error(`onlyloops_acp_mcp_missing_name: entry #${index + 1} requires a non-empty name`);
    }
    if (seenNames.has(rawName)) {
      throw new Error(`onlyloops_acp_mcp_duplicate_name: "${rawName}"`);
    }

    const rawType = (typeof config.type === 'string'
      ? config.type
      : typeof config.transport === 'string'
        ? config.transport
        : '').trim().toLowerCase();

    // OnlyLoops declares mcpCapabilities: { http: true, sse: false }.
    if (rawType === 'sse') continue;

    const rawCommand = typeof config.command === 'string' ? config.command.trim() : '';
    const rawUrl = typeof config.url === 'string' && config.url.trim()
      ? config.url.trim()
      : typeof config.serverUrl === 'string' && config.serverUrl.trim()
        ? config.serverUrl.trim()
        : '';

    const isHttpType = rawType === 'http'
      || rawType === 'streamable-http'
      || rawType === 'streamablehttp'
      || rawType === 'streamable_http';
    const isStdioType = rawType === 'stdio';

    if ((rawCommand && rawUrl) || (isStdioType && rawUrl)) {
      throw new Error(`onlyloops_acp_mcp_ambiguous_server: "${rawName}" cannot specify both command and url`);
    }

    if (isHttpType || (!rawCommand && rawUrl)) {
      if (!rawUrl) {
        throw new Error(`onlyloops_acp_mcp_missing_url: "${rawName}" requires a non-empty url`);
      }
      const headers = normalizeNameValuePairs(config.headers, 'headers', rawName);
      seenNames.add(rawName);
      out.push({ name: rawName, type: 'http', url: rawUrl, headers });
      continue;
    }

    if (rawType && !isStdioType) {
      throw new Error(`onlyloops_acp_mcp_unsupported_type: "${rawName}" has unsupported type "${rawType}"`);
    }
    if (!rawCommand) {
      throw new Error(`onlyloops_acp_mcp_missing_command: "${rawName}" requires a non-empty command or url`);
    }

    const args: string[] = [];
    if (config.args !== undefined) {
      if (!Array.isArray(config.args) || config.args.some(arg => typeof arg !== 'string')) {
        throw new Error(`onlyloops_acp_mcp_invalid_args: "${rawName}" args must be an array of strings`);
      }
      args.push(...config.args);
    }
    const env = normalizeNameValuePairs(config.env, 'env', rawName);
    seenNames.add(rawName);
    out.push({ name: rawName, command: rawCommand, args, env });
  }

  return out;
}

export function extractOnlyLoopsUsage(result: JsonObject): OnlyLoopsUsage | undefined {
  const meta = isObject(result._meta) ? result._meta : undefined;
  const raw = meta && isObject(meta.usage) ? meta.usage : undefined;
  if (!raw) return undefined;
  const inputTokens = nonNegativeInt(raw.inputTokens);
  const outputTokens = nonNegativeInt(raw.outputTokens);
  const cacheReadTokens = nonNegativeInt(raw.cachedInputTokens ?? raw.cacheReadTokens ?? 0);
  const cacheCreateTokens = nonNegativeInt(raw.cacheWriteTokens ?? raw.cacheCreateTokens ?? 0);
  if (inputTokens === undefined || outputTokens === undefined
    || cacheReadTokens === undefined || cacheCreateTokens === undefined) {
    return undefined;
  }
  return { inputTokens, outputTokens, cacheReadTokens, cacheCreateTokens };
}

/** Byte-safe NDJSON line decoder that preserves multi-byte UTF-8 across chunk boundaries. */
export function createOnlyLoopsFrameReader(onLine: (line: string) => void | boolean) {
  let frameBytes = 0;
  let fragments: Buffer[] = [];
  return (chunk: Buffer): void => {
    for (let start = 0; start < chunk.length;) {
      const end = chunk.indexOf(0x0a, start);
      const part = chunk.subarray(start, end < 0 ? chunk.length : end);
      frameBytes += part.length;
      if (frameBytes > MAX_FRAME_BYTES) throw new Error('OnlyLoops ACP frame exceeds limit');
      if (part.length) fragments.push(part);
      if (end < 0) return;
      const line = Buffer.concat(fragments, frameBytes).toString('utf8');
      fragments = [];
      frameBytes = 0;
      start = end + 1;
      if (line.trim() && onLine(line) === false) return;
    }
  };
}

interface PendingRpc {
  resolve: (value: JsonObject) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface ActiveTurnState {
  prompting: boolean;
  finished: boolean;
  content: string;
  contentBytes: number;
  toolSinceText: boolean;
  callbacks: OnlyLoopsAcpTurnCallbacks;
  bufferedSteers: Array<{ content: string; images?: readonly OnlyLoopsAcpImageBlock[]; resolve: (accepted: boolean) => void }>;
}

class OnlyLoopsRpcError extends Error {
  readonly rpcCode?: number;
  constructor(message: string, rpcCode?: number) {
    super(message);
    this.rpcCode = rpcCode;
  }
}

function isOnlyLoopsEffort(value: unknown): value is CodexReasoningEffort {
  return typeof value === 'string' && ONLYLOOPS_REASONING_EFFORTS.includes(value as CodexReasoningEffort);
}

function extractOnlyLoopsRuntimeState(
  payload: JsonObject,
  sessionId?: string,
): OnlyLoopsAcpRuntimeState | undefined {
  let model: string | undefined;
  let reasoningEffort: CodexReasoningEffort | null | undefined;
  let observed = false;

  const meta = isObject(payload._meta) ? payload._meta : undefined;
  const resolvedModel = typeof meta?.resolvedModel === 'string' && meta.resolvedModel.trim()
    ? meta.resolvedModel.trim()
    : undefined;

  if (Array.isArray(payload.configOptions)) {
    for (const raw of payload.configOptions) {
      if (!isObject(raw) || typeof raw.id !== 'string') continue;
      if (raw.id === 'model' && typeof raw.currentValue === 'string') {
        const val = raw.currentValue.trim();
        if (val && val.toLowerCase() !== 'auto') {
          model = val;
          observed = true;
        } else if (resolvedModel) {
          model = resolvedModel;
          observed = true;
        }
      } else if ((raw.id === 'reasoning_effort' || raw.id === 'thought_level') && typeof raw.currentValue === 'string') {
        const val = raw.currentValue.trim().toLowerCase();
        if (isOnlyLoopsEffort(val)) {
          reasoningEffort = val;
          observed = true;
        } else if (val === '' || val === 'default') {
          reasoningEffort = null;
          observed = true;
        }
      }
    }
  }

  if (!model && isObject(payload.models) && typeof payload.models.currentModelId === 'string') {
    const val = payload.models.currentModelId.trim();
    if (val && val.toLowerCase() !== 'auto') {
      model = val;
      observed = true;
    }
  }
  if (!model && resolvedModel) {
    model = resolvedModel;
    observed = true;
  }

  if (!observed) return undefined;
  return {
    ...(sessionId ? { nativeSessionId: sessionId } : {}),
    ...(model ? { model } : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
  };
}

class AcpConnection {
  readonly child: ChildProcessWithoutNullStreams;
  readonly closed: Promise<void>;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly expiredRpcIds = new Set<number>();
  private readonly expiredRpcOrder: number[] = [];
  private sequence = 0;
  capabilitiesKnown = false;
  steerCapabilityKnown = false;
  steerSupported = false;
  imageSupported = false;
  setTitleSupported = false;
  setModelSupported = false;
  setConfigOptionSupported = false;
  appendSystemPromptSupported = false;
  sessionId?: string;
  /** Latest native model selection, including an explicit `auto`. */
  observedModel?: string;
  activeTurn?: ActiveTurnState;
  dead = false;
  closing = false;
  failure?: Error;
  private teardownPromise?: Promise<void>;
  private cancelAckPromise?: Promise<void>;
  private resolveCancelAck?: () => void;
  private cancelAckListener?: (chunk: Buffer) => void;

  constructor(
    child: ChildProcessWithoutNullStreams,
    private readonly onFatal: (conn: AcpConnection, error: Error) => void,
    private readonly onConfigUpdate?: (payload: JsonObject, sessionId: string | undefined, conn: AcpConnection) => void,
  ) {
    this.child = child;
    this.closed = new Promise<void>(resolve => child.once('close', () => resolve()));

    const readFrames = createOnlyLoopsFrameReader(line => {
      this.handleMessage(JSON.parse(line));
      return !this.failure && !this.closing;
    });

    child.stdout.on('data', (chunk: Buffer) => {
      if (this.closing || this.failure) return;
      try {
        readFrames(chunk);
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error('OnlyLoops ACP invalid JSON'));
      }
    });
    child.stderr.resume();
    child.stdin.on('error', () => this.fail(new Error('OnlyLoops ACP input closed')));
    child.once('error', () => this.fail(new Error('OnlyLoops ACP spawn failed')));
    child.once('close', () => {
      if (!this.closing) this.fail(new Error('OnlyLoops ACP process exited'));
    });
  }

  rejectBufferedSteers(turn?: ActiveTurnState): void {
    const target = turn ?? this.activeTurn;
    if (!target) return;
    while (target.bufferedSteers.length) {
      target.bufferedSteers.shift()!.resolve(false);
    }
  }

  fail(error: Error): void {
    if (this.dead && this.failure) return;
    this.dead = true;
    this.failure ??= error;
    this.rejectBufferedSteers();
    for (const req of this.pending.values()) {
      clearTimeout(req.timer);
      req.reject(this.failure);
    }
    this.pending.clear();
    this.onFatal(this, this.failure);
  }

  write(message: JsonObject): void {
    if (this.failure || this.closing || this.dead) throw this.failure ?? new Error('OnlyLoops ACP closed');
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private rememberExpiredRpc(id: number): void {
    this.expiredRpcIds.add(id);
    this.expiredRpcOrder.push(id);
    if (this.expiredRpcOrder.length > EXPIRED_RPC_ID_CAP) {
      const oldest = this.expiredRpcOrder.shift();
      if (oldest !== undefined) this.expiredRpcIds.delete(oldest);
    }
  }

  rpc(method: string, params: JsonObject, timeoutOption: boolean | number = true): Promise<JsonObject> {
    if (this.failure || this.closing || this.dead) {
      return Promise.reject(this.failure ?? new Error('OnlyLoops ACP closed'));
    }
    const timeoutMs = typeof timeoutOption === 'number'
      ? Math.max(1, timeoutOption)
      : timeoutOption
        ? CONTROL_RPC_TIMEOUT_MS
        : undefined;
    const id = ++this.sequence;
    return new Promise<JsonObject>((resolve, reject) => {
      const timer = timeoutMs !== undefined
        ? setTimeout(() => {
            if (!this.pending.delete(id)) return;
            // A valid peer may still answer after the local deadline. Remember
            // the id so that response is ignored instead of killing the wire.
            this.rememberExpiredRpc(id);
            reject(new Error(`OnlyLoops ACP ${method} timed out`));
          }, timeoutMs)
        : undefined;
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.write({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  async sendSteer(text: string, images?: readonly OnlyLoopsAcpImageBlock[]): Promise<boolean> {
    if (!this.sessionId || !this.steerSupported || this.closing || this.failure || this.dead) return false;
    const deliverableImages = this.imageSupported && images && images.length > 0 ? images : undefined;
    if (!text && !deliverableImages) return false;
    try {
      const result = await this.rpc('session/steer', {
        sessionId: this.sessionId,
        prompt: buildPromptBlocks(text, deliverableImages, this.imageSupported),
      });
      return result.steered === true;
    } catch {
      return false;
    }
  }

  flushBufferedSteers(turn: ActiveTurnState): void {
    while (turn.bufferedSteers.length) {
      const queued = turn.bufferedSteers.shift()!;
      if (turn.finished || this.closing || this.failure || this.dead) {
        queued.resolve(false);
        continue;
      }
      void this.sendSteer(queued.content, queued.images).then(queued.resolve, () => queued.resolve(false));
    }
  }

  sendCancelNotification(): void {
    if (!this.sessionId || this.closing || this.dead) return;
    if (!this.cancelAckPromise) {
      // The cancelled-prompt result is deterministic proof the peer read
      // session/cancel. Watch stdout on a private listener: teardown() sets
      // closing/dead and detaches pending RPCs, so the main parser stops before
      // the drain wait resolves.
      this.cancelAckPromise = new Promise<void>(resolve => { this.resolveCancelAck = resolve; });
      const ackDecoder = new StringDecoder('utf8');
      let ackBuffer = '';
      this.cancelAckListener = (chunk: Buffer): void => {
        ackBuffer += ackDecoder.write(chunk);
        // Bound a non-newline-spamming peer during the short drain window.
        if (Buffer.byteLength(ackBuffer, 'utf8') > 4 * 1024 * 1024) ackBuffer = '';
        let newline: number;
        while ((newline = ackBuffer.indexOf('\n')) >= 0) {
          const line = ackBuffer.slice(0, newline);
          ackBuffer = ackBuffer.slice(newline + 1);
          if (!line.trim()) continue;
          try {
            const frame = JSON.parse(line) as unknown;
            if (isObject(frame) && typeof frame.id === 'number' && isObject(frame.result)
              && frame.result.stopReason === 'cancelled') {
              this.resolveCancelAck?.();
            }
          } catch { /* drain watcher ignores partial/non-JSON lines */ }
        }
      };
      this.child.stdout.on('data', this.cancelAckListener);
    }
    try {
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.sessionId } })}\n`);
    } catch {
      this.resolveCancelAck?.();
    }
  }

  private handleMessage(message: unknown): void {
    if (!isObject(message)) throw new Error('OnlyLoops ACP invalid JSON-RPC frame');
    if (typeof message.method === 'string') {
      if (message.method !== 'session/update' || !isObject(message.params)) return;
      if (this.sessionId && message.params.sessionId !== this.sessionId) return;
      const update = isObject(message.params.update) ? message.params.update : undefined;
      if (!update) return;
      if (update.sessionUpdate === 'config_option_update') {
        const sid = typeof message.params.sessionId === 'string' ? message.params.sessionId : this.sessionId;
        this.onConfigUpdate?.(update, sid, this);
        return;
      }
      const turn = this.activeTurn;
      if (!turn || !turn.prompting || turn.finished) return;
      if (update.sessionUpdate === 'agent_message_chunk') {
        if (!isObject(update.content) || update.content.type !== 'text' || typeof update.content.text !== 'string') {
          throw new Error('OnlyLoops ACP invalid message chunk');
        }
        if (turn.toolSinceText) {
          turn.content = '';
          turn.contentBytes = 0;
        }
        turn.toolSinceText = false;
        turn.content += update.content.text;
        turn.contentBytes += Buffer.byteLength(update.content.text, 'utf8');
        if (turn.contentBytes > MAX_CONTENT_BYTES) throw new Error('OnlyLoops ACP response exceeds limit');
        turn.callbacks.onText?.(update.content.text);
        turn.callbacks.onUpdate?.(update);
      } else if (update.sessionUpdate === 'agent_thought_chunk') {
        if (isObject(update.content) && update.content.type === 'text' && typeof update.content.text === 'string' && update.content.text) {
          turn.callbacks.onThought?.(update.content.text);
          turn.callbacks.onUpdate?.(update);
        }
      } else if (update.sessionUpdate === 'tool_call') {
        turn.toolSinceText = true;
        turn.callbacks.onTool?.(typeof update.title === 'string' && update.title ? update.title : 'bash');
        turn.callbacks.onUpdate?.(update);
      } else if (update.sessionUpdate === 'tool_call_update' || update.sessionUpdate === 'plan') {
        turn.callbacks.onUpdate?.(update);
      } else if (update.sessionUpdate === 'user_message_chunk') {
        turn.toolSinceText = true;
      }
      return;
    }

    if (typeof message.id !== 'number') throw new Error('OnlyLoops ACP invalid response id');
    const request = this.pending.get(message.id);
    if (!request) {
      if (this.expiredRpcIds.has(message.id)) return;
      throw new Error('OnlyLoops ACP unknown response id');
    }
    this.pending.delete(message.id);
    clearTimeout(request.timer);
    if (isObject(message.error)) {
      const detail = typeof message.error.message === 'string' ? message.error.message : String(message.error.code);
      const code = typeof message.error.code === 'number' ? message.error.code : undefined;
      request.reject(new OnlyLoopsRpcError(`OnlyLoops ACP: ${detail}`, code));
    } else if (isObject(message.result)) {
      request.resolve(message.result);
    } else {
      request.reject(new Error('OnlyLoops ACP invalid response'));
    }
  }

  teardown(reason: Error, gracefulEof: boolean): Promise<void> {
    if (this.teardownPromise) return this.teardownPromise;
    this.closing = true;
    this.dead = true;
    this.fail(reason);

    const kill = (sig: NodeJS.Signals): void => {
      if (this.child.pid) {
        try { process.kill(-this.child.pid, sig); } catch { /* already exited */ }
      }
    };

    this.teardownPromise = (async () => {
      let exited = false;
      void this.closed.then(() => { exited = true; });

      if (this.cancelAckPromise) {
        // Wait for the cancel ACK (proof the frame was read) or a bounded grace
        // so an ACK-less peer still gets a chance to consume session/cancel before
        // stdin EOF and SIGTERM (especially under Bun scheduling).
        let drainTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            this.cancelAckPromise,
            this.closed,
            new Promise<void>(resolve => { drainTimer = setTimeout(resolve, CANCEL_ACK_GRACE_MS); }),
          ]);
        } finally {
          if (drainTimer) clearTimeout(drainTimer);
          if (this.cancelAckListener) {
            this.child.stdout.removeListener('data', this.cancelAckListener);
            this.cancelAckListener = undefined;
          }
        }
      }

      try {
        this.child.stdin.end();
      } catch { /* already closed */ }

      if (gracefulEof) {
        const eofTimer = setTimeout(() => {
          if (!exited) kill('SIGTERM');
        }, EOF_GRACE_MS);
        const killTimer = setTimeout(() => {
          if (!exited) kill('SIGKILL');
        }, EOF_GRACE_MS + SIGKILL_GRACE_MS);
        try {
          await this.closed;
        } finally {
          clearTimeout(eofTimer);
          clearTimeout(killTimer);
          if (!exited) kill('SIGKILL');
        }
      } else {
        // `exited` tracks only the top-level guard/leader close; tool descendants
        // can stay in the owned process group after the leader exits (including
        // when the ACK-less peer self-exits during the drain wait). Signal the
        // whole group unconditionally — kill() swallows ESRCH for an empty group —
        // and keep the SIGKILL backstop ungated so SIGTERM-resistant descendants
        // are reaped as well, rather than trusting the leader's close to retire
        // the rest of the group.
        kill('SIGTERM');
        const killTimer = setTimeout(() => {
          kill('SIGKILL');
        }, SIGKILL_GRACE_MS);
        try {
          await this.closed;
        } finally {
          clearTimeout(killTimer);
          kill('SIGKILL');
        }
      }
    })();

    return this.teardownPromise;
  }
}

/**
 * Long-lived ACP v1 stdio session that keeps a single `onlyloops acp` child process warm across turns,
 * avoiding per-turn cold spawns, `initialize`/`session/load` history replay, and MCP reconnects.
 * Automatically respawns and restores exact `nativeSessionId` via `session/load` after crash or abort.
 */
export class OnlyLoopsAcpSession {
  private readonly opts: OnlyLoopsAcpSessionOptions;
  private readonly mcpServers: OnlyLoopsAcpMcpServer[];
  private readonly appendSystemPrompt?: string;
  private needsInlineSystemPromptFallback = false;
  /** Native injection is proven in this process, but its durable receipt still needs a retry. */
  private systemPromptReceiptPending = false;
  private nativeSessionId?: string;
  private pendingForkFromSessionId?: string;
  private desiredModel?: string;
  private desiredEffort?: CodexReasoningEffort;
  private pendingConfig?: { model?: string; effort?: CodexReasoningEffort; clearEffort?: boolean };
  private configEpoch = 0;
  private configUpdateChain: Promise<void> = Promise.resolve();
  private configUpdatesInFlight = 0;
  private conn?: AcpConnection;
  private promptPending = false;
  private busy = false;
  private closed = false;

  constructor(opts: OnlyLoopsAcpSessionOptions) {
    this.opts = opts;
    this.appendSystemPrompt = opts.appendSystemPrompt?.trim() || undefined;
    this.nativeSessionId = opts.nativeSessionId?.trim() || undefined;
    this.pendingForkFromSessionId = this.nativeSessionId ? undefined : opts.forkFromSessionId?.trim() || undefined;
    const rawModel = opts.model?.trim();
    this.desiredModel = rawModel && rawModel.toLowerCase() !== 'auto' ? rawModel : undefined;
    const rawEffort = opts.reasoningEffort?.trim().toLowerCase();
    this.desiredEffort = isOnlyLoopsEffort(rawEffort) ? rawEffort : undefined;
    this.mcpServers = normalizeOnlyLoopsAcpMcpServers(opts.mcpServers);
  }

  private emitRuntimeFromPayload(payload: JsonObject, sessionId?: string, conn?: AcpConnection): void {
    const state = extractOnlyLoopsRuntimeState(payload, sessionId ?? this.nativeSessionId);
    if (conn) {
      let observedModel = state?.model;
      if (!observedModel && Array.isArray(payload.configOptions)) {
        for (const raw of payload.configOptions) {
          if (!isObject(raw) || raw.id !== 'model' || typeof raw.currentValue !== 'string') continue;
          const value = raw.currentValue.trim();
          if (value) observedModel = value;
        }
      }
      if (!observedModel && isObject(payload.models) && typeof payload.models.currentModelId === 'string') {
        const value = payload.models.currentModelId.trim();
        if (value) observedModel = value;
      }
      if (!observedModel && typeof payload.modelId === 'string') {
        const value = payload.modelId.trim();
        if (value) observedModel = value;
      }
      if (observedModel) conn.observedModel = observedModel;
    }
    if (state) this.opts.onRuntimeState?.(state);
  }

  /** Control-only operation on this connection's exact native session. */
  async renameSession(sessionId: string, title: string): Promise<'applied' | 'unavailable' | 'error'> {
    const conn = this.conn;
    if (!sessionId || sessionId !== this.nativeSessionId || this.closed || !conn?.setTitleSupported
      || conn.sessionId !== sessionId) return 'unavailable';
    try {
      const result = await conn.rpc('session/set_title', { sessionId, title });
      if (this.closed || this.conn !== conn || sessionId !== this.nativeSessionId) return 'unavailable';
      return result.title === title ? 'applied' : 'error';
    } catch { return 'error'; }
  }

  get sessionId(): string | undefined {
    return this.nativeSessionId;
  }

  private spawnConnection(): AcpConnection {
    const env = { ...this.opts.env };
    applySessionOwnerEnv(env, this.opts.env.BOTMUX_OWNER_OPEN_ID);

    const acpArgs = ['acp'];
    if (this.opts.sessionsDir) acpArgs.push('--sessions-dir', this.opts.sessionsDir);
    if (this.desiredModel && this.desiredModel.toLowerCase() !== 'auto') {
      acpArgs.push('--model', this.desiredModel);
    }
    if (this.desiredEffort) {
      acpArgs.push('--reasoning-effort', this.desiredEffort);
    }
    if (this.opts.mcpConfig?.trim()) acpArgs.push('--mcp-config', this.opts.mcpConfig.trim());
    if (this.opts.mcpOAuthTokens?.trim()) acpArgs.push('--mcp-oauth-tokens', this.opts.mcpOAuthTokens.trim());

    const child = spawnOwnedModelProcess(this.opts.executable, acpArgs, { cwd: this.opts.cwd, env });
    return new AcpConnection(
      child,
      conn => {
        if (this.conn === conn) this.conn = undefined;
      },
      (payload, sid, current) => this.emitRuntimeFromPayload(payload, sid, current),
    );
  }

  private async ensureConnection(turn: ActiveTurnState): Promise<AcpConnection> {
    if (this.conn && !this.conn.dead && this.conn.sessionId) {
      this.conn.activeTurn = turn;
      if (!this.conn.steerSupported) this.conn.rejectBufferedSteers(turn);
      return this.conn;
    }

    const spawnEpoch = this.configEpoch;
    const conn = this.spawnConnection();
    this.conn = conn;
    conn.activeTurn = turn;

    try {
      const initialized = await conn.rpc('initialize', {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'botmux', version: '1' },
      });
      if (initialized.protocolVersion !== 1) throw new Error('OnlyLoops ACP protocol version unsupported');
      const forkSupported = isObject(initialized.agentCapabilities)
        && ((isObject(initialized.agentCapabilities.sessionCapabilities) && isObject(initialized.agentCapabilities.sessionCapabilities.fork))
          || (isObject(initialized.agentCapabilities._meta) && initialized.agentCapabilities._meta.fork === true));
      if (this.pendingForkFromSessionId && !forkSupported) {
        throw new Error('OnlyLoops ACP session/fork unsupported');
      }
      if (this.nativeSessionId && (!isObject(initialized.agentCapabilities) || initialized.agentCapabilities.loadSession !== true)) {
        throw new Error('OnlyLoops ACP exact session restore unsupported');
      }
      conn.setTitleSupported = isObject(initialized.agentCapabilities)
        && isObject(initialized.agentCapabilities.sessionCapabilities)
        && isObject(initialized.agentCapabilities.sessionCapabilities.title);
      conn.capabilitiesKnown = true;
      conn.steerCapabilityKnown = true;
      conn.steerSupported = isObject(initialized.agentCapabilities)
        && isObject(initialized.agentCapabilities._meta)
        && initialized.agentCapabilities._meta.steer === true;
      conn.imageSupported = isObject(initialized.agentCapabilities)
        && isObject(initialized.agentCapabilities.promptCapabilities)
        && initialized.agentCapabilities.promptCapabilities.image === true;
      conn.setModelSupported = isObject(initialized.agentCapabilities)
        && isObject(initialized.agentCapabilities._meta)
        && initialized.agentCapabilities._meta.setModel === true;
      conn.setConfigOptionSupported = isObject(initialized.agentCapabilities)
        && isObject(initialized.agentCapabilities._meta)
        && initialized.agentCapabilities._meta.setConfigOption === true;
      conn.appendSystemPromptSupported = isObject(initialized.agentCapabilities)
        && isObject(initialized.agentCapabilities._meta)
        && initialized.agentCapabilities._meta.appendSystemPrompt === true;
      if (!conn.steerSupported) conn.rejectBufferedSteers(turn);

      const forkSourceId = !this.nativeSessionId ? this.pendingForkFromSessionId : undefined;
      const method = forkSourceId ? 'session/fork' : this.nativeSessionId ? 'session/load' : 'session/new';
      const sessionMeta = this.appendSystemPrompt && conn.appendSystemPromptSupported
        ? { appendSystemPrompt: this.appendSystemPrompt }
        : undefined;
      const control = await conn.rpc(method, {
        cwd: this.opts.cwd,
        mcpServers: this.mcpServers,
        ...(forkSourceId ? { sessionId: forkSourceId } : this.nativeSessionId ? { sessionId: this.nativeSessionId } : {}),
        ...(sessionMeta ? { _meta: sessionMeta } : {}),
      });
      const sessionId = forkSourceId
        ? (typeof control.sessionId === 'string' && control.sessionId !== forkSourceId ? control.sessionId : undefined)
        : (this.nativeSessionId ?? (typeof control.sessionId === 'string' ? control.sessionId : undefined));
      if (!sessionId || (control.sessionId !== undefined && control.sessionId !== sessionId)) {
        throw new Error('OnlyLoops ACP native session identity invalid');
      }
      const sameNativeSession = this.nativeSessionId === sessionId;
      this.nativeSessionId = sessionId;
      this.pendingForkFromSessionId = undefined;
      if (conn.appendSystemPromptSupported) {
        this.needsInlineSystemPromptFallback = false;
        this.systemPromptReceiptPending = false;
      } else if (this.appendSystemPrompt) {
        const receiptExists = hasOnlyLoopsSystemPromptReceipt(this.opts.sessionsDir, sessionId, this.appendSystemPrompt);
        // Fork clones the source's native history, so a matching source receipt is
        // proof for the destination too. Persist it before publishing the new ID.
        const inheritedForkReceipt = !!forkSourceId
          && hasOnlyLoopsSystemPromptReceipt(this.opts.sessionsDir, forkSourceId, this.appendSystemPrompt);
        // A reconnect in this process must not forget native success merely because
        // the durable receipt write failed. A new process lacks this proof and replays.
        const pendingNativeProof = sameNativeSession && this.systemPromptReceiptPending;
        this.needsInlineSystemPromptFallback = !receiptExists && !inheritedForkReceipt && !pendingNativeProof;
        if (receiptExists) {
          this.systemPromptReceiptPending = false;
        } else if (inheritedForkReceipt) {
          this.systemPromptReceiptPending = !recordOnlyLoopsSystemPromptReceipt(
            this.opts.sessionsDir, sessionId, this.appendSystemPrompt,
          );
        } else if (!pendingNativeProof) {
          this.systemPromptReceiptPending = false;
        }
      } else {
        this.systemPromptReceiptPending = false;
      }
      conn.sessionId = sessionId;
      // Clear pendingConfig only if no newer config update arrived while initialize/session was in flight.
      if (this.configEpoch === spawnEpoch) {
        this.pendingConfig = undefined;
      }
      this.opts.onSession?.(sessionId);
      this.emitRuntimeFromPayload(control, sessionId, conn);
      return conn;
    } catch (error) {
      if (this.conn === conn) this.conn = undefined;
      await conn.teardown(error instanceof Error ? error : new Error(String(error)), false);
      throw error;
    }
  }

  async prompt(
    content: string,
    callbacks: OnlyLoopsAcpTurnCallbacks,
    signal: AbortSignal,
    images?: readonly OnlyLoopsAcpImageBlock[],
  ): Promise<OnlyLoopsAcpResult> {
    if (this.closed) throw new Error('OnlyLoops ACP closed');
    signal.throwIfAborted();
    if (this.busy || this.promptPending) throw new Error('OnlyLoops ACP prompt already active');
    this.promptPending = true;

    const turn: ActiveTurnState = {
      prompting: false,
      finished: false,
      content: '',
      contentBytes: 0,
      toolSinceText: false,
      callbacks,
      bufferedSteers: [],
    };

    let activeConn: AcpConnection | undefined;
    let teardownPromise: Promise<void> | undefined;

    const controller: OnlyLoopsAcpController = {
      steer(text: string, steerImages?: readonly OnlyLoopsAcpImageBlock[]): Promise<boolean> {
        const trimmed = text.trim();
        const hasImages = !!(steerImages && steerImages.length > 0);
        if ((!trimmed && !hasImages) || turn.finished || signal.aborted) return Promise.resolve(false);
        const conn = activeConn ?? this.connRef();
        if (conn) {
          if (conn.closing || conn.failure || conn.dead) return Promise.resolve(false);
          if (conn.steerCapabilityKnown && !conn.steerSupported) return Promise.resolve(false);
          if (turn.prompting && conn.sessionId) {
            return conn.sendSteer(trimmed, steerImages);
          }
        }
        return new Promise<boolean>(resolve => {
          turn.bufferedSteers.push({ content: trimmed, ...(hasImages ? { images: steerImages } : {}), resolve });
        });
      },
      connRef: () => this.conn,
    } as OnlyLoopsAcpController & { connRef: () => AcpConnection | undefined };

    const onAbort = (): void => {
      turn.finished = true;
      const conn = activeConn ?? this.conn;
      if (conn) {
        if (turn.prompting) conn.sendCancelNotification();
        conn.rejectBufferedSteers(turn);
        if (this.conn === conn) this.conn = undefined;
        teardownPromise = conn.teardown(new Error('OnlyLoops ACP cancelled'), false);
      } else {
        while (turn.bufferedSteers.length) turn.bufferedSteers.shift()!.resolve(false);
      }
    };
    signal.addEventListener('abort', onAbort, { once: true });
    callbacks.onController?.({ steer: (text, steerImages) => controller.steer(text, steerImages) });

    try {
      // Serialize prompt dispatch behind any in-flight warm config update so a combined
      // model+effort switch never races ahead of session/prompt, while keeping onController synchronous.
      if (this.configUpdatesInFlight > 0) {
        await this.configUpdateChain;
      }
      this.promptPending = false;
      if (this.closed) throw new Error('OnlyLoops ACP closed');
      signal.throwIfAborted();
      this.busy = true;

      let conn = await this.ensureConnection(turn);
      activeConn = conn;
      if (signal.aborted) throw new Error('OnlyLoops ACP cancelled');

      const flushed = await this.flushPendingConfig(conn);
      if (!flushed) {
        // Pending config could not be applied live (e.g. legacy binary); respawn with latest desired argv.
        if (this.conn === conn) this.conn = undefined;
        await conn.teardown(new Error('OnlyLoops ACP config reload'), true);
        if (signal.aborted) throw new Error('OnlyLoops ACP cancelled');
        conn = await this.ensureConnection(turn);
        activeConn = conn;
        if (signal.aborted) throw new Error('OnlyLoops ACP cancelled');
      }

      const sid = conn.sessionId!;
      this.opts.onSession?.(sid);
      callbacks.onSession?.(sid);

      turn.prompting = true;
      const inlineSystemPrompt = this.needsInlineSystemPromptFallback ? this.appendSystemPrompt : undefined;
      const effectiveContent = inlineSystemPrompt
        ? `${inlineSystemPrompt}\n\n${content}`
        : content;
      const promptPromise = conn.rpc('session/prompt', {
        sessionId: sid,
        prompt: buildPromptBlocks(effectiveContent, images, conn.imageSupported),
      }, false);
      conn.flushBufferedSteers(turn);

      const result = await promptPromise;
      if (result.stopReason !== 'end_turn') {
        throw new Error(`OnlyLoops ACP turn stopped: ${String(result.stopReason)}`);
      }
      if (inlineSystemPrompt) this.systemPromptReceiptPending = true;
      if (this.systemPromptReceiptPending && this.appendSystemPrompt) {
        this.systemPromptReceiptPending = !recordOnlyLoopsSystemPromptReceipt(
          this.opts.sessionsDir, sid, this.appendSystemPrompt,
        );
      }
      this.needsInlineSystemPromptFallback = false;
      const usage = extractOnlyLoopsUsage(result);
      return { content: turn.content, ...(usage ? { usage } : {}) };
    } catch (error) {
      // Tear down the subprocess only on transport/abort/timeout failures; keep healthy ACP connections warm across clean JSON-RPC errors.
      if (activeConn && (signal.aborted || activeConn.dead || activeConn.failure)) {
        if (this.conn === activeConn) this.conn = undefined;
        teardownPromise ??= activeConn.teardown(
          error instanceof Error ? error : new Error(String(error)),
          false,
        );
      }
      throw error;
    } finally {
      turn.finished = true;
      turn.prompting = false;
      signal.removeEventListener('abort', onAbort);
      while (turn.bufferedSteers.length) turn.bufferedSteers.shift()!.resolve(false);
      if (activeConn && activeConn.activeTurn === turn) {
        activeConn.activeTurn = undefined;
      }
      if (teardownPromise) {
        await teardownPromise;
      }
      this.promptPending = false;
      this.busy = false;
    }
  }

  private async flushPendingConfig(conn: AcpConnection): Promise<boolean> {
    const pending = this.pendingConfig;
    if (!pending) return true;
    if (!conn.sessionId || conn.dead || conn.closing || conn.failure) return false;
    if (pending.model && !conn.setModelSupported && !conn.setConfigOptionSupported) return false;
    if ((pending.effort || pending.clearEffort) && !conn.setConfigOptionSupported) return false;
    const deadline = Date.now() + CONFIG_UPDATE_TIMEOUT_MS;
    const flushEpoch = this.configEpoch;
    try {
      if (pending.model) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) return false;
        const res = conn.setModelSupported
          ? await conn.rpc('session/set_model', { sessionId: conn.sessionId, modelId: pending.model }, remaining)
          : await conn.rpc('session/set_config_option', { sessionId: conn.sessionId, configId: 'model', value: pending.model }, remaining);
        this.emitRuntimeFromPayload(res, conn.sessionId, conn);
      }
      if (pending.effort || pending.clearEffort) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) return false;
        const res = await conn.rpc('session/set_config_option', {
          sessionId: conn.sessionId,
          configId: 'reasoning_effort',
          value: pending.clearEffort ? 'default' : pending.effort!,
        }, remaining);
        this.emitRuntimeFromPayload(res, conn.sessionId, conn);
      }
      if (this.configEpoch === flushEpoch) {
        this.pendingConfig = undefined;
      }
      return true;
    } catch {
      return false;
    }
  }

  /** Hot-switch model and/or reasoning effort without restarting the ACP subprocess.
   *  - Warm idle connection: applies immediately via ACP `session/set_model` / `session/set_config_option`.
   *  - Busy turn: rejects model switches (`unavailable`), queues validated effort-only updates for next turn.
   *  - Cold idle (before Turn 1 or after teardown): stores desired flags for next spawn. */
  async updateRuntimeConfig(
    patch: { model?: string; effort?: string; clearEffort?: boolean },
  ): Promise<OnlyLoopsLiveConfigResult> {
    let result: OnlyLoopsLiveConfigResult = { status: 'error' };
    this.configUpdatesInFlight += 1;
    const run = async () => {
      result = await this.performRuntimeConfigUpdate(patch);
    };
    const next = this.configUpdateChain.then(run, run);
    this.configUpdateChain = next.catch(() => {});
    try {
      await next;
    } finally {
      this.configUpdatesInFlight -= 1;
    }
    return result;
  }

  private async performRuntimeConfigUpdate(
    patch: { model?: string; effort?: string; clearEffort?: boolean },
  ): Promise<OnlyLoopsLiveConfigResult> {
    if (this.closed) return { status: 'unavailable' };
    const nextModel = typeof patch.model === 'string' && patch.model.trim() ? patch.model.trim() : undefined;
    const rawEffort = typeof patch.effort === 'string' && patch.effort.trim() ? patch.effort.trim().toLowerCase() : undefined;
    const clearEffort = patch.clearEffort === true && !rawEffort;
    if (!nextModel && !rawEffort && !clearEffort) return { status: 'invalid' };
    if (rawEffort && !isOnlyLoopsEffort(rawEffort)) {
      return { status: 'invalid', choices: [...ONLYLOOPS_REASONING_EFFORTS] };
    }
    const nextEffort: CodexReasoningEffort | undefined = rawEffort && isOnlyLoopsEffort(rawEffort) ? rawEffort : undefined;
    if (nextModel && (nextModel.length > 256 || /[\r\n\0]/.test(nextModel))) {
      return { status: 'invalid' };
    }

    const conn = this.conn;
    const isBusy = this.busy || this.promptPending;
    const warmIdle = !isBusy && !!conn && !conn.dead && !conn.closing && !conn.failure && !!conn.sessionId;

    if (warmIdle && conn && conn.sessionId) {
      if (nextModel && !conn.setModelSupported && !conn.setConfigOptionSupported) {
        return { status: 'unavailable' };
      }
      if ((nextEffort || clearEffort) && !conn.setConfigOptionSupported) {
        return { status: 'unavailable' };
      }
      const deadline = Date.now() + CONFIG_UPDATE_TIMEOUT_MS;
      const prevModel = conn.observedModel ?? this.desiredModel ?? 'auto';
      let usedModelSetter: 'set_model' | 'set_config_option' | undefined;
      try {
        if (nextModel) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) return { status: 'error' };
          const setter = conn.setModelSupported ? 'set_model' : 'set_config_option';
          const modelRes = setter === 'set_model'
            ? await conn.rpc('session/set_model', { sessionId: conn.sessionId, modelId: nextModel }, remaining)
            : await conn.rpc('session/set_config_option', { sessionId: conn.sessionId, configId: 'model', value: nextModel }, remaining);
          this.emitRuntimeFromPayload(modelRes, conn.sessionId, conn);
          usedModelSetter = setter;
        }
        if (nextEffort || clearEffort) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) throw new Error('OnlyLoops ACP config deadline exceeded');
          const effortRes = await conn.rpc('session/set_config_option', {
            sessionId: conn.sessionId,
            configId: 'reasoning_effort',
            value: clearEffort ? 'default' : nextEffort!,
          }, remaining);
          this.emitRuntimeFromPayload(effortRes, conn.sessionId, conn);
        }
      } catch (err) {
        let rollbackFailed = false;
        if (usedModelSetter) {
          let rolledBack = false;
          const remaining = deadline - Date.now();
          if (remaining > 0 && !conn.dead && !conn.closing && !conn.failure && conn.sessionId) {
            try {
              const rbRes = usedModelSetter === 'set_model'
                ? await conn.rpc('session/set_model', { sessionId: conn.sessionId, modelId: prevModel }, remaining)
                : await conn.rpc('session/set_config_option', { sessionId: conn.sessionId, configId: 'model', value: prevModel }, remaining);
              this.emitRuntimeFromPayload(rbRes, conn.sessionId, conn);
              rolledBack = true;
            } catch {
              rolledBack = false;
            }
          }
          if (!rolledBack) {
            rollbackFailed = true;
            if (this.conn === conn) this.conn = undefined;
            await conn.teardown(new Error('OnlyLoops ACP rollback failed'), false);
          }
        }
        if (rollbackFailed) return { status: 'error' };
        if (err instanceof OnlyLoopsRpcError) {
          if (err.rpcCode === -32601) return { status: 'unavailable' };
          if (err.rpcCode === -32602) {
            return {
              status: 'invalid',
              ...(nextEffort ? { choices: [...ONLYLOOPS_REASONING_EFFORTS] } : {}),
            };
          }
        }
        return { status: 'error' };
      }
      this.configEpoch += 1;
      if (nextModel) {
        this.desiredModel = nextModel.toLowerCase() === 'auto' ? undefined : nextModel;
        if (this.pendingConfig) delete this.pendingConfig.model;
      }
      if (nextEffort) {
        this.desiredEffort = nextEffort;
        if (this.pendingConfig) { delete this.pendingConfig.effort; delete this.pendingConfig.clearEffort; }
      } else if (clearEffort) {
        this.desiredEffort = undefined;
        if (this.pendingConfig) { delete this.pendingConfig.effort; delete this.pendingConfig.clearEffort; }
      }
      if (this.pendingConfig && !this.pendingConfig.model && !this.pendingConfig.effort && !this.pendingConfig.clearEffort) {
        this.pendingConfig = undefined;
      }
      return nextModel ? { status: 'applied' } : { status: 'future_only', reason: 'cli_next_turn' };
    }

    // Busy turn: never switch models mid-turn; effort-only updates queue for the next turn
    // only when negotiated capabilities allow live config updates (or handshake is still pending).
    if (isBusy) {
      if (nextModel || clearEffort) return { status: 'unavailable' };
      if (!nextEffort) return { status: 'invalid', choices: [...ONLYLOOPS_REASONING_EFFORTS] };
      if (conn && conn.capabilitiesKnown && !conn.setConfigOptionSupported) {
        return { status: 'unavailable' };
      }
      this.configEpoch += 1;
      this.desiredEffort = nextEffort;
      this.pendingConfig = { ...this.pendingConfig, effort: nextEffort, clearEffort: undefined };
      return { status: 'future_only', reason: 'cli_next_turn' };
    }

    // Cold idle (no live ACP subprocess yet): persist desired config for the next spawn
    // without synthesizing unverified native runtime observations.
    this.configEpoch += 1;
    if (nextModel) {
      this.desiredModel = nextModel.toLowerCase() === 'auto' ? undefined : nextModel;
    }
    if (nextEffort) {
      this.desiredEffort = nextEffort;
    } else if (clearEffort) {
      this.desiredEffort = undefined;
    }
    return { status: 'future_only', reason: 'cli_next_turn' };
  }

  async close(): Promise<void> {
    this.closed = true;
    const conn = this.conn;
    this.conn = undefined;
    if (conn) {
      await conn.teardown(new Error('OnlyLoops ACP closed'), true);
    }
  }
}
