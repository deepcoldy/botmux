import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { larkToolChildEnv, type LarkToolBinding } from './lark-tool-binding.js';
import type { ProtectedResultObject } from '../services/protected-result-read-authorization.js';

export const LARK_TOOL_EXECUTE_ROUTE = 'lark-tool-execute';
export const PROTECTED_LARK_TIMEOUT_MS = 20_000;
export const PROTECTED_LARK_MAX_OUTPUT_BYTES = 1024 * 1024;

export interface ProtectedLarkToolRequest {
  readonly kind: 'docs.fetch' | 'calendar.agenda' | 'message.detail' | 'message.history' | 'base.get' | 'base.tables' | 'base.records';
  readonly argv: readonly string[];
  readonly objects: readonly Readonly<ProtectedResultObject>[];
  readonly documentKind?: 'docx' | 'wiki';
  readonly calendarId?: string;
  readonly chatId?: string;
  readonly startTime?: string;
  readonly endTime?: string;
  readonly order?: 'asc' | 'desc';
  readonly pageSize?: number;
  readonly baseToken?: string;
  readonly tableId?: string;
  readonly offset?: number;
  readonly limit?: number;
}

export interface ProtectedLarkToolResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface ProtectedLarkToolRunOptions {
  env: NodeJS.ProcessEnv;
  cwd: string;
  signal: AbortSignal;
  maxOutputBytes: number;
}

export interface ProtectedLarkToolInput {
  argv: unknown;
  binding: LarkToolBinding;
  identity: { mode: 'user'; credential: string; appId?: string; brand?: 'feishu' | 'lark' };
  authorize: (request: ProtectedLarkToolRequest) => boolean | Promise<boolean>;
  protectOutput: (input: { request: ProtectedLarkToolRequest; stdout: string }) => boolean | Promise<boolean>;
  runner?: (binary: string, argv: readonly string[], options: ProtectedLarkToolRunOptions) => Promise<ProtectedLarkToolResult>;
  readMessage?: (request: ProtectedLarkToolRequest, options: { signal: AbortSignal }) => Promise<ProtectedLarkToolResult>;
}

const UNSUPPORTED = 'protected_lark_tool_unsupported';
const DENIED = 'protected_lark_tool_denied';
const FAILED = 'protected_lark_tool_failed';
const IDENTIFIER = /^[A-Za-z0-9_-]{1,200}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

function unsupported(): never { throw new Error(UNSUPPORTED); }

function documentObject(value: string): { id: string; kind: 'docx' | 'wiki' } {
  if (IDENTIFIER.test(value)) return { id: value, kind: 'docx' };
  let url: URL;
  try { url = new URL(value); } catch { return unsupported(); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash
    || !/^(?:[a-z0-9-]+\.)?(?:feishu\.cn|larksuite\.com)$/.test(url.hostname)) return unsupported();
  const match = /^\/(docx|wiki)\/([A-Za-z0-9_-]{1,200})\/?$/.exec(url.pathname);
  if (!match) return unsupported();
  return { id: match[2], kind: match[1] as 'docx' | 'wiki' };
}

/** Bounded compatibility subset: JSON output only; no jq/pretty/table/CSV,
 * profiles, raw APIs, file output/downloads, watch, arbitrary ranges or writes.
 * IM shortcuts require a host production-client adapter, never CLI execution. */
export function parseProtectedLarkToolRequest(argv: unknown, _binding: Pick<LarkToolBinding, 'defaultAs'>): ProtectedLarkToolRequest {
  if (!Array.isArray(argv) || argv.length < 2 || argv.length > 40
    || argv.some(value => typeof value !== 'string' || value.length > 2048 || /[\x00-\x1f\x7f]/.test(value))) return unsupported();
  const words: string[] = [];
  const flags = new Map<string, string>();
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] as string;
    if (!arg.startsWith('-')) { words.push(arg); continue; }
    const match = /^(--[a-z][a-z-]*)(?:=(.*))?$/.exec(arg);
    if (!match || flags.has(match[1])) return unsupported();
    const name = match[1];
    let value = match[2];
    if (name === '--json') {
      if (value !== undefined) return unsupported();
      value = 'true';
    } else if (value === undefined) {
      value = argv[++index];
      if (typeof value !== 'string' || value.startsWith('-')) return unsupported();
    }
    if (!value) return unsupported();
    flags.set(name, value);
  }
  if (words.length !== 2 || flags.has('--as') && flags.get('--as') !== 'user'
    || flags.has('--format') && flags.get('--format') !== 'json'
    || flags.has('--json') && flags.has('--format')) return unsupported();
  const command = words.join(' ');
  let kind: ProtectedLarkToolRequest['kind'];
  let allowed: string[];
  if (command === 'docs +fetch') {
    kind = 'docs.fetch'; allowed = ['--doc', '--scope', '--detail', '--doc-format', '--lang'];
  } else if (command === 'calendar +agenda') {
    kind = 'calendar.agenda'; allowed = ['--calendar-id', '--start', '--end'];
  } else if (command === 'im +messages-mget') {
    kind = 'message.detail'; allowed = ['--message-ids'];
  } else if (command === 'im +chat-messages-list') {
    kind = 'message.history'; allowed = ['--chat-id', '--start', '--end', '--order', '--page-size'];
  } else if (command === 'base +base-get') {
    kind = 'base.get'; allowed = ['--base-token'];
  } else if (command === 'base +table-list') {
    kind = 'base.tables'; allowed = ['--base-token', '--offset', '--limit'];
  } else if (command === 'base +record-list') {
    kind = 'base.records'; allowed = ['--base-token', '--table-id', '--offset', '--limit'];
  } else return unsupported();
  if ([...flags.keys()].some(name => !['--as', '--format', '--json', ...allowed].includes(name))) return unsupported();
  const objects: ProtectedResultObject[] = [];
  let documentKind: 'docx' | 'wiki' | undefined;
  let calendarId: string | undefined;
  let chatId: string | undefined;
  let baseToken: string | undefined;
  let tableId: string | undefined;
  let offset: number | undefined;
  let limit: number | undefined;
  if (kind.startsWith('base.')) {
    baseToken = flags.get('--base-token');
    if (!baseToken || !/^[A-Za-z0-9_-]{4,200}$/.test(baseToken)) return unsupported();
    objects.push({ kind: 'document', id: baseToken });
    if (kind === 'base.records') {
      tableId = flags.get('--table-id');
      if (!tableId || !/^tbl[A-Za-z0-9_-]{1,197}$/.test(tableId)) return unsupported();
    }
    if (kind !== 'base.get') {
      const offsetText = flags.get('--offset') ?? '0';
      const limitText = flags.get('--limit') ?? (kind === 'base.tables' ? '50' : '100');
      offset = Number(offsetText); limit = Number(limitText);
      if (!/^(?:0|[1-9][0-9]*)$/.test(offsetText) || !Number.isSafeInteger(offset)
        || !/^[1-9][0-9]*$/.test(limitText) || !Number.isSafeInteger(limit)
        || limit > (kind === 'base.tables' ? 100 : 200)) return unsupported();
      flags.set('--offset', String(offset)); flags.set('--limit', String(limit));
    }
  }
  if (kind === 'docs.fetch') {
    const doc = documentObject(flags.get('--doc') ?? '');
    objects.push({ kind: 'document', id: doc.id }); documentKind = doc.kind;
    for (const [flag, choices] of [
      ['--scope', ['full', 'outline']], ['--detail', ['simple', 'with-ids', 'full']],
      ['--doc-format', ['xml', 'markdown', 'im-markdown']],
    ] as const) {
      if (flags.has(flag) && !(choices as readonly string[]).includes(flags.get(flag)!)) return unsupported();
    }
    if (flags.has('--lang') && !/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/.test(flags.get('--lang')!)) return unsupported();
  }
  if (kind === 'calendar.agenda') {
    calendarId = flags.get('--calendar-id') ?? 'primary';
    if (!/^[A-Za-z0-9_@.-]{1,200}$/.test(calendarId) || calendarId.startsWith('.')) return unsupported();
  }
  for (const name of ['--start', '--end']) {
    if (flags.has(name) && (!ISO_TIME.test(flags.get(name)!) || !Number.isFinite(Date.parse(flags.get(name)!)))) return unsupported();
  }
  if (flags.has('--start') && flags.has('--end') && Date.parse(flags.get('--end')!) <= Date.parse(flags.get('--start')!)) return unsupported();
  if (kind === 'message.detail') {
    const ids = (flags.get('--message-ids') ?? '').split(',');
    if (ids.length > 50 || ids.some(id => !/^om_[A-Za-z0-9_-]{1,200}$/.test(id))) return unsupported();
    objects.push(...[...new Set(ids)].map(id => ({ kind: 'message' as const, id })));
  }
  if (kind === 'message.history') {
    chatId = flags.get('--chat-id');
    if (!chatId || !/^oc_[A-Za-z0-9_-]{1,200}$/.test(chatId)
      || flags.has('--order') && !['asc', 'desc'].includes(flags.get('--order')!)
      || flags.has('--page-size') && !/^(?:[1-9]|[1-4][0-9]|50)$/.test(flags.get('--page-size')!)) return unsupported();
  }
  const canonical = [...words];
  for (const name of allowed) if (flags.has(name)) canonical.push(name, flags.get(name)!);
  canonical.push('--format', 'json', '--as', 'user');
  return Object.freeze({ kind, argv: Object.freeze(canonical),
    objects: Object.freeze(objects.map(object => Object.freeze(object))),
    ...(flags.has('--start') ? { startTime: flags.get('--start') } : {}),
    ...(flags.has('--end') ? { endTime: flags.get('--end') } : {}),
    ...(flags.has('--order') ? { order: flags.get('--order') as 'asc' | 'desc' } : {}),
    ...(flags.has('--page-size') ? { pageSize: Number(flags.get('--page-size')) } : {}),
    ...(baseToken ? { baseToken } : {}), ...(tableId ? { tableId } : {}),
    ...(offset !== undefined ? { offset, limit } : {}),
    ...(documentKind ? { documentKind } : {}), ...(calendarId ? { calendarId } : {}), ...(chatId ? { chatId } : {}) });
}

const failure = (code: string): ProtectedLarkToolResult => ({ stdout: '', stderr: `${code}\n`, exitCode: 77 });

function spawnProtected(binary: string, argv: readonly string[], options: ProtectedLarkToolRunOptions): Promise<ProtectedLarkToolResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, [...argv], { env: options.env, cwd: options.cwd, shell: false,
      stdio: ['ignore', 'pipe', 'pipe'], signal: options.signal, killSignal: 'SIGKILL' });
    let bytes = 0;
    const stdout: Buffer[] = [];
    const collect = (data: Buffer, output?: Buffer[]) => {
      bytes += data.length;
      if (bytes > options.maxOutputBytes) { child.kill('SIGKILL'); reject(new Error(FAILED)); }
      else output?.push(data);
    };
    child.stdout.on('data', (data: Buffer) => collect(data, stdout));
    child.stderr.on('data', (data: Buffer) => collect(data));
    child.once('error', reject);
    child.once('close', code => resolve({ stdout: Buffer.concat(stdout).toString('utf8'), stderr: '', exitCode: code ?? 77 }));
  });
}

function redact(stdout: string, credential: string): string {
  const variants = [credential, JSON.stringify(credential).slice(1, -1), encodeURIComponent(credential)];
  let safe = stdout;
  for (const secret of variants.sort((left, right) => right.length - left.length)) safe = safe.split(secret).join('[REDACTED]');
  return safe.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
}

/** Credentials and callbacks are host-only inputs, never deserialized IPC fields.
 * Both gates must verify live identity and private source/object provenance. */
export async function executeProtectedLarkTool(input: ProtectedLarkToolInput): Promise<ProtectedLarkToolResult> {
  let request: ProtectedLarkToolRequest;
  try { request = parseProtectedLarkToolRequest(input.argv, input.binding); } catch { return failure(UNSUPPORTED); }
  if (input.identity?.mode !== 'user' || typeof input.identity.credential !== 'string' || !input.identity.credential
    || typeof input.authorize !== 'function' || typeof input.protectOutput !== 'function') return failure(DENIED);
  if (request.kind.startsWith('message.') && !input.readMessage) return failure(UNSUPPORTED);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<ProtectedLarkToolResult>(resolve => {
    timer = setTimeout(() => { controller.abort(); resolve(failure('protected_lark_tool_timeout')); }, PROTECTED_LARK_TIMEOUT_MS);
  });
  const work = async (): Promise<ProtectedLarkToolResult> => {
    let directory: string | undefined;
    try {
      if (await input.authorize(request) !== true || controller.signal.aborted) return failure(DENIED);
      let result: ProtectedLarkToolResult;
      if (request.kind.startsWith('message.')) {
        result = await input.readMessage!(request, { signal: controller.signal });
      } else {
        directory = await mkdtemp(join(tmpdir(), 'botmux-protected-lark-'));
        if (controller.signal.aborted) return failure(DENIED);
        const env = larkToolChildEnv({ PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin', HOME: directory, LANG: 'C.UTF-8' }, input.binding, input.identity);
        result = await (input.runner ?? spawnProtected)(input.binding.realBinary, request.argv,
          { env, cwd: directory, signal: controller.signal, maxOutputBytes: PROTECTED_LARK_MAX_OUTPUT_BYTES });
      }
      if (controller.signal.aborted || !result || result.exitCode !== 0
        || typeof result.stdout !== 'string' || typeof result.stderr !== 'string'
        || Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) > PROTECTED_LARK_MAX_OUTPUT_BYTES) return failure(FAILED);
      const stdout = redact(result.stdout, input.identity.credential);
      if (await input.protectOutput({ request, stdout }) !== true || controller.signal.aborted) return failure(DENIED);
      if (await input.authorize(request) !== true || controller.signal.aborted) return failure(DENIED);
      return { stdout, stderr: '', exitCode: 0 };
    } catch { return failure(FAILED); }
    finally { if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {}); }
  };
  try { return await Promise.race([deadline, work()]); }
  finally { clearTimeout(timer!); }
}
