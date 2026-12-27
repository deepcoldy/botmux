import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { resolveBotmuxDataDir } from '../core/data-dir.js';
import { fetchDaemonIpc } from '../core/daemon-ipc-auth.js';
import {
  listOnlineDaemons,
  findOnlineDaemon,
  type OnlineDaemonInfo,
} from '../utils/daemon-discovery.js';
import { readBoundedFileSync } from '../utils/bounded-file.js';
import {
  listHeadlessSessions,
  readHeadlessInventory,
  readHeadlessSession,
  type HeadlessSessionRecord,
} from '../services/headless-session-store.js';
import type { TriggerRequest, TriggerResponse } from '../services/trigger-types.js';

type ReasoningEffort = NonNullable<HeadlessSessionRecord['reasoningEffort']>;

const REASONING_EFFORTS = new Set<ReasoningEffort>(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

/** Maximum size in bytes accepted for headless prompts loaded from a file or stdin. */
export const MAX_HEADLESS_PROMPT_BYTES = 2 * 1024 * 1024;
const STDIN_CHUNK_BYTES = 64 * 1024;
const MAX_STDIN_EAGAIN_RETRIES = 200;
const STDIN_EAGAIN_RETRY_DELAY_MS = 5;

export interface ParseHeadlessArgsOptions {
  /** Override the maximum byte limit for `--prompt-file` and `stdin` reads. */
  maxPromptBytes?: number;
  /** Override the file descriptor used when reading from stdin (defaults to `0`). */
  stdinFd?: number;
  /** Override TTY detection for stdin reads (defaults to `Boolean(process.stdin.isTTY)`). */
  stdinIsTTY?: boolean;
}

const USAGE = `botmux headless

Usage:
  botmux headless create [--bot <larkAppId>] [--title <title>] [--working-dir <dir>]
                          [--model <model>] [--reasoning-effort <effort>] [--json]
  botmux headless run [--session <id>] [prompt...] [--prompt <text>|--prompt-file <path>]
                       [--bot <larkAppId>] [--title <title>] [--working-dir <dir>]
                       [--model <model>] [--reasoning-effort <effort>]
                       [--wait] [--timeout <seconds>] [--json]
  botmux headless send --session <id> [prompt...] [--prompt <text>|--prompt-file <path>]
                        [--wait] [--timeout <seconds>] [--json]
  botmux headless wait <id> [--trigger-id <triggerId>] [--timeout <seconds>] [--json]
  botmux headless result <id> [--trigger-id <triggerId>] [--json]
  botmux headless list [--bot <larkAppId>] [--json]
  botmux headless publish <id> [--chat-id <oc_...>] [--into <om_...>] [--trigger-id <triggerId>] [--json]
  botmux headless bind <id> --chat-id <oc_...> [--into <om_...>] [--scope chat|thread]
                       [--title <topic title>] [--replay latest|none]
                       [--trigger-id <triggerId>] [--json]`;

export type HeadlessParsedCommand =
  | { ok: true; kind: 'help' }
  | { ok: true; kind: 'list'; bot?: string; json: boolean }
  | { ok: true; kind: 'create'; bot?: string; title?: string; workingDir?: string; model?: string; reasoningEffort?: ReasoningEffort; json: boolean }
  | { ok: true; kind: 'run'; session?: string; prompt: string; bot?: string; title?: string; workingDir?: string; model?: string; reasoningEffort?: ReasoningEffort; wait: boolean; timeoutMs: number; json: boolean }
  | { ok: true; kind: 'result'; session: string; triggerId?: string; wait: boolean; timeoutMs: number; json: boolean }
  | { ok: true; kind: 'publish'; session: string; chatId?: string; rootMessageId?: string; triggerId?: string; json: boolean }
  | { ok: true; kind: 'bind'; session: string; chatId: string; rootMessageId?: string; scope?: 'thread' | 'chat'; title?: string; replay: 'latest' | 'none'; triggerId?: string; json: boolean }
  | { ok: false; error: string };

type ParsedFlagsResult =
  | { ok: true; values: Map<string, string>; bools: Set<string>; positionals: string[] }
  | { ok: false; error: string };

type PromptReadResult =
  | { ok: true; text: string }
  | { ok: false; error: string };

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeMaxPromptBytes(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) {
    return MAX_HEADLESS_PROMPT_BYTES;
  }
  return Math.floor(value);
}

function hasJsonIntent(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === '--') break;
    if (token === '--json') return true;
  }
  return false;
}

function parseFlags(
  args: readonly string[],
  valueFlags: readonly string[],
  boolFlags: readonly string[],
): ParsedFlagsResult {
  const valueFlagSet = new Set(valueFlags);
  const boolFlagSet = new Set(boolFlags);
  const values = new Map<string, string>();
  const bools = new Set<string>();
  const positionals: string[] = [];
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (afterDoubleDash) {
      positionals.push(token);
      continue;
    }
    if (token === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!token.startsWith('-') || token === '-') {
      positionals.push(token);
      continue;
    }

    const eqIndex = token.indexOf('=');
    const flag = eqIndex >= 0 ? token.slice(0, eqIndex) : token;

    if (boolFlagSet.has(flag)) {
      if (eqIndex >= 0) {
        return { ok: false, error: `${flag} does not accept a value` };
      }
      bools.add(flag);
      continue;
    }

    if (valueFlagSet.has(flag)) {
      if (values.has(flag)) {
        return { ok: false, error: `duplicate option: ${flag}` };
      }
      let rawValue: string;
      if (eqIndex >= 0) {
        rawValue = token.slice(eqIndex + 1);
        if (rawValue.trim() === '') {
          return { ok: false, error: `${flag} requires a value` };
        }
      } else {
        const next = args[i + 1];
        const allowStdinDash = flag === '--prompt-file' && next === '-';
        if (
          next === undefined
          || next.trim() === ''
          || (next.startsWith('-') && !allowStdinDash)
        ) {
          return { ok: false, error: `${flag} requires a value` };
        }
        rawValue = next;
        i += 1;
      }
      values.set(flag, rawValue);
      continue;
    }

    return { ok: false, error: `unknown option: ${flag}` };
  }

  return { ok: true, values, bools, positionals };
}

function parseReasoningEffort(raw: string | undefined): ReasoningEffort | undefined | 'invalid' {
  if (raw === undefined) return undefined;
  return REASONING_EFFORTS.has(raw as ReasoningEffort) ? raw as ReasoningEffort : 'invalid';
}

function parseTimeoutMs(raw: string | undefined, fallbackMs: number): number | 'invalid' {
  if (raw === undefined) return fallbackMs;
  if (!/^\d+$/.test(raw)) return 'invalid';
  const seconds = Number(raw);
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 86_400) return 'invalid';
  return seconds * 1000;
}

const stdinWaitSignal = new Int32Array(new SharedArrayBuffer(4));

function waitSyncMs(ms: number): void {
  try {
    Atomics.wait(stdinWaitSignal, 0, 0, ms);
  } catch {
    const until = Date.now() + ms;
    while (Date.now() < until) { /* fallback wait */ }
  }
}

function readPromptFileBounded(filePath: string, maxBytes: number): PromptReadResult {
  let fd: number | undefined;
  try {
    const openFlags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
    fd = openSync(filePath, openFlags);
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      return { ok: false, error: `prompt file must be a regular file: ${filePath}` };
    }
    if (stat.size > maxBytes) {
      return {
        ok: false,
        error: `prompt file exceeds maximum size of ${maxBytes} bytes (${stat.size} bytes): ${filePath}`,
      };
    }
    const content = readBoundedFileSync(fd, maxBytes);
    if (content === undefined) {
      return {
        ok: false,
        error: `prompt file exceeds maximum size of ${maxBytes} bytes or changed while reading: ${filePath}`,
      };
    }
    return { ok: true, text: content.toString('utf8') };
  } catch (error) {
    return {
      ok: false,
      error: `failed to read prompt file ${filePath}: ${formatErrorMessage(error)}`,
    };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
  }
}

function readStdinBounded(
  maxBytes: number,
  stdin: { fd: number; isTTY: boolean; explicit: boolean },
): PromptReadResult {
  if (stdin.isTTY) return { ok: true, text: '' };
  const { fd } = stdin;

  try {
    const stat = fstatSync(fd);
    if (stat.isDirectory()) {
      return { ok: false, error: 'failed to read prompt from stdin: stdin is a directory' };
    }
    if (stat.isFile() && stat.size > maxBytes) {
      return {
        ok: false,
        error: `stdin prompt exceeds maximum size of ${maxBytes} bytes (${stat.size} bytes)`,
      };
    }
  } catch {
    // Some descriptors may not support fstat; proceed to bounded chunk reads.
  }

  const chunkSize = Math.min(STDIN_CHUNK_BYTES, Math.max(1, maxBytes + 1));
  const chunkBuf = Buffer.allocUnsafe(chunkSize);
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let eagainRetries = 0;

  for (;;) {
    const remainingAllowance = maxBytes - totalBytes + 1;
    const toRead = Math.min(chunkBuf.length, remainingAllowance);
    let bytesRead: number;
    try {
      bytesRead = readSync(fd, chunkBuf, 0, toRead, null);
      eagainRetries = 0;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'EINTR') continue;
      if (code === 'EAGAIN' || code === 'EWOULDBLOCK') {
        if (eagainRetries >= MAX_STDIN_EAGAIN_RETRIES) {
          return {
            ok: false,
            error: `failed to read prompt from stdin: ${formatErrorMessage(error)}`,
          };
        }
        eagainRetries += 1;
        waitSyncMs(STDIN_EAGAIN_RETRY_DELAY_MS);
        continue;
      }
      if (!stdin.explicit && (code === 'EBADF' || code === 'EINVAL' || code === 'ENXIO')) {
        return { ok: true, text: '' };
      }
      return {
        ok: false,
        error: `failed to read prompt from stdin: ${formatErrorMessage(error)}`,
      };
    }

    if (bytesRead === 0) break;
    if (totalBytes + bytesRead > maxBytes) {
      return {
        ok: false,
        error: `stdin prompt exceeds maximum size of ${maxBytes} bytes`,
      };
    }
    chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
    totalBytes += bytesRead;
  }

  return {
    ok: true,
    text: totalBytes === 0 ? '' : Buffer.concat(chunks, totalBytes).toString('utf8'),
  };
}

function promptFromParsedFlags(
  values: ReadonlyMap<string, string>,
  positionalPrompt: readonly string[],
  options: ParseHeadlessArgsOptions | undefined,
): PromptReadResult {
  const maxBytes = normalizeMaxPromptBytes(options?.maxPromptBytes);
  const stdinFd = options?.stdinFd ?? 0;
  const stdinIsTTY = options?.stdinIsTTY ?? Boolean(process.stdin.isTTY);

  const promptFile = values.get('--prompt-file');
  const explicitPrompt = values.get('--prompt');
  const joinedPositional = positionalPrompt.join(' ').trim();

  if (promptFile !== undefined && explicitPrompt !== undefined) {
    return { ok: false, error: '--prompt and --prompt-file cannot be used together' };
  }
  if ((promptFile !== undefined || explicitPrompt !== undefined) && joinedPositional.length > 0) {
    return { ok: false, error: 'cannot combine --prompt or --prompt-file with positional prompt text' };
  }

  if (promptFile !== undefined) {
    if (promptFile === '-') {
      return readStdinBounded(maxBytes, { fd: stdinFd, isTTY: stdinIsTTY, explicit: true });
    }
    return readPromptFileBounded(promptFile, maxBytes);
  }
  if (explicitPrompt !== undefined) {
    return { ok: true, text: explicitPrompt };
  }
  if (joinedPositional.length > 0) {
    return { ok: true, text: joinedPositional };
  }
  return readStdinBounded(maxBytes, { fd: stdinFd, isTTY: stdinIsTTY, explicit: false });
}

function looksLikeHeadlessTarget(value: string | undefined): boolean {
  return !!value && (
    value.startsWith('hl_')
    || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
  );
}

export function parseHeadlessArgs(
  args: readonly string[],
  options?: ParseHeadlessArgsOptions,
): HeadlessParsedCommand {
  const sub = args[0] ?? 'help';
  const rest = args.slice(1);
  if (sub === 'help' || sub === '--help' || sub === '-h') return { ok: true, kind: 'help' };

  if (sub === 'list' || sub === 'ls') {
    const flags = parseFlags(rest, ['--bot'], ['--json']);
    if (!flags.ok) return flags;
    return { ok: true, kind: 'list', bot: flags.values.get('--bot'), json: flags.bools.has('--json') };
  }

  if (sub === 'create') {
    const valueFlags = ['--bot', '--title', '--working-dir', '--model', '--reasoning-effort'];
    const flags = parseFlags(rest, valueFlags, ['--json']);
    if (!flags.ok) return flags;
    const reasoningEffort = parseReasoningEffort(flags.values.get('--reasoning-effort'));
    if (reasoningEffort === 'invalid') return { ok: false, error: 'invalid --reasoning-effort' };
    return {
      ok: true,
      kind: 'create',
      bot: flags.values.get('--bot'),
      title: flags.values.get('--title')?.trim(),
      workingDir: flags.values.get('--working-dir')?.trim(),
      model: flags.values.get('--model')?.trim(),
      reasoningEffort,
      json: flags.bools.has('--json'),
    };
  }

  if (sub === 'run' || sub === 'send') {
    const valueFlags = ['--session', '--bot', '--title', '--working-dir', '--model', '--reasoning-effort', '--prompt', '--prompt-file', '--timeout'];
    const flags = parseFlags(rest, valueFlags, ['--wait', '--json']);
    if (!flags.ok) return flags;
    const reasoningEffort = parseReasoningEffort(flags.values.get('--reasoning-effort'));
    if (reasoningEffort === 'invalid') return { ok: false, error: 'invalid --reasoning-effort' };
    const timeoutMs = parseTimeoutMs(flags.values.get('--timeout'), 300_000);
    if (timeoutMs === 'invalid') return { ok: false, error: '--timeout must be 1..86400 seconds' };

    let session = flags.values.get('--session')?.trim();
    let promptParts = flags.positionals;
    if (!session && sub === 'send') {
      session = flags.positionals[0]?.trim();
      promptParts = flags.positionals.slice(1);
    } else if (!session && looksLikeHeadlessTarget(flags.positionals[0])) {
      session = flags.positionals[0]!.trim();
      promptParts = flags.positionals.slice(1);
    }
    if (sub === 'send' && !session) {
      return { ok: false, error: 'headless send requires --session <id> or a leading session id' };
    }

    const promptResult = promptFromParsedFlags(flags.values, promptParts, options);
    if (!promptResult.ok) return promptResult;
    const prompt = promptResult.text;
    if (!prompt.trim()) return { ok: false, error: 'empty prompt; pass prompt text, --prompt, --prompt-file, or stdin' };
    return {
      ok: true,
      kind: 'run',
      session,
      prompt,
      bot: flags.values.get('--bot')?.trim(),
      title: flags.values.get('--title')?.trim(),
      workingDir: flags.values.get('--working-dir')?.trim(),
      model: flags.values.get('--model')?.trim(),
      reasoningEffort,
      wait: flags.bools.has('--wait'),
      timeoutMs,
      json: flags.bools.has('--json'),
    };
  }

  if (sub === 'wait' || sub === 'result') {
    const valueFlags = ['--trigger-id', '--timeout'];
    const flags = parseFlags(rest, valueFlags, ['--json']);
    if (!flags.ok) return flags;
    const timeoutMs = parseTimeoutMs(flags.values.get('--timeout'), sub === 'wait' ? 300_000 : 0);
    if (timeoutMs === 'invalid') return { ok: false, error: '--timeout must be 1..86400 seconds' };
    const session = flags.positionals[0]?.trim();
    if (!session) return { ok: false, error: `${sub} requires a headless id or session id` };
    return {
      ok: true,
      kind: 'result',
      session,
      triggerId: flags.values.get('--trigger-id')?.trim(),
      wait: sub === 'wait',
      timeoutMs,
      json: flags.bools.has('--json'),
    };
  }

  if (sub === 'publish') {
    const valueFlags = ['--chat-id', '--into', '--trigger-id'];
    const flags = parseFlags(rest, valueFlags, ['--json']);
    if (!flags.ok) return flags;
    const session = flags.positionals[0]?.trim();
    const chatId = flags.values.get('--chat-id')?.trim();
    if (!session) return { ok: false, error: 'publish requires a headless id or session id' };
    return {
      ok: true,
      kind: 'publish',
      session,
      chatId,
      rootMessageId: flags.values.get('--into')?.trim(),
      triggerId: flags.values.get('--trigger-id')?.trim(),
      json: flags.bools.has('--json'),
    };
  }

  if (sub === 'bind') {
    const valueFlags = ['--chat-id', '--into', '--scope', '--title', '--replay', '--trigger-id'];
    const flags = parseFlags(rest, valueFlags, ['--json']);
    if (!flags.ok) return flags;
    const session = flags.positionals[0]?.trim();
    const chatId = flags.values.get('--chat-id')?.trim();
    const rootMessageId = flags.values.get('--into')?.trim();
    const scopeRaw = flags.values.get('--scope')?.trim();
    const title = flags.values.get('--title')?.trim();
    const replayRaw = flags.values.get('--replay')?.trim() ?? 'latest';
    const triggerId = flags.values.get('--trigger-id')?.trim();
    if (!session) return { ok: false, error: 'bind requires a headless id or session id' };
    if (!chatId) return { ok: false, error: 'bind requires --chat-id <oc_...>' };
    if (scopeRaw && scopeRaw !== 'thread' && scopeRaw !== 'chat') return { ok: false, error: '--scope must be chat or thread' };
    if (replayRaw !== 'latest' && replayRaw !== 'none') return { ok: false, error: '--replay must be latest or none' };
    if (scopeRaw === 'chat' && !rootMessageId) {
      return { ok: false, error: 'bind --scope chat requires --into <om_...> as an audit anchor' };
    }
    return {
      ok: true,
      kind: 'bind',
      session,
      chatId,
      rootMessageId,
      scope: scopeRaw as 'thread' | 'chat' | undefined,
      title,
      replay: replayRaw,
      triggerId,
      json: flags.bools.has('--json'),
    };
  }

  return { ok: false, error: `unknown headless subcommand: ${sub}` };
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function fail(message: string, json: boolean, code = 1): number {
  if (json) printJson({ ok: false, error: message });
  else process.stderr.write(`botmux headless: ${message}\n`);
  return code;
}

function dataDir(): string {
  const resolved = process.env.SESSION_DATA_DIR ?? resolveBotmuxDataDir();
  process.env.SESSION_DATA_DIR = resolved;
  return resolved;
}

function daemons(): OnlineDaemonInfo[] {
  return listOnlineDaemons(dataDir());
}

function pickDaemon(bot?: string): OnlineDaemonInfo | { error: string } {
  const online = daemons();
  if (bot?.trim()) {
    const key = bot.trim();
    const exact = findOnlineDaemon(key, dataDir());
    if (exact) return exact;
    const named = online.find(d => d.botName === key || d.larkAppId === key);
    return named ?? { error: `daemon not online for bot ${key}` };
  }
  if (online.length === 1) return online[0]!;
  if (online.length === 0) return { error: 'no online botmux daemon; run botmux start first' };
  return { error: `multiple daemons online; pass --bot (${online.map(d => d.larkAppId).join(', ')})` };
}

function resolveLocalHeadlessRecord(idOrSessionId: string): HeadlessSessionRecord | { error: string } {
  const direct = readHeadlessSession(idOrSessionId);
  if (direct) return direct;
  const matches = listHeadlessSessions().filter(record =>
    record.id.startsWith(idOrSessionId) || record.sessionId.startsWith(idOrSessionId));
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) return { error: `ambiguous headless session id: ${idOrSessionId}` };
  return { error: `headless session not found: ${idOrSessionId}` };
}

function daemonForRecord(
  record: HeadlessSessionRecord,
  bot?: string,
): OnlineDaemonInfo | { error: string } {
  if (bot && bot !== record.larkAppId) {
    return { error: `--bot ${bot} does not own headless session ${record.id}` };
  }
  const daemon = findOnlineDaemon(record.larkAppId, dataDir());
  return daemon ?? { error: `daemon not online for bot ${record.larkAppId}` };
}

async function postJson(daemon: OnlineDaemonInfo, path: string, body: unknown): Promise<{ status: number; body: any }> {
  const response = await fetchDaemonIpc(daemon.ipcPort, path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => ({ ok: false, error: `HTTP ${response.status}` })) };
}

async function getJson(daemon: OnlineDaemonInfo, path: string, signal?: AbortSignal): Promise<{ status: number; body: any }> {
  const response = await fetchDaemonIpc(daemon.ipcPort, path, { method: 'GET', signal });
  const body = await response.json().catch(error => {
    if (signal?.aborted) throw error;
    return { ok: false, error: `HTTP ${response.status}` };
  });
  return { status: response.status, body };
}
async function createHeadless(
  daemon: OnlineDaemonInfo,
  input: { title?: string; workingDir?: string; model?: string; reasoningEffort?: ReasoningEffort },
): Promise<{ ok: true; headlessId: string; sessionId: string } | { ok: false; error: string; status?: number }> {
  const response = await postJson(daemon, '/api/headless/sessions', input);
  if (response.status >= 200 && response.status < 300 && response.body?.ok) {
    return {
      ok: true,
      headlessId: String(response.body.headlessId),
      sessionId: String(response.body.sessionId),
    };
  }
  return { ok: false, status: response.status, error: String(response.body?.error ?? `HTTP ${response.status}`) };
}

function buildTriggerRequest(input: {
  daemon: OnlineDaemonInfo;
  sessionId: string;
  headlessId?: string;
  prompt: string;
  title?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
}): TriggerRequest {
  const receivedAt = new Date().toISOString();
  return {
    source: {
      type: 'headless',
      connectorId: 'botmux-headless-cli',
      requestId: input.headlessId ?? `headless-${Date.now()}`,
      receivedAt,
    },
    target: {
      kind: 'turn',
      botId: input.daemon.larkAppId,
      sessionId: input.sessionId,
    },
    envelope: {
      format: 'botmux.headless.v1',
      sourceName: 'botmux headless',
      trusted: false,
      payload: { prompt: input.prompt },
      rawText: input.prompt,
    },
    instruction: input.prompt,
    presentation: input.title ? { title: input.title } : undefined,
    options: {
      asyncReturnSessionId: true,
      ...(input.model ? { model: input.model } : {}),
      ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
    },
  };
}

async function dispatchHeadlessRun(input: {
  daemon: OnlineDaemonInfo;
  record: Pick<HeadlessSessionRecord, 'id' | 'sessionId'>;
  prompt: string;
  title?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
}): Promise<TriggerResponse & { ok: boolean }> {
  const request = buildTriggerRequest({
    daemon: input.daemon,
    sessionId: input.record.sessionId,
    headlessId: input.record.id,
    prompt: input.prompt,
    title: input.title,
    model: input.model,
    reasoningEffort: input.reasoningEffort,
  });
  const response = await postJson(input.daemon, '/api/trigger', request);
  return response.body as TriggerResponse & { ok: boolean };
}

async function lookupResult(
  daemon: OnlineDaemonInfo,
  sessionId: string,
  triggerId: string | undefined,
  signal?: AbortSignal,
): Promise<TriggerResponse> {
  return (await fetchTriggerResult(daemon, sessionId, triggerId, signal)).result;
}

/**
 * Validate a trigger-result response and normalize it to a trusted
 * TriggerResponse. A state receipt is only accepted when it is positively
 * bound to the requested trigger id: every trigger-result state branch
 * (since the feature shipped in v3.22) echoes the trigger id, so a missing or
 * different id means the response cannot be attributed to this query and
 * must fail closed instead of reporting another turn's outcome.
 */
function normalizeTriggerResult(status: number, body: any, triggerId: string | undefined): TriggerResponse {
  const valid = status >= 200 && status < 300 && body?.ok === true
    && (triggerId === undefined || body?.triggerId === triggerId)
    && typeof body?.state === 'string'
    && ['running', 'completed', 'failed', 'interrupted', 'not_found'].includes(body.state);
  if (valid) return body as TriggerResponse;
  const diagnostic = body?.ok === false && (triggerId === undefined || body?.triggerId === triggerId) ? body : null;
  return {
    ok: false,
    error: typeof diagnostic?.error === 'string' ? diagnostic.error : `Invalid trigger-result response (HTTP ${status})`,
    ...(typeof diagnostic?.errorCode === 'string' ? { errorCode: diagnostic.errorCode } : {}),
    ...(typeof diagnostic?.message === 'string' ? { message: diagnostic.message } : {}),
    ...(diagnostic?.triggerId === triggerId ? { triggerId } : {}),
  };
}

async function fetchTriggerResult(
  daemon: OnlineDaemonInfo,
  sessionId: string,
  triggerId: string | undefined,
  signal?: AbortSignal,
): Promise<{ status: number; result: TriggerResponse }> {
  const suffix = triggerId ? `?triggerId=${encodeURIComponent(triggerId)}` : '';
  const { status, body } = await getJson(daemon, `/api/sessions/${encodeURIComponent(sessionId)}/trigger-result${suffix}`, signal);
  return { status, result: normalizeTriggerResult(status, body, triggerId) };
}

async function waitResult(
  daemon: OnlineDaemonInfo,
  sessionId: string,
  triggerId: string | undefined,
  timeoutMs: number,
): Promise<TriggerResponse & { timedOut?: boolean }> {
  const deadline = Date.now() + timeoutMs;
  // One overall deadline covers every query (headers + body) and the pauses
  // between queries; the abort signal also tears down a stuck request.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(0, timeoutMs));
  let latest: TriggerResponse = { ok: false, triggerId };
  const timedOut = () => ({ ...latest, ok: false, timedOut: true, error: 'headless result wait timed out; the turn may still be running' });
  try {
    for (;;) {
      if (controller.signal.aborted || Date.now() >= deadline) return timedOut();
      let status: number;
      try {
        const fetched = await fetchTriggerResult(daemon, sessionId, triggerId, controller.signal);
        status = fetched.status;
        latest = fetched.result;
      } catch (error) {
        if (controller.signal.aborted) return timedOut();
        throw error;
      }
      if (controller.signal.aborted || Date.now() >= deadline) return timedOut();
      const transient = status === 408 || status === 429 || status >= 500;
      const terminal = latest.ok === true && typeof latest.state === 'string' && latest.state !== 'running';
      if (terminal) return latest;
      // A definitive error or an unverifiable receipt stops immediately; only
      // the still-running state and retryable HTTP failures keep polling.
      if (!latest.ok && !transient) return latest;
      if (Date.now() >= deadline) return timedOut();
      await new Promise(resolve => setTimeout(resolve, Math.min(1000, Math.max(50, deadline - Date.now()))));
    }
  } finally {
    clearTimeout(timer);
  }
}

function resultExitCode(result: TriggerResponse & { timedOut?: boolean }): number {
  // Timeout is a non-success for an automation waiting on a turn (#4368);
  // interrupted/failed/not_found and any unverifiable receipt are failures
  // too (#4219). A single `result` read of `running` has no timedOut flag
  // and still exits 0 so callers can observe the state themselves.
  return !result.ok || result.timedOut
    || result.state === 'failed' || result.state === 'not_found' || result.state === 'interrupted'
    ? 1 : 0;
}
function compactSession(record: HeadlessSessionRecord): Record<string, unknown> {
  return {
    id: record.id,
    sessionId: record.sessionId,
    larkAppId: record.larkAppId,
    title: record.title,
    workingDir: record.workingDir,
    latestTriggerId: record.latestTriggerId,
    lastRunAt: record.lastRunAt,
    originSessionId: record.originSessionId,
    originTurnId: record.originTurnId,
    originOpenId: record.originOpenId,
    boundChatId: record.boundChatId,
    boundRootMessageId: record.boundRootMessageId,
    boundScope: record.boundScope,
  };
}

function printResult(result: TriggerResponse, json: boolean): void {
  if (json) {
    printJson(result);
    return;
  }
  if (result.state === 'completed') {
    process.stdout.write(`${result.output?.content ?? ''}\n`);
    return;
  }
  process.stdout.write(`${result.state ?? (result.ok ? result.action ?? 'ok' : 'error')}\n`);
  if (result.error) process.stderr.write(`${result.error}\n`);
}

export async function cmdHeadless(
  args: readonly string[],
  options?: ParseHeadlessArgsOptions,
): Promise<number> {
  const jsonIntent = hasJsonIntent(args);
  let parsed: HeadlessParsedCommand;
  try {
    parsed = parseHeadlessArgs(args, options);
  } catch (error) {
    return fail(formatErrorMessage(error), jsonIntent, 2);
  }
  if (!parsed.ok) return fail(parsed.error, jsonIntent, 2);
  if (parsed.kind === 'help') {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }

  try {
    dataDir();
    if (parsed.kind === 'list') {
      const { sessions, error } = readHeadlessInventory(parsed.bot);
      const records = sessions.map(compactSession);
      if (parsed.json) {
        printJson(error ? { ok: false, error, sessions: records } : { ok: true, sessions: records });
      } else {
        if (!records.length && !error) process.stdout.write('No headless sessions.\n');
        for (const record of records) process.stdout.write(`${record.id}  ${record.sessionId}  ${record.title ?? ''}\n`);
        if (error) process.stderr.write(error === 'headless_inventory_partial'
          ? 'Headless session list is incomplete: one or more records could not be read.\n'
          : 'Could not read the headless session directory.\n');
      }
      return error ? 1 : 0;
    }

    if (parsed.kind === 'create') {
      const daemon = pickDaemon(parsed.bot);
      if ('error' in daemon) return fail(daemon.error, parsed.json);
      const created = await createHeadless(daemon, {
        title: parsed.title,
        workingDir: parsed.workingDir,
        model: parsed.model,
        reasoningEffort: parsed.reasoningEffort,
      });
      if (!created.ok) return fail(created.error, parsed.json);
      const record = resolveLocalHeadlessRecord(created.headlessId);
      const body = {
        ok: true,
        headlessId: created.headlessId,
        sessionId: created.sessionId,
        session: 'error' in record ? undefined : compactSession(record),
      };
      if (parsed.json) printJson(body);
      else process.stdout.write(`${created.headlessId} ${created.sessionId}\n`);
      return 0;
    }

    if (parsed.kind === 'run') {
      let daemon: OnlineDaemonInfo;
      let record: Pick<HeadlessSessionRecord, 'id' | 'sessionId'>;
      let created: { headlessId: string; sessionId: string } | undefined;
      if (parsed.session) {
        const existing = resolveLocalHeadlessRecord(parsed.session);
        if ('error' in existing) return fail(existing.error, parsed.json);
        const owner = daemonForRecord(existing, parsed.bot);
        if ('error' in owner) return fail(owner.error, parsed.json);
        daemon = owner;
        record = existing;
      } else {
        const picked = pickDaemon(parsed.bot);
        if ('error' in picked) return fail(picked.error, parsed.json);
        daemon = picked;
        const made = await createHeadless(daemon, {
          title: parsed.title,
          workingDir: parsed.workingDir,
          model: parsed.model,
          reasoningEffort: parsed.reasoningEffort,
        });
        if (!made.ok) return fail(made.error, parsed.json);
        created = { headlessId: made.headlessId, sessionId: made.sessionId };
        record = { id: made.headlessId, sessionId: made.sessionId };
      }
      const queued = await dispatchHeadlessRun({
        daemon,
        record,
        prompt: parsed.prompt,
        title: parsed.title,
        model: parsed.model,
        reasoningEffort: parsed.reasoningEffort,
      });
      if (!queued.ok) {
        if (parsed.json) printJson({ ok: false, created, trigger: queued });
        else process.stderr.write(`botmux headless: ${queued.error ?? 'trigger failed'}\n`);
        return 1;
      }
      if (parsed.wait) {
        const result = queued.triggerId
          ? await waitResult(daemon, record.sessionId, queued.triggerId, parsed.timeoutMs)
          : { ok: false, error: 'trigger accepted without a trigger id; result cannot be verified' };
        if (parsed.json) printJson({ ok: resultExitCode(result) === 0, created, trigger: queued, result });
        else printResult(result, false);
        return resultExitCode(result);
      }
      if (parsed.json) printJson({ ok: true, created, trigger: queued });
      else process.stdout.write(`${record.id} ${record.sessionId} ${queued.triggerId ?? ''}\n`);
      return 0;
    }

    if (parsed.kind === 'result') {
      const record = resolveLocalHeadlessRecord(parsed.session);
      if ('error' in record) return fail(record.error, parsed.json);
      const triggerId = parsed.triggerId ?? record.latestTriggerId;
      if (!triggerId) return fail('headless session has no completed or running trigger yet', parsed.json);
      const daemon = daemonForRecord(record);
      if ('error' in daemon) return fail(daemon.error, parsed.json);
      const result = parsed.wait
        ? await waitResult(daemon, record.sessionId, triggerId, parsed.timeoutMs)
        : await lookupResult(daemon, record.sessionId, triggerId);
      printResult(result, parsed.json);
      return resultExitCode(result);
    }

    if (parsed.kind === 'publish') {
      const record = resolveLocalHeadlessRecord(parsed.session);
      if ('error' in record) return fail(record.error, parsed.json);
      const daemon = daemonForRecord(record);
      if ('error' in daemon) return fail(daemon.error, parsed.json);
      const triggerId = parsed.triggerId ?? record.latestTriggerId;
      if (!triggerId) return fail('headless session has no result to publish yet', parsed.json);
      const response = await postJson(daemon, `/api/headless/sessions/${encodeURIComponent(record.sessionId)}/publish`, {
        chatId: parsed.chatId,
        rootMessageId: parsed.rootMessageId,
        triggerId,
      });
      if (response.status >= 200 && response.status < 300 && response.body?.ok) {
        if (parsed.json) printJson(response.body);
        else process.stdout.write(`${response.body.messageId}\n`);
        return 0;
      }
      return fail(String(response.body?.error ?? `HTTP ${response.status}`), parsed.json);
    }

    if (parsed.kind === 'bind') {
      const record = resolveLocalHeadlessRecord(parsed.session);
      if ('error' in record) return fail(record.error, parsed.json);
      const daemon = daemonForRecord(record);
      if ('error' in daemon) return fail(daemon.error, parsed.json);
      const response = await postJson(daemon, `/api/headless/sessions/${encodeURIComponent(record.sessionId)}/bind`, {
        chatId: parsed.chatId,
        rootMessageId: parsed.rootMessageId,
        scope: parsed.scope,
        title: parsed.title,
        replay: parsed.replay,
        triggerId: parsed.triggerId,
      });
      if (response.status >= 200 && response.status < 300 && response.body?.ok) {
        if (parsed.json) printJson(response.body);
        else process.stdout.write(`${record.id} bound\n`);
        return 0;
      }
      return fail(String(response.body?.error ?? `HTTP ${response.status}`), parsed.json);
    }
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error), 'json' in parsed ? parsed.json : false);
  }

  return fail('unreachable command state', false, 2);
}
