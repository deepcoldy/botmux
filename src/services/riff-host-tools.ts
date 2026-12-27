import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { botmuxCliInvocation, buildRelayHostEnv } from '../adapters/backend/sandbox.js';
import { quotedAttachments, QuotedAttachmentCountError, QuotedAttachmentLimitError } from './remote-runner-session-tool.js';
import { isStandaloneBinary } from '../core/self-spawn.js';
import { parseRiffUploadIndex } from './riff-upload-placeholder.js';
import { parseSendInvocation, validateHostSendInvocation } from '../cli/send-invocation.js';
import { parseQuotedReadOptions } from '../cli/history-read.js';

export const RIFF_HOST_TOOLS_ROUTE = '/api/riff-host-tools';
export const RIFF_HOST_BINDING_ENV = 'BOTMUX_RIFF_HOST_BINDING';
export const LOCAL_HOST_TOOLS_BINDING_FILE = 'host-tools-binding.json';
export const LOCAL_HOST_TOOLS_SOCKET_PREFIX = 'host-tools-';
export const RIFF_HOST_MAX_BYTES = 48 * 1024 * 1024;
// 24 MiB of binary data becomes 32 MiB in base64, leaving room for text
// and JSON metadata within the sandbox client's 48 MiB response limit.
export const RIFF_HOST_MAX_ATTACHMENT_BYTES = 24 * 1024 * 1024;
const OUTPUT_LIMIT = 2 * 1024 * 1024;
const DEFAULT_EXIT_DRAIN_MS = 250;
const RECEIPT_LIMIT = 1000;
const RECEIPT_TTL_MS = 7 * 24 * 60 * 60_000;
let cliSha256: string | undefined;

export interface RiffHostExecOptions {
  spawnImpl?: typeof spawn;
  exitDrainMs?: number;
  killProcessGroup?: (pid: number, signal: NodeJS.Signals) => void;
}

export interface RiffHostToolsOptions {
  cliArtifact?: {
    available?: () => boolean;
    path?: string;
    createStream?: (path: string) => Readable;
  };
}

export interface RiffHostBinding { url: string; token: string; sessionId: string; turnId: string; cliSha256?: string; socketPath?: string }
export interface RiffHostUpload { name: string; dataBase64: string }
export interface RiffHostRequest { operationId: string; argv: string[]; stdin?: string; files?: RiffHostUpload[] }
export interface RiffHostResult {
  exitCode: number; stdout: string; stderr: string;
  attachments?: Array<{ placeholder: string; name: string; type: 'image' | 'file'; dataBase64: string }>;
}
export interface RiffHostContext {
  sessionId: string; turnId: string; dispatchAttempt?: number;
  dataDir: string; env: NodeJS.ProcessEnv; cliPath?: string; workingDir?: string;
  /** A local hosted sandbox gets only the explicitly reviewed relay subset,
   * even when it bypasses the CLI and talks to the Unix socket directly. */
  surface?: 'local-hosted';
  isCurrent: () => boolean;
}

// The remote caller supplies content and supported options, never an executable,
// environment, host path, destination session or application. Requested chat
// destinations are authorized by the daemon, just like sandbox outbox sends.
const SPECS: Record<string, { sub?: string[]; values?: string; bools?: string; files?: string }> = {
  send: {
    values: '--chat-id --into --response-kind --mention --layout --expected-link --quote --as --plugin-card-action --card-json --image-mode',
    bools: '--top-level --reply-origin --to-session --mention-back --no-mention --no-auto-mention --no-quote --anyway --attention --urgent --schedule-remove-self --voice --text --card --follow-thread-at --no-follow-thread',
    files: '--content-file --card-file --images --image --files --file --videos --video-covers --completion-proposal-file',
  },
  ask: { sub: ['buttons'], values: '--options --timeout', bools: '--json --multi', files: '--questions-file' },
  auth: { sub: ['request', 'wait'], values: '--scope --request-id', bools: '--json --allow-unknown' },
  schedule: {
    sub: ['list', 'add', 'update', 'remove', 'pause', 'resume', 'run', 'calendars'],
    values: '--name --id --prompt --schedule --model --reasoning-effort --calendar --calendar-day-type --topic-title',
    bools: '--top-level --topic --new-topic --silent --follow-active', files: '--prompt-file',
  },
  history: { values: '--limit --scope --view --query --type --since --until', bools: '--with-card-json' },
  quoted: { bools: '--raw --no-download' },
  bots: { sub: ['list'], values: '--scope' },
  chat: { sub: ['create', 'members'], values: '--name --member --chat-mode --chat-id', bools: '--json' },
  project: {
    sub: ['init', 'status', 'update', 'close', 'resume'],
    values: '--title --goal --phase --focus --remaining --progress --blocker --milestone --next-milestone',
    bools: '--json --clear-blockers --clear-next-milestone',
  },
  board: {
    sub: ['guide', 'list', 'show', 'add', 'set', 'history', 'attach', 'pending'],
    values: '--view --key --state --stage --kind --repo --summary --progress --ask --option --recommend --reason --link --unlink --note --title --primary-chat --no-chat --close-when --depends-on --next-check --parent --waiting-on',
    bools: '--json --handled --receipt --clear-ask --allow-unverified-chat --dismiss-hint',
  },
  workflow: { sub: ['list', 'show', 'run', 'start', 'retry', 'cancel', 'grant'], values: '--param --reason --node', bools: '--json' },
  report: {
    values: '--into --dispatch-root --dispatch-kickoff --recipient-root --delivery --publish-to --status --progress --remaining --milestone --shared-run --shared-row --report-id',
    bools: '--top-level --legacy-dispatch', files: '--content-file --result-file',
  },
  card: { sub: ['patch'], values: '--message-id --card-json --plugin-card-action', files: '--card-file' },
  'card.stream': { sub: ['open', 'write', 'finish', 'snapshot', 'reanchor'], values: '--message-id --stream-id --element-id --summary --content', files: '--content-file', bools: '--json' },
  whiteboard: { sub: ['status'], bools: '--json' },
  tabs: { sub: ['list', 'add', 'update', 'remove', 'sort'], values: '--name --url', bools: '--json' },
  'top-notice': { sub: ['set'], bools: '--json' },
};

function words(value?: string): Set<string> { return new Set(value?.split(' ') ?? []); }

/** Positive allowlist shared by the sandbox CLI and the host socket. Keep this
 * separate from SPECS: SPECS is the much wider Riff capability surface. */
export function allowsLocalHostedHostToolRelay(argv: string[]): boolean {
  const command = argv[0] ?? '';
  if (['tabs', 'top-notice', 'card', 'report'].includes(command)) return true;
  if (command === 'bots') return argv[1] === 'list';
  if (command === 'chat') return ['create', 'members'].includes(argv[1] ?? '');
  if (command === 'workflow') return ['list', 'show', 'run'].includes(argv[1] ?? '');
  return false;
}

/** Validate both before upload on the client and again at the host boundary. */
export function riffHostFileArguments(argv: string[]): number[] {
  const nested = argv[0] === 'card' && argv[1] === 'stream';
  const spec = SPECS[nested ? 'card.stream' : argv[0] ?? ''];
  if (!spec) throw new Error('riff_host_command_unsupported');
  const values = words(spec.values), bools = words(spec.bools), files = words(spec.files);
  const paths: number[] = [];
  if (spec.sub && !spec.sub.includes(argv[nested ? 2 : 1] ?? '')) throw new Error('riff_host_subcommand_unsupported');
  for (let i = spec.sub ? (nested ? 3 : 2) : 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith('-')) {
      if (argv[0] === 'board' && argv[1] === 'attach' && i >= 3) paths.push(i);
      continue;
    }
    const [flag, ...inline] = arg.split('=');
    if (flag === '--help' || flag === '-h') continue;
    if (bools.has(flag!)) {
      if (inline.length && !['--attention', '--urgent'].includes(flag!)) throw new Error('riff_host_invalid_flag');
      continue;
    }
    if (!values.has(flag!) && !files.has(flag!)) throw new Error(`riff_host_flag_unsupported:${flag}`);
    if (files.has(flag!) && inline.length) throw new Error('riff_host_file_flag_requires_separate_value');
    if (!inline.length) {
      if (++i >= argv.length || argv[i]!.startsWith('--')) throw new Error('riff_host_missing_flag_value');
      if (files.has(flag!)) paths.push(i);
    }
    const value = inline.length ? inline.join('=') : argv[i]!;
    if (flag === '--into' && !/^om_[A-Za-z0-9_-]{1,128}$/.test(value)) throw new Error('riff_host_invalid_into');
  }
  return paths;
}

export function parseRiffHostRequest(raw: unknown, surface?: RiffHostContext['surface']): RiffHostRequest {
  const r = raw as RiffHostRequest;
  if (!r || typeof r !== 'object' || typeof r.operationId !== 'string' || !/^[a-zA-Z0-9_-]{8,100}$/.test(r.operationId)
    || !Array.isArray(r.argv) || r.argv.length > 150 || !r.argv.every(v => typeof v === 'string' && v.length < OUTPUT_LIMIT && !v.includes('\0'))
    || (r.stdin !== undefined && typeof r.stdin !== 'string')
    || (r.files !== undefined && (!Array.isArray(r.files) || r.files.length > 16))) throw new Error('riff_host_request_invalid');
  const paths = riffHostFileArguments(r.argv);
  for (const file of r.files ?? []) {
    if (!file || typeof file.name !== 'string' || !/^[\w. -]{1,180}$/.test(file.name) || file.name === '.' || file.name === '..'
      || typeof file.dataBase64 !== 'string' || file.dataBase64.length > 32 * 1024 * 1024
      || Buffer.from(file.dataBase64, 'base64').toString('base64') !== file.dataBase64) throw new Error('riff_host_upload_invalid');
  }
  const used = new Set<number>();
  for (const i of paths) {
    const index = parseRiffUploadIndex(r.argv[i]!);
    if (index === undefined || !r.files?.[index]) throw new Error('riff_host_upload_missing');
    used.add(index);
  }
  if (used.size !== (r.files?.length ?? 0)) throw new Error('riff_host_upload_unreferenced');
  if (surface === 'local-hosted' && !allowsLocalHostedHostToolRelay(r.argv)) {
    throw new Error(`hosted_sandbox_command_unsupported:${r.argv.slice(0, 2).join(' ')}`);
  }
  return { operationId: r.operationId, argv: r.argv, stdin: r.stdin, files: r.files };
}

function validateRiffHostSendRequest(request: RiffHostRequest): string | null {
  if (request.argv[0] !== 'send') return null;
  const invocation = parseSendInvocation(request.argv.slice(1));
  const validated = validateHostSendInvocation(invocation, { uploads: request.files ?? [] });
  return validated.ok ? null : validated.message;
}

export async function executeRiffHostTool(
  request: RiffHostRequest,
  ctx: RiffHostContext,
  options?: RiffHostExecOptions,
): Promise<RiffHostResult> {
  parseRiffHostRequest(request, ctx.surface);
  const sendError = validateRiffHostSendRequest(request);
  if (sendError) throw new Error(sendError);
  if (!ctx.isCurrent()) throw new Error('riff_host_turn_stale');
  const dir = mkdtempSync(join(tmpdir(), 'botmux-riff-tool-'));
  try {
    const argv = [...request.argv];
    for (const i of riffHostFileArguments(argv)) {
      const index = parseRiffUploadIndex(argv[i]!);
      if (index === undefined) throw new Error('riff_host_upload_missing');
      const file = request.files![index]!;
      const path = join(dir, `${index}-${basename(file.name)}`);
      writeFileSync(path, Buffer.from(file.dataBase64, 'base64'), { mode: 0o600 });
      argv[i] = path;
    }
    if (argv[0] === 'quoted') argv.push('--remote-runner-session-tool');
    // Batch quoted exits 1 for per-id errors while still printing the
    // successful messages and their downloaded attachments; package those too.
    const quotedBatch = argv[0] === 'quoted' && (() => {
      try { return parseQuotedReadOptions(argv.slice(1)).batch; } catch { return false; }
    })();
    if (argv[0] === 'schedule' && argv[1] === 'add') {
      if (!ctx.workingDir) throw new Error('riff_host_working_directory_unavailable');
      argv.push('--workdir', ctx.workingDir);
    }
    const env = buildRelayHostEnv(ctx.env);
    delete env[RIFF_HOST_BINDING_ENV];
    env.BOTMUX_HOST_RELAY_AUTHORIZED = '1';
    env.BOTMUX_SESSION_ID = ctx.sessionId;
    env.BOTMUX_TURN_ID = ctx.turnId;
    env.SESSION_DATA_DIR = ctx.dataDir;
    if (ctx.dispatchAttempt !== undefined) env.BOTMUX_DISPATCH_ATTEMPT = String(ctx.dispatchAttempt);
    else delete env.BOTMUX_DISPATCH_ATTEMPT;
    const invocation = botmuxCliInvocation(ctx.cliPath);
    const spawnImpl = options?.spawnImpl ?? spawn;
    const exitDrainMs = options?.exitDrainMs ?? DEFAULT_EXIT_DRAIN_MS;
    const killGroup = options?.killProcessGroup ?? ((pid: number, signal: NodeJS.Signals) => {
      process.kill(-pid, signal);
    });
    const detached = process.platform !== 'win32';
    return await new Promise<RiffHostResult>((resolve) => {
      const child = spawnImpl(invocation.command, [...invocation.args, ...argv], {
        env,
        cwd: dir,
        stdio: ['pipe', 'pipe', 'pipe'],
        ...(detached ? { detached: true } : {}),
      });
      let stdout = '', stderr = '', failed = false, settled = false;
      let exitDrainTimer: ReturnType<typeof setTimeout> | undefined;
      const outDecoder = new StringDecoder('utf8'), errDecoder = new StringDecoder('utf8');
      const killChild = () => {
        if (detached && typeof child.pid === 'number' && child.pid > 0) {
          try {
            killGroup(child.pid, 'SIGKILL');
            return;
          } catch {
            // Fall back to direct kill if the process group is gone or unavailable.
          }
        }
        try { child.kill('SIGKILL'); } catch { /* ignore already-exited child */ }
      };
      const fail = () => { failed = true; killChild(); };
      const append = (old: string, text: string): string => {
        if (failed) return old;
        const next = old + text;
        if (Buffer.byteLength(next) > OUTPUT_LIMIT) { fail(); return old; }
        return next;
      };
      child.stdout?.on('error', () => {});
      child.stderr?.on('error', () => {});
      child.stdout?.on('data', bytes => { stdout = append(stdout, outDecoder.write(bytes)); });
      child.stderr?.on('data', bytes => { stderr = append(stderr, errDecoder.write(bytes)); });
      const deadline = setTimeout(fail, argv[0] === 'ask' ? 61 * 60_000 : 6 * 60_000);
      deadline.unref?.();
      const fence = setInterval(() => { if (!ctx.isCurrent()) fail(); }, 100);
      fence.unref?.();
      const finish = (code: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        clearInterval(fence);
        if (exitDrainTimer !== undefined) {
          clearTimeout(exitDrainTimer);
          exitDrainTimer = undefined;
        }
        stdout += outDecoder.end(); stderr += errDecoder.end();
        try {
          const packaged = argv[0] === 'quoted' && !failed && (code === 0 || (code === 1 && quotedBatch))
            ? quotedAttachments(stdout, env, RIFF_HOST_MAX_ATTACHMENT_BYTES) : { stdout };
          resolve({ exitCode: failed || code === null ? 1 : code, stdout: packaged.stdout,
            stderr: failed ? 'riff_host_execution_unknown; do not repeat this operation automatically' : stderr,
            ...('attachments' in packaged ? { attachments: packaged.attachments } : {}) });
        } catch (error) {
          let diagnostic = 'riff_host_attachment_invalid';
          if (error instanceof QuotedAttachmentLimitError) {
            diagnostic = `riff_host_attachment_too_large: ${error.actualBytes} bytes > ${error.limitBytes} bytes; reduce the attachment size`;
          } else if (error instanceof QuotedAttachmentCountError) {
            diagnostic = `riff_host_attachment_too_many: ${error.actualCount} > ${error.limitCount}; request fewer message ids or add --no-download`;
          } else {
            // Expose filesystem failure categories without leaking host paths.
            const code = (error as NodeJS.ErrnoException | null)?.code;
            if (typeof code === 'string' && /^(ENOENT|EACCES|EPERM|EIO|ENOTDIR|ELOOP)$/.test(code)) {
              diagnostic = `riff_host_attachment_read_failed: ${code}`;
            }
          }
          resolve({ exitCode: 1, stdout: '', stderr: diagnostic });
        }
      };
      child.on('error', () => {
        failed = true;
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(null);
      });
      child.once('exit', (code) => {
        if (settled || exitDrainTimer !== undefined) return;
        exitDrainTimer = setTimeout(() => {
          exitDrainTimer = undefined;
          if (settled) return;
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(code);
        }, exitDrainMs);
        exitDrainTimer.unref?.();
      });
      child.once('close', finish);
      child.stdin?.on('error', () => {});
      child.stdin?.end(request.stdin ?? '');
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

interface Operation { fingerprint: string; turnId: string; result?: RiffHostResult }

/** One worker-owned gateway. A fresh capability is issued at each dispatch;
 * completed/running receipts are persisted before replying, including unknown
 * outcomes after a crash. Replaying an operation id never re-executes it. */
export class RiffHostTools {
  private binding?: RiffHostBinding;
  private context?: RiffHostContext;
  private readonly operations = new Map<string, Promise<void>>();
  constructor(
    private readonly execute: (request: RiffHostRequest, ctx: RiffHostContext) => Promise<RiffHostResult> = executeRiffHostTool,
    private readonly options: RiffHostToolsOptions = {},
  ) {}

  bind(url: string, context: RiffHostContext): RiffHostBinding {
    this.context = context;
    this.binding = { url, token: randomBytes(32).toString('base64url'), sessionId: context.sessionId, turnId: context.turnId };
    // Riff's sandbox CLI runs on Linux x64; a macOS/ARM host executable is
    // not an installable sandbox artifact. Those hosts keep the npm setup path.
    const artifactAvailable = this.options.cliArtifact?.available
      ?? (() => isStandaloneBinary() && process.platform === 'linux' && process.arch === 'x64');
    if (artifactAvailable()) {
      const artifactPath = this.options.cliArtifact?.path ?? process.execPath;
      if (this.options.cliArtifact?.path) {
        this.binding.cliSha256 = createHash('sha256').update(readFileSync(artifactPath)).digest('hex');
      } else {
        cliSha256 ??= createHash('sha256').update(readFileSync(artifactPath)).digest('hex');
        this.binding.cliSha256 = cliSha256;
      }
    }
    this.sweep(context);
    return this.binding;
  }

  private sweep(ctx: RiffHostContext): number {
    const directory = join(ctx.dataDir, 'sessions', ctx.sessionId, 'riff-host-operations');
    // Maintenance must never prevent task delivery. An unreadable directory is
    // conservatively full: new operations fail closed until storage recovers.
    try { mkdirSync(directory, { recursive: true, mode: 0o700 }); } catch { return RECEIPT_LIMIT; }
    let names: string[];
    try { names = readdirSync(directory).filter(n => /^[a-f0-9]{64}\.json$/.test(n)); } catch { return RECEIPT_LIMIT; }
    let retained = names.length;
    const entries: Array<{ path: string; mtime: number }> = [];
    for (const name of names) {
      const path = join(directory, name);
      try { entries.push({ path, mtime: statSync(path).mtimeMs }); }
      catch (err) {
        // The daemon's orphan sweep may remove a directory after readdir.
        // Other stat failures still count toward the limit and are not deleted.
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') retained--;
      }
    }
    entries.sort((a, b) => a.mtime - b.mtime);
    for (const entry of entries) {
      if (this.operations.has(entry.path)) continue;
      if (Date.now() - entry.mtime <= RECEIPT_TTL_MS && retained < RECEIPT_LIMIT) continue;
      let op: Operation;
      try { op = JSON.parse(readFileSync(entry.path, 'utf8')); } catch { continue; }
      // A current-turn receipt is never evicted: replay must not execute twice.
      if (op.turnId === ctx.turnId) continue;
      if (Date.now() - entry.mtime > RECEIPT_TTL_MS || retained >= RECEIPT_LIMIT) {
        try { rmSync(entry.path, { force: true }); retained--; } catch { /* retry on a later sweep */ }
      }
    }
    return retained;
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
    const b = this.binding, ctx = this.context;
    // Dashboard terminal proxies deliberately strip browser Authorization.
    // This independent capability survives that hop and grants no terminal access.
    const token = req.headers['x-riff-host-token'] ?? req.headers.authorization?.replace(/^Bearer /, '');
    if (!b || !ctx || !ctx.isCurrent() || typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)
      || token.length !== b.token.length || !timingSafeEqual(Buffer.from(token), Buffer.from(b.token))) { json(403, { error: 'riff_host_turn_unavailable' }); return; }
    if (req.method === 'GET' && new URL(req.url!, 'http://localhost').searchParams.get('artifact') === 'cli') {
      const artifactAvailable = this.options.cliArtifact?.available ?? isStandaloneBinary;
      const artifactPath = this.options.cliArtifact?.path ?? process.execPath;
      if (!b.cliSha256 || !artifactAvailable()) { json(404, { error: 'riff_host_cli_artifact_unavailable' }); return; }
      let size: number;
      try { size = statSync(artifactPath).size; } catch { json(404, { error: 'riff_host_cli_artifact_unavailable' }); return; }
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store', 'content-length': size });
      const stream = (this.options.cliArtifact?.createStream ?? createReadStream)(artifactPath);
      stream.on('error', () => { if (!res.destroyed) res.destroy(); });
      res.once('close', () => { if (!res.writableEnded) stream.destroy(); });
      stream.pipe(res);
      return;
    }
    try {
      let request: RiffHostRequest | undefined;
      let operationId: string;
      if (req.method === 'POST') {
        req.setTimeout(15_000, () => req.destroy());
        let length = 0; const chunks: Buffer[] = [];
        for await (const chunk of req) { length += chunk.length; if (length > RIFF_HOST_MAX_BYTES) throw new Error('riff_host_request_too_large'); chunks.push(chunk); }
        request = parseRiffHostRequest(JSON.parse(Buffer.concat(chunks).toString('utf8')), ctx.surface);
        const sendError = validateRiffHostSendRequest(request);
        if (sendError) { json(400, { error: sendError }); return; }
        req.setTimeout(0);
        operationId = request.operationId;
      } else if (req.method === 'GET') {
        operationId = new URL(req.url!, 'http://localhost').searchParams.get('operationId') ?? '';
        if (!/^[a-zA-Z0-9_-]{8,100}$/.test(operationId)) throw new Error('riff_host_operation_invalid');
      } else { json(405, { error: 'method_not_allowed' }); return; }
      if (!ctx.isCurrent() || this.binding !== b) { json(409, { error: 'riff_host_turn_stale' }); return; }
      const directory = join(ctx.dataDir, 'sessions', ctx.sessionId, 'riff-host-operations');
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const key = createHash('sha256').update(operationId).digest('hex');
      const path = join(directory, `${key}.json`);
      let op: Operation | undefined;
      try {
        op = JSON.parse(readFileSync(path, 'utf8'));
        if (!op || typeof op.turnId !== 'string' || !/^[a-f0-9]{64}$/.test(op.fingerprint)) throw new Error('invalid receipt');
      } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('riff_host_receipt_unreadable'); }
      const fingerprint = request ? createHash('sha256').update(JSON.stringify(request)).digest('hex') : undefined;
      if (op && (op.turnId !== ctx.turnId || (fingerprint && op.fingerprint !== fingerprint))) { json(409, { error: 'riff_host_operation_conflict' }); return; }
      if (!op && request) {
        if (this.operations.size >= 16 || this.sweep(ctx) >= RECEIPT_LIMIT) { json(429, { error: 'riff_host_busy' }); return; }
        op = { fingerprint: fingerprint!, turnId: ctx.turnId };
        atomicWriteFileSync(path, JSON.stringify(op), { mode: 0o600, durable: true, followTargetSymlink: false });
        const receipt = op;
        const running = Promise.resolve().then(() => this.execute(request!, ctx)).then(result => {
          receipt.result = result;
          atomicWriteFileSync(path, JSON.stringify(receipt), { mode: 0o600, durable: true, followTargetSymlink: false });
        }).catch(() => {
          receipt.result = { exitCode: 1, stdout: '', stderr: 'riff_host_execution_unknown; do not repeat automatically' };
          try { atomicWriteFileSync(path, JSON.stringify(receipt), { mode: 0o600, durable: true, followTargetSymlink: false }); } catch { /* existing running receipt fails closed */ }
        }).finally(() => { this.operations.delete(path); });
        this.operations.set(path, running);
      }
      if (!op) { json(404, { error: 'riff_host_operation_not_found' }); return; }
      if (op.result) json(200, { state: 'completed', result: op.result });
      else if (this.operations.has(path)) json(202, { state: 'running' });
      else json(409, { error: 'riff_host_execution_unknown' });
    } catch (error) { json(400, { error: error instanceof Error ? error.message : 'riff_host_request_invalid' }); }
  }
}
