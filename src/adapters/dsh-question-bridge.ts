import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { TURN_IDLE_PROTOCOL_VERSION } from '../utils/turn-idle-report.js';
import { RELAY_ORIGIN_CAPABILITY_BASENAME } from '../core/managed-origin-capability.js';
import { READY_SIGNAL_LOG_DIR_NAME, READY_SIGNAL_LOG_MAX_BYTES } from '../services/ready-signal-log.js';
import { hookCommandParts } from './hook-command.js';

const BRIDGE_VERSION = 1;
const BRIDGE_ROOT_DIR = '.botmux/dsh-question-bridge';
const DEFAULT_DSH_TUI_PROFILE = 'dsh-tui';

type DshBridgeCliId = 'dsh' | 'dsh-tui';

export interface DshQuestionBridgePatch {
  readonly patchPath: string;
  readonly readonlyRoot: string;
  readonly pluginPath: string;
}

interface HookCommandParts {
  readonly cmd: string;
  readonly args: readonly string[];
}

export interface EnsureDshQuestionBridgePatchOptions {
  readonly cliId: DshBridgeCliId;
  /** Test/packaging override. Defaults to os.homedir(). */
  readonly homeDir?: string;
  /** Profile directory used only for dsh-tui wrapper original-module resolution. */
  readonly dshTuiProfileDir?: string;
  /** Test override; production uses hookCommandParts(cliId). */
  readonly hookCommand?: HookCommandParts;
  /** Extra salt so different checkout/build identities cannot overwrite each other. */
  readonly buildSalt?: string;
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function yamlSingleQuoted(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function jsonLiteral(value: unknown): string {
  return (JSON.stringify(value) ?? 'undefined').replace(/<\//g, '<\\/');
}

function canonicalPath(path: string): string {
  try { return realpathSync(path); } catch { return path; }
}

function dshConfigHome(homeDir: string): string {
  const configured = process.env.DSH_HOME?.trim();
  return configured ? canonicalPath(resolve(configured)) : join(homeDir, '.dsh');
}

function defaultDshTuiProfileDir(homeDir: string): string {
  return join(dshConfigHome(homeDir), 'profiles', DEFAULT_DSH_TUI_PROFILE);
}

function findPackageRootFromEntry(entry: string): string | null {
  let dir = dirname(entry);
  for (;;) {
    const pkgPath = join(dir, 'package.json');
    if (existsSync(pkgPath)) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function resolvePackageExportEntry(pkgRoot: string): string {
  try {
    const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')) as Record<string, unknown>;
    const exportsField = pkg.exports;
    if (exportsField && typeof exportsField === 'object' && !Array.isArray(exportsField)) {
      const dot = (exportsField as Record<string, unknown>)['.'];
      if (dot && typeof dot === 'object' && !Array.isArray(dot)) {
        const imp = (dot as Record<string, unknown>).import ?? (dot as Record<string, unknown>).default;
        if (typeof imp === 'string' && imp) return imp;
      }
      if (typeof dot === 'string' && dot) return dot;
    }
    if (typeof pkg.module === 'string' && pkg.module) return pkg.module;
    if (typeof pkg.main === 'string' && pkg.main) return pkg.main;
  } catch { /* fall back below */ }
  return 'lib/types/index.js';
}

function resolveContainedEntry(pkgRoot: string, relativeOrEntry: string): string | null {
  try {
    const realPkgRoot = realpathSync(pkgRoot);
    if (!statSync(realPkgRoot).isDirectory()) return null;
    const candidate = resolve(pkgRoot, relativeOrEntry);
    const realEntry = realpathSync(candidate);
    if (!statSync(realEntry).isFile()) return null;
    const rel = relative(realPkgRoot, realEntry);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      return null;
    }
    return realEntry;
  } catch {
    return null;
  }
}

export function resolveOriginalDshTuiEntryUrl(
  profileDir: string = defaultDshTuiProfileDir(homedir()),
): string | null {
  try {
    const directPkgPath = join(profileDir, 'node_modules', '@deepseek-harness-tui', 'dsh-tui', 'package.json');
    if (existsSync(directPkgPath)) {
      const pkgRoot = dirname(directPkgPath);
      const entry = resolveContainedEntry(pkgRoot, resolvePackageExportEntry(pkgRoot));
      return entry ? pathToFileURL(entry).href : null;
    }
    const requireFromProfile = createRequire(join(profileDir, 'package.json'));
    const publicEntry = requireFromProfile.resolve('@deepseek-harness-tui/dsh-tui');
    const pkgRoot = findPackageRootFromEntry(publicEntry);
    if (!pkgRoot) return null;
    const containedPublic = resolveContainedEntry(pkgRoot, publicEntry);
    if (!containedPublic) return null;
    const entry = resolveContainedEntry(pkgRoot, resolvePackageExportEntry(pkgRoot));
    if (!entry) return null;
    return pathToFileURL(entry).href;
  } catch {
    return null;
  }
}

function buildRuntimeBridgeSnippet(parts: HookCommandParts, runtime: DshBridgeCliId): string {
  return `
const CMD = ${jsonLiteral(parts.cmd)};
const ARGS = ${jsonLiteral([...parts.args])};
const RUNTIME = ${jsonLiteral(runtime === 'dsh-tui' ? 'tui' : 'official')};
const DEFAULT_ASK_TIMEOUT_MS = 3_600_000;
const MAX_ASK_TIMEOUT_MS = 86_400_000;
const KILL_ESCALATION_MS = 500;
const MAX_STDIN_BYTES = 1024 * 1024;
const MAX_STDOUT_BYTES = 1024 * 1024;
const MAX_LABEL_LENGTH = 200;
const MAX_QUESTIONS = 50;
const MAX_OPTIONS_PER_QUESTION = 100;
const MAX_CUSTOM_ANSWER_LENGTH = 65_536;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isBotmuxSessionEnv(env) {
  return !!(env.BOTMUX_SESSION_ID && env.BOTMUX_CHAT_ID && env.BOTMUX_LARK_APP_ID);
}

function bridgeError(code, message) {
  const err = new Error(message);
  err.name = 'UserQuestionError';
  err.code = code;
  return err;
}

function timeoutMs() {
  const raw = (process.env.BOTMUX_DSH_ASK_TIMEOUT_MS || process.env.BOTMUX_ASK_TIMEOUT_MS || '').trim();
  if (!/^\\d+$/.test(raw)) return DEFAULT_ASK_TIMEOUT_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_ASK_TIMEOUT_MS;
  return Math.min(Math.trunc(n), MAX_ASK_TIMEOUT_MS);
}

function runHook(payload, signal) {
  return new Promise((resolve) => {
    let input;
    try { input = JSON.stringify(payload); }
    catch (error) {
      resolve({ ok: false, reason: 'payload-serialize-error', detail: String(error && error.message || error) });
      return;
    }
    // Cancellation must win over payload-size rejection: an already-aborted
    // request reports ASK_ABORTED even if its serialized body is oversized.
    if (signal && signal.aborted) {
      resolve({ ok: false, reason: 'aborted', detail: 'ask_user_question was aborted' });
      return;
    }
    if (Buffer.byteLength(input, 'utf8') > MAX_STDIN_BYTES) {
      resolve({ ok: false, reason: 'stdin-overflow', detail: 'botmux hook stdin exceeded 1MiB' });
      return;
    }
    const effectiveTimeoutMs = timeoutMs();
    const chunks = [];
    let outBytes = 0;
    let settled = false;
    let child;
    let timer;
    let killTimer;
    const clearKillTimer = () => {
      if (!killTimer) return;
      clearTimeout(killTimer);
      killTimer = undefined;
    };
    const terminateChild = () => {
      if (!child) return;
      try { child.stdin && child.stdin.destroy(); } catch {}
      try { child.stdout && child.stdout.destroy(); } catch {}
      if (child.exitCode !== null || child.signalCode !== null) return;
      try { child.kill('SIGTERM'); } catch {}
      if (!killTimer) {
        killTimer = setTimeout(() => {
          killTimer = undefined;
          if (child && child.exitCode === null && child.signalCode === null) {
            try { child.kill('SIGKILL'); } catch {}
          }
        }, KILL_ESCALATION_MS);
        if (typeof killTimer.unref === 'function') killTimer.unref();
      }
    };
    const done = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { signal && signal.removeEventListener && signal.removeEventListener('abort', onAbort); } catch {}
      resolve(result);
    };
    const onAbort = () => {
      chunks.length = 0;
      terminateChild();
      done({ ok: false, reason: 'aborted', detail: 'ask_user_question was aborted' });
    };
    try {
      child = spawn(CMD, ARGS, {
        stdio: ['pipe', 'pipe', 'ignore'],
        env: { ...process.env, BOTMUX_ASK_TIMEOUT_MS: String(effectiveTimeoutMs) },
      });
    } catch (error) {
      done({ ok: false, reason: 'spawn-error', detail: String(error && error.message || error) });
      return;
    }
    if (signal && signal.aborted) return onAbort();
    try { signal && signal.addEventListener && signal.addEventListener('abort', onAbort, { once: true }); } catch {}
    timer = setTimeout(() => {
      chunks.length = 0;
      terminateChild();
      done({ ok: false, reason: 'timeout', detail: 'botmux hook timed out' });
    }, effectiveTimeoutMs + 100);
    if (typeof timer.unref === 'function') timer.unref();
    child.stdout.on('data', (d) => {
      if (settled) return;
      const buf = Buffer.isBuffer(d) ? d : Buffer.from(d);
      outBytes += buf.length;
      if (outBytes > MAX_STDOUT_BYTES) {
        chunks.length = 0;
        terminateChild();
        done({ ok: false, reason: 'stdout-overflow', detail: 'botmux hook stdout exceeded 1MiB' });
        return;
      }
      chunks.push(buf);
    });
    child.on('exit', clearKillTimer);
    child.on('error', (error) => {
      clearKillTimer();
      chunks.length = 0;
      done({ ok: false, reason: 'child-error', detail: String(error && error.message || error) });
    });
    child.on('close', (code) => {
      clearKillTimer();
      if (settled) return;
      if (code !== 0) {
        chunks.length = 0;
        done({ ok: false, reason: 'nonzero-exit', detail: 'botmux hook exited ' + code });
        return;
      }
      const text = Buffer.concat(chunks, outBytes).toString('utf8').trim();
      chunks.length = 0;
      if (!text) done({ ok: false, reason: 'passthrough', detail: 'botmux hook returned empty stdout' });
      else done({ ok: true, text });
    });
    // A hook that exits (or is killed) before reading stdin makes the write below
    // fail ASYNCHRONOUSLY with EPIPE. Unhandled, that stream 'error' is thrown at
    // process level and takes the whole dsh TUI down. The hook's outcome is still
    // reported by 'close' above (nonzero-exit / passthrough), so only swallow it.
    child.stdin.on('error', () => {});
    try { child.stdin.end(input); }
    catch (error) {
      chunks.length = 0;
      terminateChild();
      done({ ok: false, reason: 'stdin-error', detail: String(error && error.message || error) });
    }
  });
}

function handleBridgeFailure(result, next) {
  if (RUNTIME === 'tui') return next();
  if (result.reason === 'aborted') {
    throw bridgeError('ASK_ABORTED', result.detail || 'ask_user_question was aborted');
  }
  throw bridgeError('BOTMUX_ASK_BRIDGE_UNAVAILABLE', 'botmux question bridge failed: ' + result.reason + (result.detail ? ' (' + result.detail + ')' : ''));
}

function isValidLabel(value) {
  return typeof value === 'string'
    && value.trim().length > 0
    && value.length <= MAX_LABEL_LENGTH
    && !value.includes(String.fromCharCode(10))
    && !value.includes(String.fromCharCode(13));
}

function classifyRequest(request) {
  if (!isRecord(request) || !Array.isArray(request.questions) || request.questions.length === 0) {
    return { ok: false, reason: 'missing questions' };
  }
  if (request.questions.length > MAX_QUESTIONS) {
    return { ok: false, reason: 'too many questions' };
  }
  const questionIds = new Set();
  for (let i = 0; i < request.questions.length; i++) {
    const q = request.questions[i];
    if (!isRecord(q)) return { ok: false, reason: 'question ' + (i + 1) + ' is malformed' };
    if (typeof q.id !== 'string' || !q.id.trim()) return { ok: false, reason: 'question ' + (i + 1) + ' has invalid id' };
    if (questionIds.has(q.id)) return { ok: false, reason: 'question ' + (i + 1) + ' has duplicate id' };
    questionIds.add(q.id);
    if (typeof q.question !== 'string' || !q.question.trim()) return { ok: false, reason: 'question ' + (i + 1) + ' has invalid text' };
    if (isRecord(q.intent) && q.intent.kind === 'plan-review') return { ok: false, reason: 'plan-review is not supported by botmux bridge' };
    if (!Array.isArray(q.options) || q.options.length < 2) return { ok: false, reason: 'question ' + (i + 1) + ' has fewer than two options' };
    if (q.options.length > MAX_OPTIONS_PER_QUESTION) return { ok: false, reason: 'question ' + (i + 1) + ' has too many options' };
    const labels = new Set();
    for (const opt of q.options) {
      if (!isRecord(opt) || !isValidLabel(opt.label)) return { ok: false, reason: 'question ' + (i + 1) + ' has invalid option label' };
      if (labels.has(opt.label)) return { ok: false, reason: 'question ' + (i + 1) + ' has duplicate option label' };
      labels.add(opt.label);
    }
  }
  return { ok: true };
}

function sanitizedQuestions(request) {
  return request.questions.map((q) => ({
    id: q.id,
    question: q.question,
    ...(typeof q.header === 'string' ? { header: q.header } : {}),
    ...(typeof q.detail === 'string' ? { detail: q.detail } : {}),
    options: q.options.map((opt) => ({
      label: opt.label,
      ...(typeof opt.description === 'string' ? { description: opt.description } : {}),
    })),
    ...(typeof q.multiSelect === 'boolean' ? { multiSelect: q.multiSelect } : {}),
    ...(typeof q.multi_select === 'boolean' ? { multi_select: q.multi_select } : {}),
  }));
}

function validateAnswer(value, request) {
  if (!isRecord(value) || !Array.isArray(value.answers)) throw new Error('answer must contain answers[]');
  if (value.answers.length !== request.questions.length) throw new Error('answer count does not match question count');
  const answers = [];
  for (let i = 0; i < request.questions.length; i++) {
    const q = request.questions[i];
    const answer = value.answers[i];
    if (!isRecord(answer)) throw new Error('answer ' + (i + 1) + ' is malformed');
    if (answer.id !== q.id) throw new Error('answer ' + (i + 1) + ' id mismatch');
    if (!Array.isArray(answer.selected) || !answer.selected.every((item) => typeof item === 'string')) {
      throw new Error('answer ' + (i + 1) + ' selected must be string[]');
    }
    const allowed = new Set(q.options.map((opt) => opt.label));
    const seenSelected = new Set();
    for (const selected of answer.selected) {
      if (!allowed.has(selected)) throw new Error('answer ' + (i + 1) + ' selected unknown option');
      if (seenSelected.has(selected)) throw new Error('answer ' + (i + 1) + ' contains duplicate selection');
      seenSelected.add(selected);
    }
    const isMultiSelect = q.multiSelect === true || q.multi_select === true;
    if (!isMultiSelect && answer.selected.length > 1) {
      throw new Error('answer ' + (i + 1) + ' selected multiple options for single-select question');
    }
    if (answer.custom !== undefined) {
      if (typeof answer.custom !== 'string') throw new Error('answer ' + (i + 1) + ' custom must be string');
      if (answer.custom.length > MAX_CUSTOM_ANSWER_LENGTH) throw new Error('answer ' + (i + 1) + ' custom answer is too long');
    }
    const hasCustom = typeof answer.custom === 'string' && answer.custom.trim().length > 0;
    // An empty selection is only valid for multi-select questions: the ask
    // broker deliberately allows confirming an empty all-multi answer (and
    // per-question empty slots in a mixed batch), and the DSH question store
    // accepts selected: [] as a real answer. Single-select questions must
    // select one option or supply custom text.
    if (!isMultiSelect && answer.selected.length === 0 && !hasCustom) {
      throw new Error('answer ' + (i + 1) + ' must select an option or provide custom text');
    }
    answers.push({ id: answer.id, selected: [...answer.selected], ...(answer.custom !== undefined ? { custom: answer.custom } : {}) });
  }
  return { answers };
}

async function bridgeAsk(request, next) {
  const classified = classifyRequest(request);
  if (!classified.ok) return handleBridgeFailure({ reason: 'unsupported', detail: classified.reason }, next);
  const safeRequest = { questions: sanitizedQuestions(request) };
  const result = await runHook({ hook_event_name: 'user-questions/request', tool_input: safeRequest }, request && request.signal);
  if (!result.ok) return handleBridgeFailure(result, next);
  try { return validateAnswer(JSON.parse(result.text), request); }
  catch (error) { return handleBridgeFailure({ reason: 'malformed-answer', detail: String(error && error.message || error) }, next); }
}

function installWaterfallBridge(ctx) {
  if (typeof ctx.on !== 'function') return undefined;
  return ctx.on('user-questions/request', (request, next) => bridgeAsk(request, next), { prepend: true });
}

function installLegacyOfficialProvider(ctx, service) {
  if (service.provider !== undefined) return undefined;
  try {
    const dispose = service.registerProvider({ ask: request => bridgeAsk(request, () => Promise.reject(bridgeError('BOTMUX_ASK_BRIDGE_UNAVAILABLE', 'botmux question bridge declined request'))) });
    try { ctx.effect(() => dispose, 'botmux-dsh-question-bridge.legacy-provider'); } catch {}
    return dispose;
  } catch (error) {
    if (error && error.code === 'DUPLICATE_PROVIDER') return undefined;
    throw error;
  }
}
`;
}

function buildOrdinaryBridgePlugin(parts: HookCommandParts): string {
  return `// botmux generated DSH question bridge v${BRIDGE_VERSION}
import { spawn } from 'node:child_process';
${buildRuntimeBridgeSnippet(parts, 'dsh')}
export const name = 'botmux-dsh-question-bridge';
export function apply(ctx) {
  if (!isBotmuxSessionEnv(process.env) || process.env.BOTMUX_DSH_ASK_BRIDGE === '0') return;
  const service = ctx.get && ctx.get('userQuestions');
  if (service && typeof service.registerProvider === 'function') {
    installLegacyOfficialProvider(ctx, service);
    return;
  }
  installWaterfallBridge(ctx);
}
`;
}

/**
 * Structured readiness / turn-idle reporting for the dsh-tui wrapper plugin.
 *
 * WHY this exists: dsh-tui repaints a blinking cursor cell several times a
 * second even while completely idle. The worker's IdleDetector Strategy 2
 * requires `QUIESCENCE_MS` of PTY silence and re-arms on every feed, so a
 * dsh-tui session NEVER satisfies it → `markPromptReady()` is never called →
 * the first queued prompt is only written by the 90s hard timeout, and every
 * later turn end has no idle edge either.
 *
 * READINESS. The TUI hands us a precise in-process signal. Its
 * `openInjectChannel()` runs immediately after `await render(tree)` (first
 * frame flushed, composer mounted) and publishes
 * `~/.dsh-tui/inject/servers.json` with `{pid, sessionId, cwd, socketPath,
 * startedAt}` — the same record `dsh.nvim` discovers. Matching our own
 * `process.pid` there is the earliest trustworthy "UI is ready" evidence, so
 * the plugin fires `BOTMUX_READY_COMMAND` exactly once, and keeps the matched
 * session id as this process's own identity for the turn-idle channel below.
 *
 * TURN IDLE. `agent/status` is deliberately NOT the readiness trigger:
 * dsh-agent-loop only emits on a status CHANGE and the loop starts out idle,
 * so a fresh boot emits nothing at all. At the END of a turn the same property
 * makes it the perfect edge — one event per finished turn, never a synthetic
 * one at boot — so `status === 'idle'` fires `BOTMUX_TURN_IDLE_COMMAND`, which
 * the worker turns into `idleDetector.fireIdle()`.
 *
 * The turn identity is FROZEN INSIDE that callback, and carried in the payload
 * (protocol v2, see utils/turn-idle-report.ts). It must not be resolved later,
 * by the detached `botmux __turn-idle-v2` child: the worker rewrites the published
 * (turn, dispatch generation) pair before every literal write, and dsh-tui
 * steers busy-period input, so a report about turn A that reads the pair after
 * the next dispatch would claim turn B — and satisfy the worker's exact-match
 * fence while B was still running. Two CLI-visible sources are read
 * synchronously, newest evidence first:
 *   · `$BOTMUX_SEND_RELAY/${RELAY_ORIGIN_CAPABILITY_BASENAME}` — the
 *     per-dispatch token the worker rotates for read-isolated/sandboxed
 *     sessions, which also carries that generation's turn/attempt. Reporting it
 *     as the capability binds the claim to the generation it was minted for.
 *   · `$SESSION_DATA_DIR/cli-identity/<sessionId>.bin/.data/turn.json` — the
 *     same pair published for the trigger-user identity wrapper (see
 *     publishActiveTurn in core/cli-identity.ts). No token: the daemon still
 *     binds the claim to the origin its live capability names.
 * Neither readable ⇒ no report at all. "Late, never early": a lost edge only
 * leaves that turn to the existing paths, while an early one writes into a busy
 * CLI and settles the wrong turn.
 *
 * Everything here is fail-quiet: a missing env var, an unreadable discovery
 * file, or a failed spawn must never break the TUI boot. The worker keeps its
 * own fallback timeout, so a lost readiness signal degrades to the adapter's own
 * readyPattern / hard-cap path (the worker aligns its gate fallback with that
 * cap — a missing signal must not pre-empt it); a lost turn-idle just leaves
 * that turn to the existing paths.
 *
 * The inject path is resolved at RUNTIME through `homedir()` — the same way
 * dsh-tui itself computes `~/.dsh-tui` (utils/paths.js: `join(homedir(),
 * '.dsh-tui')`) — so it follows the session's HOME inside a sandbox instead of
 * pinning the worker's home.
 */
function buildDshTuiStatusSnippet(): string {
  return `
const BOTMUX_TURN_IDLE_PROTOCOL = ${TURN_IDLE_PROTOCOL_VERSION};
const BOTMUX_RELAY_CAPABILITY_FILE = ${jsonLiteral(RELAY_ORIGIN_CAPABILITY_BASENAME)};
const BOTMUX_READY_POLL_MS = 250;
const BOTMUX_STATUS_SIGNAL_TIMEOUT_MS = 15_000;
// Bounded: this adapter's ready-gate fallback is aligned with its own first-prompt
// hard cap (90s, see resolveReadySignalTimeoutMs), so polling much past that only
// keeps a timer alive for a signal nobody is waiting for anymore.
const BOTMUX_READY_POLL_LIMIT_MS = 120_000;
// Our own process start as an epoch-ms instant. A discovery record published by
// a PREVIOUS process that owned this same pid is not ours to claim: binding to
// it would publish "UI ready" for a TUI that has not rendered, and its session
// id would filter out every real agent/status event below.
const BOTMUX_PROCESS_STARTED_AT_MS = Date.now() - Math.round(process.uptime() * 1000);
const BOTMUX_PID_REUSE_TOLERANCE_MS = 1_000;
// Birth-stamp plausibility bounds (see botmuxRecordRejection). Epoch-ms floor:
// 2001-09-09, below which the value is a seconds stamp or a raw counter. Future
// allowance: clock skew only — a record claiming to be born a minute or more
// after this process started is not ours to claim either.
const BOTMUX_BIRTH_STAMP_MIN_MS = 1_000_000_000_000;
const BOTMUX_BIRTH_STAMP_FUTURE_TOLERANCE_MS = 60_000;
// Diagnostic trail for the fail-closed decisions below and for the ready
// dispatch. Rejections are silent by design (never disturb the TUI, never exec
// anything), which makes a genuine mis-kill — the feature quietly degrading to
// the 90s hard cap — impossible to tell apart from "the TUI has not published
// its record yet". One JSONL line per distinct event in the session's own data
// dir (\`<SESSION_DATA_DIR>/${READY_SIGNAL_LOG_DIR_NAME}/<BOTMUX_SESSION_ID>.log\`:
// the sandbox grants exactly that file readWrite, pre-created by the worker);
// the TUI's stdout is the screen, so stderr/console is deliberately NOT used.
const BOTMUX_SIGNAL_LOG_DIR = ${jsonLiteral(READY_SIGNAL_LOG_DIR_NAME)};
const BOTMUX_SIGNAL_LOG_MAX_BYTES = ${READY_SIGNAL_LOG_MAX_BYTES};
const BOTMUX_SIGNAL_LOG_MAX_KEYS = 32;
const BOTMUX_MAX_STATUS_JSON_BYTES = 256 * 1024;
const BOTMUX_MAX_TRACKED_AGENT_SESSIONS = 64;

let botmuxReadySignalled = false;
let botmuxReadyPollTimer;
let botmuxInjectSessionId;
let botmuxIdleSeq = 0;
const botmuxLoggedSignalEvents = new Set();

function isValidBotmuxSessionId(value) {
  return typeof value === 'string'
    && /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(value)
    && !value.includes('..');
}

/** Read at most expectedSize+1 bytes from an fd whose size was just fstat'd.
 *  A short read means the file was truncated after fstat; reading the extra
 *  byte means it grew afterwards. Either mismatch fails closed, so a
 *  concurrent writer cannot pull more than the size cap into memory or
 *  JSON.parse. */
function readBoundedJsonFd(fd, expectedSize) {
  if (!Number.isSafeInteger(expectedSize) || expectedSize <= 0
    || expectedSize > BOTMUX_MAX_STATUS_JSON_BYTES) {
    return undefined;
  }
  const buffer = Buffer.allocUnsafe(expectedSize + 1);
  let bytesRead;
  try {
    bytesRead = readSync(fd, buffer, 0, expectedSize + 1, 0);
  } catch {
    return undefined;
  }
  if (bytesRead !== expectedSize) return undefined;
  try {
    return JSON.parse(buffer.toString('utf8', 0, bytesRead));
  } catch {
    return undefined;
  }
}

function readBoundedRegularJsonFile(filePath) {
  let fd;
  try {
    fd = openSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile()) return undefined;
    return readBoundedJsonFd(fd, st.size);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

function botmuxStatusCommand(envKey) {
  const raw = process.env[envKey];
  return typeof raw === 'string' && raw.trim() ? raw.trim() : '';
}

/** Best-effort JSONL diagnostics; never throws, never writes twice per key.
 *
 *  Bounded twice: at most one line per (event, key) and at most
 *  BOTMUX_SIGNAL_LOG_MAX_KEYS lines PER PROCESS, and the file itself is
 *  truncated IN PLACE once it reaches BOTMUX_SIGNAL_LOG_MAX_BYTES — a session
 *  that restarts its TUI many times would otherwise grow one file without
 *  bound. In-place truncation (not replace) keeps the inode, which matters
 *  because the sandbox binds exactly this file. Uses a single O_NOFOLLOW fd
 *  so symlink targets and non-regular files are never truncated or written. */
function botmuxLogSignalEvent(event, fields) {
  const dataDir = process.env.SESSION_DATA_DIR;
  const sessionId = process.env.BOTMUX_SESSION_ID;
  if (!dataDir || !isValidBotmuxSessionId(sessionId)) return;
  const key = event + ':' + (fields?.sessionId ?? '') + ':' + String(fields?.startedAt ?? fields?.reason ?? '');
  if (botmuxLoggedSignalEvents.has(key) || botmuxLoggedSignalEvents.size >= BOTMUX_SIGNAL_LOG_MAX_KEYS) return;
  botmuxLoggedSignalEvents.add(key);
  const path = join(dataDir, BOTMUX_SIGNAL_LOG_DIR, sessionId + '.log');
  const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = openSync(path, flags, 0o600);
    const st = fstatSync(fd);
    if (!st.isFile()) return;
    if (st.size >= BOTMUX_SIGNAL_LOG_MAX_BYTES) ftruncateSync(fd, 0);
    const line = Buffer.from(JSON.stringify({ at: Date.now(), event, ...fields }) + '\\n', 'utf8');
    writeSync(fd, line, 0, line.length);
  } catch { /* diagnostics must never break the TUI boot */ }
  finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

/** FAIL-CLOSED birth check on a record's start instant.
 *
 *  Only an epoch-ms value inside [this process's start − 1s, now + clock skew]
 *  can be ours. Anything else — missing, non-finite, a seconds stamp, a raw
 *  counter like 1, or a significantly future value — is rejected rather than
 *  guessed at: accepting it is exactly how a PID-reuse leftover (or a
 *  hand-written row) claims our pid, releases the first-prompt gate for a TUI
 *  that has not rendered yet, and then filters out every real agent/status
 *  event because the bound session id is not the one the agent reports.
 *
 *  The record's startedAt is written by our own TUI right after the first
 *  frame (verified against live ~/.dsh-tui/inject/servers.json), so a genuine
 *  record always carries it. "never early" wins over "always signal": a lost
 *  readiness edge degrades to the adapter's readyPattern / 90s hard cap, while
 *  an early one writes into a TUI that cannot accept input.
 *
 *  Returns the rejection REASON (or undefined when the record is ours) so the
 *  caller can leave a diagnostic trail — the decision is deliberately silent,
 *  and a mis-kill must be distinguishable from "no record yet". */
function botmuxRecordRejection(entry) {
  const stamp = entry.startedAt;
  if (typeof stamp !== 'number' || !Number.isFinite(stamp)) return 'missing-or-invalid-startedAt';
  if (stamp < BOTMUX_BIRTH_STAMP_MIN_MS) return 'startedAt-not-epoch-ms';
  if (stamp > Date.now() + BOTMUX_BIRTH_STAMP_FUTURE_TOLERANCE_MS) return 'startedAt-in-the-future';
  if (stamp < BOTMUX_PROCESS_STARTED_AT_MS - BOTMUX_PID_REUSE_TOLERANCE_MS) return 'startedAt-before-this-process';
  return undefined;
}

/** The TUI process's own inject-channel record, or undefined while it has not
 *  published one yet (i.e. before its first frame). Records for our pid that
 *  fail the birth check above (PID-reuse leftovers, malformed stamps) are
 *  dropped — and logged once each; when several of ours exist (dsh-tui
 *  republishes on restart) the newest wins. */
function readBotmuxInjectRecord() {
  try {
    const parsed = readBoundedRegularJsonFile(join(homedir(), '.dsh-tui', 'inject', 'servers.json'));
    if (!Array.isArray(parsed)) return undefined;
    const mine = [];
    for (const entry of parsed) {
      if (!entry || entry.pid !== process.pid) continue;
      if (typeof entry.sessionId !== 'string' || entry.sessionId.trim().length === 0 || entry.sessionId.length > 256) {
        botmuxLogSignalEvent('inject-record-rejected', {
          reason: 'invalid-sessionId',
          pid: entry.pid,
          sessionId: typeof entry.sessionId === 'string' ? entry.sessionId.slice(0, 64) : '',
          startedAt: typeof entry.startedAt === 'number' ? entry.startedAt : null,
        });
        continue;
      }
      const rejection = botmuxRecordRejection(entry);
      if (rejection) {
        botmuxLogSignalEvent('inject-record-rejected', {
          reason: rejection,
          pid: entry.pid,
          sessionId: entry.sessionId,
          startedAt: typeof entry.startedAt === 'number' ? entry.startedAt : null,
        });
        continue;
      }
      mine.push(entry);
    }
    let best;
    for (const entry of mine) {
      const stamp = typeof entry.startedAt === 'number' ? entry.startedAt : -Infinity;
      const bestStamp = best && typeof best.startedAt === 'number' ? best.startedAt : -Infinity;
      if (!best || stamp >= bestStamp) best = entry;
    }
    return best;
  } catch {
    // Absent/corrupt discovery file, or the TUI has not rendered yet.
    return undefined;
  }
}

/** Bind — or RE-bind — this process to the session id of its own record. A
 *  one-shot claim kept a stale/reused-pid record's session id forever, which
 *  silently filtered out every real agent/status event afterwards. */
function botmuxBindInjectSession(record) {
  const live = record || readBotmuxInjectRecord();
  if (!live) return botmuxInjectSessionId;
  botmuxInjectSessionId = live.sessionId;
  return botmuxInjectSessionId;
}

/** Fire-and-forget "botmux <status>" subcommand. Never awaited, never blocks
 *  the TUI, never surfaces an error into the render loop. When the caller passes
 *  an \`outcome\` label, the exec's RESULT is recorded as
 *  \`<prefix>-spawned/-error/-exit/-timeout\`: that is the only way to tell "the
 *  signal never reached the worker" apart from "it was dispatched and the CLI
 *  died". Bounded (one line per outcome, whole trail capped) and never thrown.
 *  The per-turn idle reports pass no label: a turn can end many times per
 *  session and that channel has no bounded outcome vocabulary. */
function spawnBotmuxStatusCommand(command, payload, outcome) {
  const logOutcome = (kind, fields) => {
    if (!outcome) return;
    botmuxLogSignalEvent(outcome.prefix + '-' + kind, { sessionId: outcome.sessionId, ...fields });
  };
  let child;
  let timedOut = false;
  let killTimer;
  const clearKillTimer = () => {
    if (!killTimer) return;
    clearTimeout(killTimer);
    killTimer = undefined;
  };
  try {
    child = spawn(command, { shell: true, detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
  } catch (error) {
    logOutcome('error', { reason: 'spawn-threw', detail: String(error && error.message || error) });
    return;
  }
  const killDetached = (sig) => {
    if (child.pid) {
      try {
        process.kill(-child.pid, sig);
        return;
      } catch {}
    }
    try { child.kill(sig); } catch {}
  };
  const terminateDetached = () => {
    killDetached('SIGTERM');
    if (!killTimer) {
      killTimer = setTimeout(() => {
        killTimer = undefined;
        killDetached('SIGKILL');
      }, KILL_ESCALATION_MS);
      if (typeof killTimer.unref === 'function') killTimer.unref();
    }
  };
  const timer = setTimeout(() => {
    timedOut = true;
    logOutcome('timeout', { reason: 'still-running-at-timeout' });
    terminateDetached();
  }, BOTMUX_STATUS_SIGNAL_TIMEOUT_MS);
  if (typeof timer.unref === 'function') timer.unref();
  // 'spawn' is the only positive evidence a fire-and-forget exec can offer: the
  // OS really started it (an exit code alone would not distinguish "never ran").
  child.on('spawn', () => logOutcome('spawned', { pid: child.pid }));
  child.on('error', (error) => {
    clearTimeout(timer);
    clearKillTimer();
    logOutcome('error', {
      reason: String(error && error.code || 'spawn-error'),
      detail: String(error && error.message || error),
    });
  });
  child.on('exit', (code, signal) => {
    clearTimeout(timer);
    if (!timedOut) clearKillTimer();
    logOutcome('exit', {
      code: typeof code === 'number' ? code : null,
      signal: signal ?? null,
      timedOut,
    });
  });
  // Register stdin error handler BEFORE writing: a command that exits before
  // reading stdin closes the pipe, and the write below can fail with EPIPE.
  try { child.stdin.on('error', () => {}); } catch {}
  try { child.stdin.end(JSON.stringify(payload)); }
  catch { terminateDetached(); }
  try { child.unref(); } catch {}
}

function stopBotmuxReadyPoll() {
  if (!botmuxReadyPollTimer) return;
  clearInterval(botmuxReadyPollTimer);
  botmuxReadyPollTimer = undefined;
}

/** Exactly one exec per process: the ready edge is a one-shot startup event and
 *  a second "session_ready" would only re-open an already-released gate. */
function publishBotmuxReady() {
  if (botmuxReadySignalled) return;
  botmuxReadySignalled = true;
  stopBotmuxReadyPoll();
  const command = botmuxStatusCommand('BOTMUX_READY_COMMAND');
  const sessionId = botmuxInjectSessionId;
  if (!command) {
    // No consumer exists: nothing was dispatched. Say exactly that, instead of
    // logging a "ready" edge the worker can never receive.
    botmuxLogSignalEvent('ready-dispatch-skipped', { sessionId, reason: 'no-ready-command', pid: process.pid });
    return;
  }
  // Diagnostic counterpart to the rejection trail above: proves the channel DID
  // fire (and which record it bound to), so "no signal" can be told apart from
  // "mis-killed record". Deliberately named for what it proves — the exec has
  // not even been spawned yet, so it is an ATTEMPT, not a delivery.
  botmuxLogSignalEvent('ready-dispatch-attempted', { sessionId, pid: process.pid });
  spawnBotmuxStatusCommand(command, {}, { prefix: 'ready-dispatch', sessionId });
}

function pollBotmuxReady(startedAt) {
  if (botmuxReadySignalled) return;
  const record = readBotmuxInjectRecord();
  if (record) {
    botmuxBindInjectSession(record);
    publishBotmuxReady();
    return;
  }
  if (Date.now() - startedAt >= BOTMUX_READY_POLL_LIMIT_MS) stopBotmuxReadyPoll();
}

/** Validate a published (turn, generation[, token]) triple. A missing/invalid
 *  turn id means "no identity" — the report is dropped rather than guessed. */
function botmuxFrozenTurnIdentity(rawTurnId, rawAttempt, rawCapability) {
  const turnId = typeof rawTurnId === 'string' && rawTurnId.length > 0 && rawTurnId.length <= 256
    ? rawTurnId
    : undefined;
  if (!turnId) return undefined;
  const attempt = Number.isSafeInteger(rawAttempt) && rawAttempt > 0 ? rawAttempt : undefined;
  const capability = typeof rawCapability === 'string' && /^[a-f0-9]{32,128}$/i.test(rawCapability)
    ? rawCapability
    : undefined;
  return {
    turnId,
    ...(attempt !== undefined ? { dispatchAttempt: attempt } : {}),
    ...(capability ? { capability } : {}),
  };
}

/** Per-dispatch token + turn/attempt, as rotated by the worker for isolated
 *  sessions. This is the only source that also proves WHICH generation the
 *  claim belongs to, so it is preferred when present. */
function readBotmuxRelayTurnIdentity() {
  const relayDir = process.env.BOTMUX_SEND_RELAY;
  if (!relayDir) return undefined;
  const parsed = readBoundedRegularJsonFile(join(relayDir, BOTMUX_RELAY_CAPABILITY_FILE));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const expectedSessionId = process.env.BOTMUX_SESSION_ID;
  if (expectedSessionId && (typeof parsed.sessionId !== 'string' || parsed.sessionId !== expectedSessionId)) {
    return undefined;
  }
  const token = typeof parsed.capability === 'string' ? parsed.capability : parsed.token;
  return botmuxFrozenTurnIdentity(parsed.turnId, parsed.dispatchAttempt, token);
}

/** The turn/attempt pair the worker published for the turn now executing
 *  (publishActiveTurn, core/cli-identity.ts). Same layout, so keep in sync. */
function readBotmuxPublishedTurnIdentity() {
  const dataDir = process.env.SESSION_DATA_DIR;
  const sessionId = process.env.BOTMUX_SESSION_ID;
  if (!dataDir || !isValidBotmuxSessionId(sessionId)) return undefined;
  const parsed = readBoundedRegularJsonFile(
    join(dataDir, 'cli-identity', sessionId + '.bin', '.data', 'turn.json'),
  );
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  return botmuxFrozenTurnIdentity(parsed.turnId, parsed.dispatchAttempt, undefined);
}

/** Read the identity AT THE EVENT. Called synchronously from the agent/status
 *  handler, before anything is spawned: that instant is the only one where the
 *  published pair is guaranteed to still name the turn that just ended. */
function readBotmuxFrozenDispatchIdentity() {
  return readBotmuxRelayTurnIdentity() || readBotmuxPublishedTurnIdentity();
}

/** Structured end-of-turn idle edge for BOTMUX_TURN_IDLE_COMMAND. */
function reportBotmuxTurnIdle(identity) {
  const command = botmuxStatusCommand('BOTMUX_TURN_IDLE_COMMAND');
  // No inject binding means this process never published its discovery record,
  // so we cannot prove which session it owns. Stay silent: a mis-attributed
  // idle would settle a turn that is still running (never early).
  if (!command || !botmuxInjectSessionId || !identity) return;
  botmuxIdleSeq += 1;
  spawnBotmuxStatusCommand(command, {
    v: BOTMUX_TURN_IDLE_PROTOCOL,
    seq: botmuxIdleSeq,
    pid: process.pid,
    turnId: identity.turnId,
    ...(identity.dispatchAttempt !== undefined ? { dispatchAttempt: identity.dispatchAttempt } : {}),
    ...(identity.capability ? { capability: identity.capability } : {}),
  });
}

function installBotmuxStatusChannel(ctx) {
  stopBotmuxReadyPoll();
  const startedAt = Date.now();
  pollBotmuxReady(startedAt);
  if (!botmuxReadySignalled) {
    botmuxReadyPollTimer = setInterval(() => pollBotmuxReady(startedAt), BOTMUX_READY_POLL_MS);
    if (typeof botmuxReadyPollTimer.unref === 'function') botmuxReadyPollTimer.unref();
    if (typeof ctx.effect === 'function') {
      try { ctx.effect(() => stopBotmuxReadyPoll, 'botmux-dsh-tui-status-channel'); } catch {}
    }
  }
  if (typeof ctx.on !== 'function') return;
  const previousStatusBySession = new Map();
  try {
    const disposeStatus = ctx.on('agent/status', ({ agent, status } = {}) => {
      const agentSessionId = agent && agent.session && typeof agent.session.id === 'string' && agent.session.id.trim().length > 0
        ? agent.session.id
        : undefined;
      if (!agentSessionId || typeof status !== 'string') return;
      const prev = previousStatusBySession.get(agentSessionId);
      if (previousStatusBySession.has(agentSessionId)) {
        previousStatusBySession.delete(agentSessionId);
      } else if (previousStatusBySession.size >= BOTMUX_MAX_TRACKED_AGENT_SESSIONS) {
        for (const candidateKey of previousStatusBySession.keys()) {
          if (candidateKey !== botmuxInjectSessionId) {
            previousStatusBySession.delete(candidateKey);
            break;
          }
        }
        if (previousStatusBySession.size >= BOTMUX_MAX_TRACKED_AGENT_SESSIONS) {
          const oldest = previousStatusBySession.keys().next().value;
          if (oldest !== undefined) previousStatusBySession.delete(oldest);
        }
      }
      previousStatusBySession.set(agentSessionId, status);
      // dsh-agent-loop emits only when the status actually changed, so this is
      // exactly one report per finished turn (the loop starts out idle and
      // emits nothing at boot).
      if (status !== 'idle' || prev === 'idle') return;
      const boundSessionId = botmuxBindInjectSession();
      // Bind to the agent that owns THIS process's TUI: a sibling session
      // mounted in the same process must not settle our turn.
      if (!boundSessionId || agentSessionId !== boundSessionId) return;
      const identity = readBotmuxFrozenDispatchIdentity();
      reportBotmuxTurnIdle(identity);
    });
    if (typeof disposeStatus === 'function' && typeof ctx.effect === 'function') {
      try { ctx.effect(() => disposeStatus, 'botmux-dsh-tui-status-channel.agent-status'); } catch {}
    }
  } catch {
    // Event registration is best-effort; readiness keeps working without it.
  }
}
`;
}

function buildDshTuiWrapperPlugin(parts: HookCommandParts, originalDshTuiUrl: string): string {
  return `// botmux generated dsh-tui question wrapper v${BRIDGE_VERSION}
import { spawn } from 'node:child_process';
import { closeSync, constants, fstatSync, ftruncateSync, openSync, readSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import * as original from ${jsonLiteral(originalDshTuiUrl)};
${buildRuntimeBridgeSnippet(parts, 'dsh-tui')}
${buildDshTuiStatusSnippet()}
export { readBoundedJsonFd };
export const name = original.name;
export const inject = original.inject;
export const Config = original.Config;
const MAX_JS_EXPR_LENGTH = 512;
const MAX_JS_EXPR_DEPTH = 16;
function rawService(service) {
  return service && service[Symbol.for('cordis.original')] || service;
}
function isJsExpression(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value)
    && Object.prototype.hasOwnProperty.call(value, '__jsExpr')
    && typeof value.__jsExpr === 'string';
}
function isConfigObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function tokenizeJsExpression(expr) {
  const tokens = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (ch === ' ' || ch === '\\t' || ch === '\\n' || ch === '\\r') {
      i += 1;
      continue;
    }
    if (ch === '(' || ch === ')') {
      tokens.push({ type: ch });
      i += 1;
      continue;
    }
    if (ch === '?' && expr[i + 1] === '?') {
      tokens.push({ type: 'op', value: '??' });
      i += 2;
      continue;
    }
    if (ch === '|' && expr[i + 1] === '|') {
      tokens.push({ type: 'op', value: '||' });
      i += 2;
      continue;
    }
    if (ch === '\\'' || ch === '"') {
      const quote = ch;
      i += 1;
      let str = '';
      let closed = false;
      while (i < expr.length) {
        const c = expr[i];
        if (c === '\\n' || c === '\\r') {
          throw new Error('unterminated string literal in __jsExpr');
        }
        if (c === '\\\\') {
          i += 1;
          if (i >= expr.length) throw new Error('unterminated escape in __jsExpr');
          const esc = expr[i];
          if (esc === '\\\\') str += '\\\\';
          else if (esc === '\\'') str += '\\'';
          else if (esc === '"') str += '"';
          else if (esc === 'n') str += '\\n';
          else if (esc === 'r') str += '\\r';
          else if (esc === 't') str += '\\t';
          else if (esc === '0') str += '\\0';
          else throw new Error('unsupported escape sequence in __jsExpr');
          i += 1;
          continue;
        }
        if (c === quote) {
          closed = true;
          i += 1;
          break;
        }
        str += c;
        i += 1;
      }
      if (!closed) throw new Error('unterminated string literal in __jsExpr');
      tokens.push({ type: 'literal', value: str });
      continue;
    }
    if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_') {
      const start = i;
      while (i < expr.length) {
        const c = expr[i];
        if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c === '_' || c === '.') {
          i += 1;
        } else {
          break;
        }
      }
      const word = expr.slice(start, i);
      if (word === 'undefined') tokens.push({ type: 'literal', value: undefined });
      else if (word === 'null') tokens.push({ type: 'literal', value: null });
      else if (word === 'true') tokens.push({ type: 'literal', value: true });
      else if (word === 'false') tokens.push({ type: 'literal', value: false });
      else {
        const match = /^process\\.env\\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(word);
        if (!match) throw new Error('unsupported identifier in __jsExpr: ' + word);
        tokens.push({ type: 'env', name: match[1] });
      }
      continue;
    }
    throw new Error('unsupported syntax in __jsExpr');
  }
  return tokens;
}
function evaluateJsExpression(value) {
  const expr = value.__jsExpr;
  if (typeof expr !== 'string' || expr.length === 0 || expr.length > MAX_JS_EXPR_LENGTH) {
    throw new Error('invalid __jsExpr length');
  }
  const tokens = tokenizeJsExpression(expr);
  if (tokens.length === 0) throw new Error('empty __jsExpr');
  let pos = 0;
  function parseExpr(depth) {
    if (depth > MAX_JS_EXPR_DEPTH) throw new Error('__jsExpr nesting too deep');
    let result = parsePrimary(depth);
    let activeOp;
    while (pos < tokens.length && tokens[pos].type === 'op') {
      const op = tokens[pos].value;
      if (activeOp && activeOp !== op) {
        throw new Error('cannot mix ?? and || without parentheses in __jsExpr');
      }
      activeOp = op;
      pos += 1;
      const rhs = parsePrimary(depth);
      if (op === '??') result = result !== null && result !== undefined ? result : rhs;
      else result = result || rhs;
    }
    return result;
  }
  function parsePrimary(depth) {
    const tok = tokens[pos];
    if (!tok) throw new Error('unexpected end of __jsExpr');
    if (tok.type === '(') {
      pos += 1;
      const inner = parseExpr(depth + 1);
      if (!tokens[pos] || tokens[pos].type !== ')') {
        throw new Error('missing closing parenthesis in __jsExpr');
      }
      pos += 1;
      return inner;
    }
    if (tok.type === 'literal') {
      pos += 1;
      return tok.value;
    }
    if (tok.type === 'env') {
      pos += 1;
      return Object.prototype.hasOwnProperty.call(process.env, tok.name)
        ? process.env[tok.name]
        : undefined;
    }
    throw new Error('unexpected token in __jsExpr');
  }
  const evaluated = parseExpr(0);
  if (pos !== tokens.length) throw new Error('unexpected trailing tokens in __jsExpr');
  return evaluated;
}
function resolveDshTuiConfigExpressions(value) {
  if (!isJsExpression(value)) return value;
  return evaluateJsExpression(value);
}
function materializeDshTuiConfig(config) {
  if (!isConfigObject(config)) return config;
  const workspace = resolveDshTuiConfigExpressions(config.workspace);
  const preset = resolveDshTuiConfigExpressions(config.preset);
  const sessionId = resolveDshTuiConfigExpressions(config.sessionId);
  if (Object.is(workspace, config.workspace) && Object.is(preset, config.preset) && Object.is(sessionId, config.sessionId)) {
    return config;
  }
  return { ...config, workspace, preset, sessionId };
}
function originalDshTuiConfig(ctx, wrapperConfig) {
  let originalConfig;
  try {
    const entry = [...ctx.loader.entries()].find((candidate) => candidate.options && candidate.options.id === 'dsh-tui');
    if (entry && entry.options && entry.options.config !== undefined) originalConfig = entry.options.config;
  } catch {}
  if (originalConfig !== undefined) return materializeDshTuiConfig(originalConfig);
  if (isConfigObject(wrapperConfig) && Object.keys(wrapperConfig).length > 0) return materializeDshTuiConfig(wrapperConfig);
  throw new Error('botmux dsh-tui wrapper could not find original dsh-tui config');
}
function wrapLegacyProvider(service) {
  const target = rawService(service);
  if (!target || typeof target.registerProvider !== 'function') return () => {};
  const own = Object.getOwnPropertyDescriptor(target, 'registerProvider');
  const originalRegister = target.registerProvider.bind(target);
  let used = false;
  let restored = false;
  const wrappedRegister = (nativeProvider) => {
    if (used) return originalRegister(nativeProvider);
    const composite = {
      ask: async (request) => bridgeAsk(request, () => nativeProvider.ask(request)),
    };
    const result = originalRegister(composite);
    used = true;
    return result;
  };
  const restore = () => {
    if (restored) return;
    restored = true;
    try {
      if (target.registerProvider !== wrappedRegister) return;
      if (own) Object.defineProperty(target, 'registerProvider', own);
      else delete target.registerProvider;
    } catch {}
  };
  target.registerProvider = wrappedRegister;
  return restore;
}
export async function apply(ctx, config) {
  const effectiveConfig = originalDshTuiConfig(ctx, config);
  const botmuxSession = isBotmuxSessionEnv(process.env);
  // Readiness / turn-idle reporting is independent of the question-bridge kill
  // switch: disabling the bridge must not silently restore the 90s stall.
  if (botmuxSession) installBotmuxStatusChannel(ctx);
  if (!botmuxSession || process.env.BOTMUX_DSH_ASK_BRIDGE === '0') return original.apply(ctx, effectiveConfig);
  const service = ctx.get && ctx.get('userQuestions');
  const legacyRestore = service && typeof service.registerProvider === 'function'
    ? wrapLegacyProvider(service)
    : undefined;
  if (legacyRestore && typeof ctx.effect === 'function') {
    try { ctx.effect(() => () => legacyRestore(), 'botmux-dsh-tui-question-bridge.legacy-wrap'); } catch {}
  }
  if (!legacyRestore) installWaterfallBridge(ctx);
  try { return await original.apply(ctx, effectiveConfig); }
  finally { try { legacyRestore && legacyRestore(); } catch {} }
}
`;
}

function buildOrdinaryBridgePatch(pluginUrl: string, hash: string): string {
  return [
    '- insert:',
    `    - id: botmux-dsh-question-bridge-${hash}`,
    `      name: ${yamlSingleQuoted(pluginUrl)}`,
    '      inject:',
    '        - userQuestions',
    '',
  ].join('\n');
}

function buildDshTuiWrapperPatch(pluginUrl: string, hash: string): string {
  return [
    '- id: dsh-tui',
    '  disabled: true',
    '- insert:',
    `    - id: botmux-dsh-tui-wrapper-${hash}`,
    `      name: ${yamlSingleQuoted(pluginUrl)}`,
    '      inject:',
    '        - workspaceRegistry',
    '        - agents',
    '        - tuiWorkspaces',
    '        - tuiScenes',
    '        - tuiDialogs',
    '        - tuiStatus',
    '        - tuiShortcuts',
    '        - tuiRenderers',
    '        - tuiThemes',
    '        - userQuestions',
    '',
  ].join('\n');
}

export function ensureDshQuestionBridgePatch(
  opts: EnsureDshQuestionBridgePatchOptions,
): DshQuestionBridgePatch | null {
  if (process.env.BOTMUX_DSH_ASK_BRIDGE === '0') return null;
  const hook = opts.hookCommand ?? hookCommandParts(opts.cliId);
  const runtime = opts.cliId === 'dsh-tui' ? 'tui' : 'official';
  const originalDshTuiUrl = runtime === 'tui'
    ? resolveOriginalDshTuiEntryUrl(opts.dshTuiProfileDir ?? defaultDshTuiProfileDir(opts.homeDir ?? homedir()))
    : undefined;
  if (runtime === 'tui' && !originalDshTuiUrl) return null;
  const content = runtime === 'tui'
    ? buildDshTuiWrapperPlugin(hook, originalDshTuiUrl!)
    : buildOrdinaryBridgePlugin(hook);
  const salt = opts.buildSalt ?? '';
  const hash = sha256(JSON.stringify({ version: BRIDGE_VERSION, cliId: opts.cliId, hook, originalDshTuiUrl, salt, content })).slice(0, 16);
  const bridgeHome = canonicalPath(opts.homeDir ?? homedir());
  const root = join(bridgeHome, BRIDGE_ROOT_DIR, hash);
  const pluginPath = join(root, runtime === 'tui' ? 'dsh-tui-wrapper.mjs' : 'bridge.mjs');
  const pluginUrl = pathToFileURL(pluginPath).href;
  if (runtime === 'tui' && originalDshTuiUrl === pluginUrl) return null;
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const patchPath = join(root, 'cordis.patch.yml');
  atomicWriteFileSync(pluginPath, content, { mode: 0o600 });
  const patch = runtime === 'tui'
    ? buildDshTuiWrapperPatch(pluginUrl, hash)
    : buildOrdinaryBridgePatch(pluginUrl, hash);
  atomicWriteFileSync(patchPath, patch, { mode: 0o600 });
  return { patchPath, readonlyRoot: root, pluginPath };
}
