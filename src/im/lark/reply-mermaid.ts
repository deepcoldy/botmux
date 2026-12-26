import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { access, mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import MarkdownIt from 'markdown-it';
import { detectImageFormat } from '../../core/attachment-image-format.js';
import { mermaidSettings, type MermaidInput } from '../../services/reply-mermaid-settings.js';
import { atomicWriteFile } from '../../utils/atomic-write.js';
import { FileLockTimeoutError, withFileLock } from '../../utils/file-lock.js';
import { FEISHU_IMG_KEY } from './card-markdown-image-references.js';

const parser = new MarkdownIt({ html: false, linkify: false });
const HOUR = 3_600_000;
const LEGACY_TTL = 7 * 24 * HOUR;
const MAX_PNG = 8 * 1024 * 1024;

interface MermaidOptions {
  appId: string;
  dataDir: string;
  upload: (png: Buffer, signal: AbortSignal) => Promise<string>;
  owns: () => boolean;
  render?: (source: string, signal: AbortSignal) => Promise<Buffer>;
  settings?: MermaidInput;
  /** Per-delivery layout metadata. Never encode widths in the cache or the original reply. */
  mermaidWidths?: Map<string, number>;
  timeoutMs?: number;
}

function rendererPaths() {
  const root = join(homedir(), '.local', 'share', 'mermaid-cli');
  const bwrap = existsSync('/usr/bin/bwrap') ? '/usr/bin/bwrap' : join(root, 'bin', 'bwrap');
  return { root, bwrap };
}

/** Untrusted diagrams. No network, no host home/workspace, no shell, no
 * inherited credentials, no writable bind mounts. Never retry outside bwrap.
 * Only a dedicated installation and system runtime/fonts enter the namespace. */
export function renderMermaidPng(source: string, signal: AbortSignal): Promise<Buffer> {
  const { root, bwrap } = rendererPaths();
  const args = [
    '--unshare-all', '--die-with-parent', '--new-session', '--clearenv',
    // Chrome refuses to start as root even inside a namespace; run as an
    // unprivileged uid (maps to the caller outside the user namespace).
    '--uid', '1000', '--gid', '1000',
    '--ro-bind', '/usr/bin/node', '/usr/bin/node',
    ...['/usr/lib', '/usr/lib64', '/lib', '/lib64', '/usr/share/fonts', '/etc/fonts',
      '/usr/share/fontconfig', '/etc/ld.so.cache', '/usr/share/nodejs'].flatMap(path => ['--ro-bind-try', path, path]),
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    '--ro-bind', join(root, 'node_modules'), '/app/node_modules',
    '--ro-bind', join(root, 'browser'), '/app/browser',
    '--ro-bind-try', join(root, 'runtime'), '/app/runtime',
    '--setenv', 'HOME', '/tmp', '--setenv', 'PATH', '/usr/bin',
    '--setenv', 'LANG', 'C.UTF-8', '--setenv', 'PUPPETEER_CACHE_DIR', '/app/browser',
    '--setenv', 'LD_LIBRARY_PATH', '/app/runtime/usr/lib/x86_64-linux-gnu',
    '--chdir', '/tmp', '/usr/bin/node', '/app/node_modules/.bin/mmdc',
    '--quiet', '-i', '-', '-o', '-', '-e', 'png', '-s', '2', '-b', 'white',
  ];
  return new Promise((resolve, reject) => {
    const child = execFile(bwrap, args, {
      cwd: '/', env: {}, encoding: 'buffer', maxBuffer: MAX_PNG, signal, killSignal: 'SIGKILL',
    }, (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin?.on('error', () => { /* early renderer exit is reported by execFile */ });
    child.stdin?.end(source);
  });
}

// CLI sends and automatic forwards run in different processes. Share two
// renderer slots, but never share provider keys across app identities.
async function withRendererSlot(dir: string, signal: AbortSignal, run: () => Promise<Buffer>) {
  for (let n = 0; n < 2; n++) {
    try {
      return await withFileLock(join(dir, 'slot-' + n), run, { maxWaitMs: 0, signal });
    } catch (error) {
      if (!(error instanceof FileLockTimeoutError)) throw error;
    }
  }
}

// One probe per daemon at a time, using the same renderer slots as real replies.
// Only fixed status codes reach the Dashboard. No diagram, path, stderr or credentials.
type ProbeResult = { status: 'ready' | 'unsupported' | 'missing' | 'busy' | 'failed' | 'timeout'; missing: string[] };
let probe: Promise<ProbeResult> | undefined;
export function checkMermaidDependencies(dataDir: string): Promise<ProbeResult> {
  if (probe) return probe;
  probe = probeRenderer(dataDir).finally(() => { probe = undefined; });
  return probe;
}

async function probeRenderer(dataDir: string): Promise<ProbeResult> {
  const missing: string[] = [];
  if (process.platform !== 'linux') return { status: 'unsupported', missing };
  const { root, bwrap } = rendererPaths();
  for (const [name, file] of [
    ['Node.js', '/usr/bin/node'], ['bubblewrap', bwrap],
    ['Mermaid CLI', join(root, 'node_modules/.bin/mmdc')], ['Chrome', join(root, 'browser')],
  ] as const) {
    try { await access(file, constants.X_OK); } catch { missing.push(name); }
  }
  if (missing.length) return { status: 'missing', missing };
  const signal = AbortSignal.timeout(8_000);
  try {
    const dir = join(dataDir, 'mermaid-images');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const png = await withRendererSlot(dir, signal, () => renderMermaidPng('graph LR\nA[开始] --> B[完成]', signal));
    if (signal.aborted) return { status: 'timeout', missing };
    if (!png) return { status: 'busy', missing };
    return { status: detectImageFormat(png)?.extension === '.png' ? 'ready' : 'failed', missing };
  } catch {
    return { status: signal.aborted ? 'timeout' : 'failed', missing };
  }
}

async function imageFor(source: string, opts: MermaidOptions, signal: AbortSignal, ttl: number): Promise<string | undefined> {
  const dir = join(opts.dataDir, 'mermaid-images');
  // Direct-mapped slots bound cache size even across short-lived CLI sends.
  // Only cache the digest, expiry and image key, never the source or PNG.
  const hash = createHash('sha256').update(JSON.stringify([1, opts.appId, source])).digest('hex');
  const path = join(dir, hash.slice(0, 3) + '.json');
  if (ttl > 0) {
    try {
      const entry = JSON.parse(await readFile(path, 'utf8'));
      // A shorter setting also limits existing entries. Older entries had a fixed 7-day TTL.
      const created = entry.created ?? (entry.expires - LEGACY_TTL);
      const now = Date.now();
      if (entry.hash === hash && Number.isFinite(created) && Number.isFinite(entry.expires)
        && created <= now && now < Math.min(entry.expires, created + ttl)
        && typeof entry.key === 'string' && FEISHU_IMG_KEY.test(entry.key)) return entry.key;
    } catch { /* missing or damaged entry */ }
  }
  if (signal.aborted || !opts.owns()) return;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const png = await withRendererSlot(dir, signal, () => (opts.render ?? renderMermaidPng)(source, signal));
  if (!png || png.length > MAX_PNG || detectImageFormat(png)?.extension !== '.png'
    || signal.aborted || !opts.owns()) return;
  const key = await opts.upload(png, signal);
  if (signal.aborted || !opts.owns() || !FEISHU_IMG_KEY.test(key)) return;
  // Disabling the cache while the renderer is busy also prevents a late write.
  const writeTtl = Math.min(ttl, mermaidSettings(opts.settings).replyCardMermaidCacheHours * HOUR);
  if (writeTtl > 0) {
    const created = Date.now();
    await atomicWriteFile(path, JSON.stringify({ hash, key, created, expires: created + writeTtl }),
      { mode: 0o600, followTargetSymlink: false }).catch(() => {});
  }
  return key;
}

/** Only the assistant's final card copy. Top-level, explicitly closed fences
 * only: examples in code, lists, quotes and unfinished blocks remain literal. */
export async function renderReplyMermaid(markdown: string, opts: MermaidOptions): Promise<string> {
  // CommonMark counts bare CR as a newline too. Don't apply line offsets
  // computed with different boundaries to the original string.
  if (process.platform !== 'linux' || !/mermaid/i.test(markdown) || markdown.length > 128 * 1024
    || /\r(?!\n)/.test(markdown)) return markdown;
  const limits = mermaidSettings(opts.settings);
  const controller = new AbortController();
  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? limits.replyCardMermaidTimeoutSeconds * 1000);
  try {
    const lines = markdown.split(/(?<=\n)/);
    const ranges: { start: number; end: number; source: string }[] = [];
    const results = new Map<string, string | undefined>();
    for (const token of parser.parse(markdown, {})) {
      if (token.type !== 'fence' || token.level !== 0 || !token.map || token.info.trim().toLowerCase() !== 'mermaid') continue;
      const [start, end] = token.map;
      const close = lines[end - 1]?.trimEnd().replace(/^ {0,3}/, '') ?? '';
      const source = token.content;
      if (!close.startsWith(token.markup) || close !== token.markup[0]!.repeat(close.length)
        || !source.trim() || Buffer.byteLength(source) > 16 * 1024
        || /^\s*---|%%\s*\{|(?:https?|file|data|javascript):|<\s*(?:img|image|script|iframe)\b/i.test(source)) continue;
      if (!results.has(source) && results.size >= limits.replyCardMermaidMaxDiagrams) continue;
      results.set(source, undefined);
      ranges.push({ start, end, source });
    }
    if (!ranges.length || !opts.owns()) return markdown;
    const queue = results.keys();
    const worker = async () => {
      for (const source of queue) {
        if (signal.aborted) return;
        const key = await imageFor(source, opts, signal, limits.replyCardMermaidCacheHours * HOUR).catch(() => undefined);
        if (!signal.aborted) results.set(source, key);
      }
    };
    // A stalled upload also must not hold the answer open indefinitely.
    await Promise.race([
      Promise.all([worker(), worker()]),
      new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true })),
    ]);
    if (!opts.owns()) return markdown;
    const width = mermaidSettings(opts.settings).replyCardMermaidMaxWidth;
    for (const { start, end, source } of ranges.reverse()) {
      const key = results.get(source);
      if (!key) continue;
      const sized = width > 0 && opts.mermaidWidths;
      if (sized) sized.set(key, width);
      const image = sized ? `![Mermaid](${key})` : `![](${key})`;
      lines.splice(start, end - start, image + (lines[end - 1]!.endsWith('\n') ? '\n' : ''));
    }
    return lines.join('');
  } catch {
    return markdown;
  } finally {
    clearTimeout(timer);
  }
}
