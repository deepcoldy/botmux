/**
 * Real end-to-end verification of default-on Claude Code UserPromptSubmit hook
 * injection:
 *  - Legacy bots.json with `envelopeInjection: "off"` / `"auto"` loads cleanly
 *    and runs hook mode by default without opt-in.
 *  - Real `installHook` -> `hasInstalledPromptHookCached` (no negative cache).
 *  - Virgin opening turn (registered in `activeSessions` with `worker: null`,
 *    `session.backendType: undefined`, resolved via `plannedOpeningBackendType`)
 *    produces bare PTY text without `<user_message>`, preserves `trustedCaller`,
 *    and moves `whiteboard` / `sender` / `mentions` / `availableBots` into a
 *    real sidecar on disk.
 *  - Post-build `<botmux_skills>` (`prepareCliPluginGeneration`) and LinkRef
 *    (`prepareLinkRefTurnPayload`) appends rekey short (<30 char) sidecars.
 *  - Source and standalone `user-prompt-hook` subprocesses claim via real loopback
 *    Daemon IPC `POST /api/sessions/:sid/prompt-ctx/claim` (both host HMAC and
 *    sandbox rotating capability auth), forwards `prompt_submitted` to worker,
 *    and prints valid `hookSpecificOutput.additionalContext` JSON with exit 0.
 *  - Legacy `PUT /api/bot-envelope-injection` and `GET /api/bot-default-oncall`
 *    stay backward-compatible without mutating `bots.json`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { tsRunnerPrefix } from './helpers/ts-runner.js';
import { config } from '../src/config.js';
import { invalidateGlobalConfigCache } from '../src/global-config.js';
import { __testOnly_resetBotRegistry, loadBotConfigs, registerBot } from '../src/bot-registry.js';
import {
  setIpcAuthSecret,
  setLarkAppId,
  startIpcServer,
  type IpcServerHandle,
} from '../src/core/dashboard-ipc-server.js';
import { daemonIpcAuthHeaders } from '../src/core/daemon-ipc-auth.js';
import { RELAY_ORIGIN_CAPABILITY_BASENAME } from '../src/core/managed-origin-capability.js';
import { buildFollowUpCliInput, buildNewTopicCliInput } from '../src/core/session-manager.js';
import { plannedOpeningBackendType } from '../src/core/opening-backend.js';
import {
  hasInstalledPromptHookCached,
  installHook,
  invalidatePromptHookPreflightCache,
} from '../src/adapters/hook-installer.js';
import { createCliAdapterSync } from '../src/adapters/cli/registry.js';
import { sanitizeClaudeInput } from '../src/adapters/cli/claude-code.js';
import { CLAUDE_NATIVE_WAKE_MARKER, NATIVE_WAKE_ATTEMPT_WINDOW_MS, NATIVE_WAKE_CLAIM_RETRY_MS } from '../src/services/claude-native-wake.js';
import { PEER_SCAN_BUDGET_MS } from '../src/core/loopback-peer-budget.js';
import { prepareCliPluginGeneration } from '../src/core/plugins/cli-generation.js';
import { installLocalSkill } from '../src/services/skill-registry-store.js';
import { createLinkRefRuntime } from '../src/services/link-ref-runtime.js';
import { initialLinkRefSources, prepareLinkRefTurnPayload } from '../src/core/link-ref-turn.js';
import {
  claimPromptContextAmongTurns,
  fingerprintPromptText,
  prefixOf,
  removePromptContextDir,
  writePromptContext,
} from '../src/services/prompt-context-store.js';
import { keepSessionRules } from '../src/services/codex-session-rules.js';
import * as workerPool from '../src/core/worker-pool.js';
import type { DaemonSession } from '../src/core/types.js';
import { currentNextStepTurnId, noteNextStepDirectSubmit } from '../src/core/reply-card-turn-ownership.js';
import { WrittenInputLedger } from '../src/services/prompt-submission-match.js';
import type { DaemonToWorker } from '../src/types.js';
import { loadWorkerMessageHandler } from './helpers/worker-function-harness.js';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const CLI_ENTRY = join(REPO_ROOT, 'src', 'cli.ts');
const STANDALONE_ENTRY = join(REPO_ROOT, 'src', 'standalone-entry.ts');
const HOST_SECRET = 'e2e-prompt-hook-host-secret-0123456789abcdef';
const CAPABILITY = 'abcdef01'.repeat(8);
const APP_ID = 'cli_e2e_hook_default_on';
const PROMPT_HOOK_ENTRIES = [
  { name: 'CLI', entry: CLI_ENTRY },
  { name: 'standalone', entry: STANDALONE_ENTRY },
];

async function runUserPromptHook(opts: {
  homeDir: string;
  dataDir: string;
  sessionId: string;
  ipcPort: number;
  prompt: string;
  relayDir?: string;
  entry?: string;
  promptId?: string;
  nativeWakePromptId?: string;
  /** The whole stdin payload, for hook events other than UserPromptSubmit. */
  payload?: Record<string, unknown>;
  /** The Codex thread whose model ran the CLI this hook belongs to. */
  codexThreadId?: string;
  /** The command an installed hooks.json has for it, run the way Codex does. */
  installed?: string;
}): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const { command, prefixArgs } = tsRunnerPrefix();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: opts.homeDir,
    SESSION_DATA_DIR: opts.dataDir,
    BOTMUX_SESSION_ID: opts.sessionId,
    BOTMUX_LARK_APP_ID: APP_ID,
    BOTMUX_DAEMON_IPC_PORT: String(opts.ipcPort),
  };
  delete env.BOTMUX_RIFF_HOST_TOOLS;
  if (opts.codexThreadId) env.CODEX_THREAD_ID = opts.codexThreadId;
  else delete env.CODEX_THREAD_ID;
  if (opts.relayDir) env.BOTMUX_SEND_RELAY = opts.relayDir;
  else delete env.BOTMUX_SEND_RELAY;
  if (opts.nativeWakePromptId) {
    env[CLAUDE_NATIVE_WAKE_MARKER] = opts.nativeWakePromptId + ':' + createHash('sha256').update(opts.prompt).digest('hex');
  } else delete env[CLAUDE_NATIVE_WAKE_MARKER];

  return new Promise((resolveDone, rejectDone) => {
    const [file, args] = opts.installed
      ? ['sh', ['-c', opts.installed]] as const
      : [command, [...prefixArgs, opts.entry ?? CLI_ENTRY, 'user-prompt-hook']] as const;
    const child = spawn(file, args, {
      cwd: REPO_ROOT,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* */ }
    }, 15_000);
    child.stdout.on('data', chunk => stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    child.stderr.on('data', chunk => stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    child.on('error', err => {
      clearTimeout(timer);
      rejectDone(err);
    });
    child.on('close', code => {
      clearTimeout(timer);
      resolveDone({
        status: code,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
    child.stdin.end(JSON.stringify(opts.payload ?? { prompt: opts.prompt,
      ...(opts.promptId ? { hook_event_name: 'UserPromptSubmit', prompt_id: opts.promptId } : {}),
    }));
  });
}

async function withFakeDaemon(status: number, run: (port: number) => Promise<void>): Promise<void> {
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: status === 403 ? 'origin_unproven' : 'test_failure' }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    await run((server.address() as { port: number }).port);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

describe('prompt-hook end-to-end (real user-prompt-hook + Daemon IPC + legacy bots.json)', () => {
  let rootDir: string;
  let homeDir: string;
  let dataDir: string;
  let botsPath: string;
  let globalConfigPath: string;
  let prevHome: string | undefined;
  let prevDataDirEnv: string | undefined;
  let prevBotsConfig: string | undefined;
  let prevGlobalConfig: string | undefined;
  let prevConfigDataDir: string;
  let handle: IpcServerHandle | null = null;

  beforeEach(async () => {
    rootDir = mkdtempSync(join(tmpdir(), 'botmux-hook-e2e-'));
    homeDir = join(rootDir, 'home');
    dataDir = join(homeDir, '.botmux', 'sessions');
    botsPath = join(homeDir, '.botmux', 'bots.json');
    globalConfigPath = join(homeDir, '.botmux', 'config.json');
    mkdirSync(join(homeDir, '.botmux'), { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(homeDir, '.botmux', '.dashboard-secret'), HOST_SECRET, { mode: 0o600 });

    prevHome = process.env.HOME;
    prevDataDirEnv = process.env.SESSION_DATA_DIR;
    prevBotsConfig = process.env.BOTS_CONFIG;
    prevGlobalConfig = process.env.BOTMUX_GLOBAL_CONFIG_FILE;
    prevConfigDataDir = config.session.dataDir;

    process.env.HOME = homeDir;
    process.env.SESSION_DATA_DIR = dataDir;
    process.env.BOTS_CONFIG = botsPath;
    process.env.BOTMUX_GLOBAL_CONFIG_FILE = globalConfigPath;
    config.session.dataDir = dataDir;

    invalidatePromptHookPreflightCache();
    __testOnly_resetBotRegistry();
    setIpcAuthSecret(HOST_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
  });

  afterEach(async () => {
    if (handle) await handle.close();
    handle = null;
    setIpcAuthSecret(null);
    setLarkAppId('');
    vi.restoreAllMocks();
    invalidatePromptHookPreflightCache();
    __testOnly_resetBotRegistry();

    config.session.dataDir = prevConfigDataDir;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevDataDirEnv === undefined) delete process.env.SESSION_DATA_DIR;
    else process.env.SESSION_DATA_DIR = prevDataDirEnv;
    if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
    else process.env.BOTS_CONFIG = prevBotsConfig;
    if (prevGlobalConfig === undefined) delete process.env.BOTMUX_GLOBAL_CONFIG_FILE;
    else process.env.BOTMUX_GLOBAL_CONFIG_FILE = prevGlobalConfig;

    rmSync(rootDir, { recursive: true, force: true });
  });

  const codexRollout = (...records: object[]) => {
    const path = join(rootDir, 'rollout-2026-12-24T10-00-00-e2e.jsonl');
    writeFileSync(path, [{ type: 'session_meta', payload: { id: 'e2e' } }, ...records].map(record => JSON.stringify(record) + '\n').join(''));
    return path;
  };
  const hookRecord = (text: string) => ({ type: 'response_item', payload: {
    type: 'message', role: 'developer', content: [{ type: 'input_text', text }],
  } });
  const declarations = (sessionId: string) => `<botmux_routing>规则</botmux_routing>\n\n<session_id>${sessionId}</session_id>`;

  it.each(PROMPT_HOOK_ENTRIES)('repeats the fixed declarations after a Codex compaction without a daemon via $name', async ({ entry }) => {
    const sessionId = 'e2e-compact';
    const rules = declarations(sessionId);
    const run = (payload: Record<string, unknown>) => runUserPromptHook({
      homeDir, dataDir, sessionId, ipcPort: 1, prompt: '', entry, payload: { hook_event_name: 'SessionStart', source: 'compact', ...payload },
    });
    const compacted = { type: 'compacted', payload: { message: '', replacement_history: [] } };
    const restored = { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: rules } };
    // The session was closed since, and its kept copy with it.
    const fromRollout = await run({ transcript_path: codexRollout(hookRecord(`${rules}\n\n<sender name="A" />`), compacted) });
    expect(fromRollout.status, fromRollout.stderr).toBe(0);
    expect(JSON.parse(fromRollout.stdout)).toEqual(restored);
    // A conversation whose opening went inline has nothing to repeat.
    expect(await run({ transcript_path: codexRollout(compacted) })).toMatchObject({ status: 0, stdout: '' });
    expect(await run({})).toMatchObject({ status: 0, stdout: '' });
    keepSessionRules(sessionId, rules, dataDir);
    const older = hookRecord(rules.replace('规则', '旧规则'));
    expect(JSON.parse((await run({ transcript_path: codexRollout(older, compacted) })).stdout)).toEqual(restored);
  });

  it('sends the declarations with a Codex turn only while the conversation lacks them', async () => {
    const sessionId = 'e2e-lost-opening';
    const rules = declarations(sessionId);
    const reminder = '<botmux_reminder>提醒</botmux_reminder>';
    let turn = 0;
    const ask = async (transcript_path: string) => {
      const turnId = `om_${++turn}`;
      vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
        session: { sessionId, status: 'active', cliId: 'codex' }, managedTurnOrigin: { turnId, capability: CAPABILITY },
      } as unknown as DaemonSession);
      writePromptContext(sessionId, turnId, `继续 ${turn}`, reminder);
      const hook = await runUserPromptHook({ homeDir, dataDir, sessionId, ipcPort: handle!.port, prompt: '',
        payload: { hook_event_name: 'UserPromptSubmit', prompt: `继续 ${turn}`, transcript_path } });
      return JSON.parse(hook.stdout).hookSpecificOutput.additionalContext;
    };
    keepSessionRules(sessionId, rules, dataDir);
    expect(await ask(codexRollout())).toBe(`${rules}\n\n${reminder}`);
    expect(await ask(codexRollout(hookRecord(rules)))).toBe(reminder);
  });

  it('tells a message typed in the terminal the declarations, but not a Codex the model runs', async () => {
    const sessionId = 'e2e-nested';
    const rules = declarations(sessionId);
    keepSessionRules(sessionId, rules, dataDir);
    const run = (codexThreadId?: string) => runUserPromptHook({ homeDir, dataDir, sessionId, ipcPort: 1, prompt: '', codexThreadId,
      payload: { hook_event_name: 'UserPromptSubmit', prompt: '检查改动', transcript_path: codexRollout() } });
    expect(JSON.parse((await run()).stdout).hookSpecificOutput.additionalContext).toBe(rules);
    expect(await run('01a2a8e2-af4e-74d0-8bed-878d7e302388')).toMatchObject({ status: 0, stdout: '' });
  });

  describe('of a bot with a CODEX_HOME of its own, run in the home directory: Codex starts the hook of both', () => {
    const sessionId = 'e2e-two-hooks';
    const reminder = '<botmux_reminder>提醒</botmux_reminder>';
    let commands: string[];
    let userPromptSubmitCommand: string;
    let transcript_path: string;
    const start = async (installed: string, payload: Record<string, unknown>, ipcPort = 1) => {
      const { status, stdout, stderr } = await runUserPromptHook({ homeDir, dataDir, sessionId, ipcPort, prompt: '', installed,
        payload: { transcript_path, cwd: homeDir, ...payload } });
      expect(status, stderr).toBe(0);
      return stdout ? JSON.parse(stdout).hookSpecificOutput.additionalContext as string : '';
    };
    const startBoth = (payload: Record<string, unknown>) => Promise.all(commands.map(command => start(command, payload)));
    beforeEach(() => {
      const { command, prefixArgs } = tsRunnerPrefix();
      userPromptSubmitCommand = [command, ...prefixArgs, CLI_ENTRY, 'user-prompt-hook'].map(arg => JSON.stringify(arg)).join(' ')
        .replace(/"user-prompt-hook"$/, 'user-prompt-hook');
      const codexHome = join(rootDir, 'bots', APP_ID, 'codex');
      commands = [codexHome, join(homeDir, '.codex')].map(dir => {
        const configPath = join(dir, 'hooks.json');
        mkdirSync(dir, { recursive: true });
        installHook('codex', { configPath, format: 'codex-hooks', userPromptSubmitCommand }, 'botmux hook codex');
        return JSON.parse(readFileSync(configPath, 'utf8')).hooks.UserPromptSubmit[0].hooks[0].command;
      });
      transcript_path = join(codexHome, 'sessions', 'rollout-2026-12-24T10-00-00-e2e.jsonl');
      mkdirSync(join(codexHome, 'sessions'));
      keepSessionRules(sessionId, declarations(sessionId), dataDir);
    });

    it.each([0, 1])('keeps the latest editable reply current when copy %i claims first', async first => {
      const turnId = 'om_codex_reply';
      const prompt = 'continue the task';
      writeFileSync(transcript_path, readFileSync(codexRollout()));
      writePromptContext(sessionId, turnId, prompt, reminder);
      const ledger = new WrittenInputLedger();
      ledger.noteWritten(turnId, prompt);
      const events: string[] = [];
      const ds = {
        session: { sessionId, status: 'active', cliId: 'codex', lastCliInputTurnId: turnId },
        currentTurnId: turnId,
        managedTurnOrigin: { turnId, capability: CAPABILITY },
        worker: { killed: false, connected: true, send: (msg: DaemonToWorker) => { void onSubmit(msg); } },
      } as unknown as DaemonSession;
      const onSubmit = loadWorkerMessageHandler('prompt_submitted', {
        isPromptReady: false, revokePromptReadiness: () => {}, idleDetector: undefined, log: () => {},
        writtenInputs: ledger, inFlightKeepaliveFingerprints: new Map(), KEEPALIVE_HOOK_CLAIM_MS: 30_000,
        send: ({ type }: { type: string }) => {
          events.push(type);
          if (type === 'direct_submit_started') noteNextStepDirectSubmit(ds);
        },
      });
      vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);
      const input = {
        hook_event_name: 'UserPromptSubmit', prompt,
        session_id: '01912027-1111-7777-8888-000000000001', turn_id: '01912027-1111-7777-8888-000000000002',
      };
      const added = [await start(commands[first]!, input, handle!.port),
        await start(commands[1 - first]!, input, handle!.port)].join('');
      ds.lastTurnTerminalTurnId = turnId;
      ds.lastTurnTerminalStatus = 'completed';
      expect(added.split(reminder)).toHaveLength(2);
      expect(added.split(declarations(sessionId))).toHaveLength(2);
      expect(events).toEqual(['prompt_submitted_input']);
      expect(currentNextStepTurnId(ds)).toBe(turnId);
      // A real later submit can have identical text. Even if only the
      // working-directory copy reaches the daemon it must still revoke the row.
      await start(commands[1]!, { ...input, turn_id: '01912027-1111-7777-8888-000000000003' }, handle!.port);
      expect(events).toEqual(['prompt_submitted_input', 'direct_submit_started']);
      expect(currentNextStepTurnId(ds)).toBeUndefined();
    }, 30_000);

    /** The daemon hands a context out once; `claimer` is the one that asks first. */
    it.each([
      ['its own hook gets the opening\'s context', 0, false],
      ['the other hook gets the opening\'s context', 1, false],
      ['the answer to its own hook is lost', 0, true],
      ['the answer to the other hook is lost', 1, true],
    ])('they add the declarations once when %s', async (_label, claimer, lost) => {
      writeFileSync(transcript_path, readFileSync(codexRollout()));
      const opening = `${declarations(sessionId)}\n\n${reminder}`;
      let claims = 0;
      const server = createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          if (req.method !== 'POST') { res.writeHead(404).end(); return; } // someone else on this host
          const first = claims++ === 0;
          if (first && lost) req.socket.destroy();
          else res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, ...(first ? { envelope: opening } : {}) }));
        });
      });
      await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
      const { port } = server.address() as { port: number };
      try {
        const turn = { hook_event_name: 'UserPromptSubmit', prompt: '继续' };
        const added = [await start(commands[claimer]!, turn, port), await start(commands[1 - claimer]!, turn, port)].join('');
        expect(claims).toBe(2);
        expect(added.split(declarations(sessionId))).toHaveLength(2);
        expect(added.split(reminder)).toHaveLength(lost ? 1 : 2);
      } finally {
        server.closeAllConnections();
        await new Promise<void>(done => server.close(() => done()));
      }
    });

    it('they add the declarations once for a message typed in the terminal, and after a compaction', async () => {
      writeFileSync(transcript_path, readFileSync(codexRollout()));
      expect(await startBoth({ hook_event_name: 'UserPromptSubmit', prompt: '继续' })).toEqual([declarations(sessionId), '']);
      writeFileSync(transcript_path, readFileSync(codexRollout(
        hookRecord(declarations(sessionId)), { type: 'compacted', payload: { message: '', replacement_history: [] } })));
      expect(await startBoth({ hook_event_name: 'SessionStart', source: 'compact' })).toEqual([declarations(sessionId), '']);
    });

    it('neither leaves them to the other in a Codex that loaded both before an upgrade', async () => {
      commands = [userPromptSubmitCommand, userPromptSubmitCommand];
      writeFileSync(transcript_path, readFileSync(codexRollout()));
      expect(await startBoth({ hook_event_name: 'UserPromptSubmit', prompt: '继续' }))
        .toEqual([declarations(sessionId), declarations(sessionId)]);
    });
  });

  describe('a hook that has to ask more than once still reports one submission', () => {
    const sessionId = 'e2e-asks-again';
    const prompt = '帮我查下登录报错';
    /** What the worker tells the daemon about the prompt, given what it wrote itself. */
    async function submit(written: string[], onReport?: (ds: { typeAheadPromptTurnIds: string[] }) => void) {
      const events: Array<{ type: string; turnId?: string }> = [];
      const ledger = new WrittenInputLedger();
      for (const turnId of written) ledger.noteWritten(turnId, prompt);
      const onPromptSubmitted = loadWorkerMessageHandler('prompt_submitted', {
        isPromptReady: false, revokePromptReadiness: () => {}, idleDetector: undefined, log: () => {},
        writtenInputs: ledger, inFlightKeepaliveFingerprints: new Map(), KEEPALIVE_HOOK_CLAIM_MS: 30_000,
        send: ({ type, turnId }: { type: string; turnId?: string }) => { events.push({ type, ...(turnId ? { turnId } : {}) }); },
      });
      const ds = {
        session: { sessionId, status: 'active', cliId: 'claude-code' },
        managedTurnOrigin: { turnId: 'om_running', capability: CAPABILITY },
        typeAheadPromptTurnIds: [] as string[],
        worker: { killed: false, connected: true, send: (message: DaemonToWorker) => {
          void onPromptSubmitted(message);
          onReport?.(ds);
        } },
      };
      vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds as unknown as DaemonSession);
      const hook = await runUserPromptHook({ homeDir, dataDir, sessionId, ipcPort: handle!.port, prompt });
      expect(hook.status, hook.stderr).toBe(0);
      return { events, stdout: hook.stdout };
    }

    it('for a turn whose context went inline', async () => {
      expect(await submit(['om_inline'])).toEqual({ events: [{ type: 'prompt_submitted_input', turnId: 'om_inline' }], stdout: '' });
    });

    it('for a queued message the daemon learns about only after the first request', async () => {
      writePromptContext(sessionId, 'om_queued', prompt, '<sender name="A" />');
      const { events, stdout } = await submit(['om_queued'], ds => { setTimeout(() => { ds.typeAheadPromptTurnIds = ['om_queued']; }, 100); });
      expect(events).toEqual([{ type: 'prompt_submitted_input', turnId: 'om_queued' }]);
      expect(JSON.parse(stdout).hookSpecificOutput.additionalContext).toBe('<sender name="A" />');
    });

    it('for a message typed in the terminal', async () => {
      expect((await submit([])).events).toEqual([{ type: 'direct_submit_started' }]);
    });
  });

  it.each(PROMPT_HOOK_ENTRIES)('keeps ordinary same-prefix claims working after a native wake via $name', async ({ entry }) => {
    const sessionId = 'e2e-native-wake';
    const turnId = 'om_existing';
    const worker = new EventEmitter();
    const send = vi.fn((message: { nativeWake?: { requestId: string } }, callback?: (error?: Error | null) => void) => {
      callback?.(null);
      if (message.nativeWake) worker.emit('message', {
        type: 'prompt_submitted_processed', requestId: message.nativeWake.requestId, disposition: 'retained',
      });
    });
    const ds = {
      session: { sessionId, status: 'active', cliId: 'claude-code' },
      worker: Object.assign(worker, { connected: true, killed: false, send }),
      managedTurnOrigin: { turnId, capability: CAPABILITY },
      workerGeneration: 1,
    } as unknown as DaemonSession;
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);

    const nativeWakePromptId = 'ba5278d1-aef0-499c-a707-e7fe8899f8c1';
    const prompt = '<task-notification>\n<task-id>fixture-task</task-id>\n<status>completed</status>\n</task-notification>';
    expect(writePromptContext(sessionId, turnId, prompt, 'IM context')).toBe('written');
    const registry = join(dataDir, 'dashboard-daemons');
    mkdirSync(registry, { recursive: true });
    writeFileSync(join(registry, `${APP_ID}.json`), JSON.stringify({
      larkAppId: APP_ID, ipcPort: handle!.port, lastHeartbeat: Date.now(),
    }));
    const hook = { homeDir, dataDir, sessionId, ipcPort: 1, prompt, nativeWakePromptId, entry };

    const native = await runUserPromptHook({ ...hook, promptId: nativeWakePromptId });
    expect(native.status).toBe(0);
    expect(native.stdout).toBe('');
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toMatchObject({ type: 'prompt_submitted', at: expect.any(Number), nativeWake: { turnId, taskIds: ['fixture-task'] } });

    const ordinary = await runUserPromptHook({ ...hook, promptId: 'c57ae40e-bce7-40a0-9548-dabe5b697c14' });
    expect(ordinary.status).toBe(0);
    expect(JSON.parse(ordinary.stdout).hookSpecificOutput.additionalContext).toBe('IM context');
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0]).toEqual({ type: 'prompt_submitted', at: expect.any(Number), fingerprint: fingerprintPromptText(prompt), prefix: prefixOf(prompt) });
  });

  it.each([200, 400, 403, 404, 500, 503])('blocks a recognized native wake after an unconfirmed daemon HTTP %s', async (status) => {
    const sessionId = `e2e-native-http-${status}`;
    const prompt = '<task-notification>\n<task-id>fixture-task</task-id>\n<status>completed</status>\n</task-notification>';
    const promptId = 'ba5278d1-aef0-499c-a707-e7fe8899f8c1';
    await withFakeDaemon(status, async ipcPort => {
      const result = await runUserPromptHook({
        homeDir, dataDir, sessionId, ipcPort, prompt, promptId, nativeWakePromptId: promptId,
      });
      expect(result.status).toBe(2);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('Botmux could not check this background wake');
    });
  });

  it.each([
    ...PROMPT_HOOK_ENTRIES.map(hook => ({ ...hook, isolated: false })),
    { name: 'isolated CLI without a live turn', entry: CLI_ENTRY, isolated: true },
  ])('retries an unconfirmed native wake with the same request id via $name', async ({ entry, isolated }) => {
    const sessionId = 'e2e-native-retry-request-id';
    const prompt = '<task-notification>\n<task-id>fixture-task</task-id>\n<status>completed</status>\n</task-notification>';
    const promptId = 'ba5278d1-aef0-499c-a707-e7fe8899f8c1';
    const requests: Array<{ nativeWakeRequestId?: unknown; nativeWakeDeadlineAt?: unknown }> = [];
    const server = createServer((req, res) => {
      let raw = '';
      req.on('data', chunk => { raw += chunk; });
      req.on('end', () => {
        try {
          requests.push(JSON.parse(raw) as { nativeWakeRequestId?: unknown; nativeWakeDeadlineAt?: unknown });
        } catch {
          requests.push({});
        }
        const unconfirmed = requests.length === 1;
        res.writeHead(unconfirmed ? 503 : 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(unconfirmed
          ? { ok: false, error: 'native_wake_worker_unconfirmed' }
          : { ok: true }));
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const relayDir = isolated ? join(rootDir, 'empty-relay') : undefined;
      if (relayDir) mkdirSync(relayDir);
      const started = Date.now();
      const result = await runUserPromptHook({
        homeDir, dataDir, sessionId, relayDir,
        ipcPort: (server.address() as { port: number }).port,
        prompt, promptId, nativeWakePromptId: promptId, entry,
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toBe('');
      expect(requests).toHaveLength(2);
      const firstId = requests[0]?.nativeWakeRequestId;
      expect(firstId).toMatch(/^[a-f0-9]{32}$/);
      expect(requests[1]?.nativeWakeRequestId).toBe(firstId);
      const firstDeadlineAt = requests[0]?.nativeWakeDeadlineAt;
      expect(Number.isSafeInteger(firstDeadlineAt)).toBe(true);
      expect(requests[1]?.nativeWakeDeadlineAt).toBe(firstDeadlineAt);
      if (isolated) {
        expect(Number(firstDeadlineAt) - started).toBeGreaterThan(PEER_SCAN_BUDGET_MS + NATIVE_WAKE_ATTEMPT_WINDOW_MS);
      } else {
        expect(Number(firstDeadlineAt)).toBeLessThanOrEqual(Date.now() + NATIVE_WAKE_CLAIM_RETRY_MS);
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('retries a native wake after origin_unproven when the live capability appears late', async () => {
    const sessionId = 'e2e-native-late-capability';
    const prompt = '<task-notification>\n<task-id>fixture-task</task-id>\n<status>completed</status>\n</task-notification>';
    const promptId = 'ba5278d1-aef0-499c-a707-e7fe8899f8c1';
    // The hook picks the long peer-scan deadline while this relay is empty.
    // The real server writes the live-turn capability into it during the first
    // (403 origin_unproven) request, so the retry re-reads the credential but
    // still carries the frozen long deadline.
    const relayDir = join(rootDir, 'late-relay');
    mkdirSync(relayDir, { recursive: true });
    const capability = 'a'.repeat(64);
    const worker = new EventEmitter();
    const send = vi.fn((message: { nativeWake?: { requestId: string } }) => {
      if (message.nativeWake) {
        worker.emit('message', {
          type: 'prompt_submitted_processed', requestId: message.nativeWake.requestId, disposition: 'retained',
        });
      }
    });
    const ds = {
      session: { sessionId, status: 'active', cliId: 'claude-code' },
      managedTurnOrigin: { turnId: 'om_live', capability },
      workerGeneration: 1,
      worker: Object.assign(worker, { connected: true, killed: false, send }),
    } as unknown as DaemonSession;
    let capabilityPublished = false;
    vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation((id: string) => {
      if (id === sessionId && !capabilityPublished) {
        capabilityPublished = true;
        const capabilityPath = join(relayDir, '.botmux-origin-capability.json');
        writeFileSync(capabilityPath, JSON.stringify({
          sessionId, capability, turnId: 'om_live',
        }), { mode: 0o600 });
        chmodSync(capabilityPath, 0o600);
      }
      return id === sessionId ? ds : undefined;
    });
    const result = await runUserPromptHook({
      homeDir, dataDir, sessionId, relayDir,
      ipcPort: handle!.port, prompt, promptId, nativeWakePromptId: promptId,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    expect(capabilityPublished).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0].nativeWake).toMatchObject({ turnId: 'om_live' });
  });

  it.each(PROMPT_HOOK_ENTRIES)('retries a lost native-wake response with the same identity via $name', async ({ entry }) => {
    const sessionId = 'e2e-native-response-loss';
    const prompt = '<task-notification>\n<task-id>fixture-task</task-id>\n<status>completed</status>\n</task-notification>';
    const promptId = 'ba5278d1-aef0-499c-a707-e7fe8899f8c1';
    const requests: Array<{ nativeWakeRequestId?: unknown; nativeWakeDeadlineAt?: unknown }> = [];
    const server = createServer((req, res) => {
      let raw = '';
      req.on('data', chunk => { raw += chunk; });
      req.on('end', () => {
        try {
          requests.push(JSON.parse(raw) as { nativeWakeRequestId?: unknown; nativeWakeDeadlineAt?: unknown });
        } catch {
          requests.push({});
        }
        // The complete request reached the server, but its response channel
        // disappeared. Native idempotency makes a same-identity retry safe.
        if (requests.length === 1) {
          req.socket.destroy();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const result = await runUserPromptHook({
        homeDir, dataDir, sessionId,
        ipcPort: (server.address() as { port: number }).port,
        prompt, promptId, nativeWakePromptId: promptId, entry,
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toBe('');
      expect(requests).toHaveLength(2);
      expect(requests[1]?.nativeWakeRequestId).toBe(requests[0]?.nativeWakeRequestId);
      expect(requests[1]?.nativeWakeDeadlineAt).toBe(requests[0]?.nativeWakeDeadlineAt);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it.each(PROMPT_HOOK_ENTRIES)('blocks a native wake on a dead port and accepts ordinary prompts via $name', async ({ entry }) => {
    const sessionId = 'e2e-native-dead-port';
    const prompt = '<task-notification>\n<task-id>fixture-task</task-id>\n<status>failed</status>\n</task-notification>';
    const promptId = 'ba5278d1-aef0-499c-a707-e7fe8899f8c1';
    const hook = { homeDir, dataDir, sessionId, ipcPort: 1, entry };
    const native = await runUserPromptHook({ ...hook, prompt, promptId, nativeWakePromptId: promptId });
    expect(native.status).toBe(2);
    expect(native.stderr).toContain('Botmux could not check this background wake');

    const ordinary = await runUserPromptHook({ ...hook, prompt: 'ordinary input' });
    expect(ordinary.status).toBe(0);
    expect(ordinary.stdout).toBe('');
  });

  it('blocks a native wake when the sandbox origin capability remains stale after retries', async () => {
    const sessionId = 'e2e-native-stale-capability';
    const prompt = '<task-notification>\n<task-id>fixture-task</task-id>\n<status>completed</status>\n</task-notification>';
    const promptId = 'ba5278d1-aef0-499c-a707-e7fe8899f8c1';
    const worker = new EventEmitter();
    const send = vi.fn();
    const ds = {
      session: { sessionId, status: 'active', cliId: 'claude-code' },
      worker: Object.assign(worker, { connected: true, killed: false, send }),
      managedTurnOrigin: { turnId: 'om_current', capability: CAPABILITY },
      workerGeneration: 1,
    } as unknown as DaemonSession;
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);
    const relayDir = join(rootDir, 'stale-relay');
    mkdirSync(relayDir, { recursive: true });
    writeFileSync(join(relayDir, RELAY_ORIGIN_CAPABILITY_BASENAME), JSON.stringify({
      sessionId, capability: '0'.repeat(64), turnId: 'om_stale', ipcPort: handle!.port,
    }), { mode: 0o600 });

    const result = await runUserPromptHook({
      homeDir, dataDir, sessionId, ipcPort: handle!.port, relayDir,
      prompt, promptId, nativeWakePromptId: promptId,
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('Botmux could not check this background wake');
    expect(send).not.toHaveBeenCalled();
  });

  it('runs default-on opening + skill rekey + follow-up LinkRef rekey + legacy bots.json compat end-to-end', async () => {
    // 1. Legacy bots.json with explicit `"envelopeInjection": "off"` must load
    //    without error and still use default-on hook injection.
    const claudeProfileDir = join(homeDir, '.claude');
    const settingsPath = join(claudeProfileDir, 'settings.json');
    const legacyBotsRaw = JSON.stringify([
      {
        larkAppId: APP_ID,
        larkAppSecret: 'secret-e2e',
        cliId: 'claude-code',
        cliConfigDir: claudeProfileDir,
        replyDelivery: 'send',
        envelopeInjection: 'off',
      },
      {
        larkAppId: 'cli_e2e_legacy_auto',
        larkAppSecret: 'secret-e2e-2',
        cliId: 'claude-code',
        envelopeInjection: 'auto',
      },
    ], null, 2);
    writeFileSync(botsPath, legacyBotsRaw);
    const loadedConfigs = loadBotConfigs();
    expect(loadedConfigs).toHaveLength(2);
    expect(loadedConfigs[0]).not.toHaveProperty('envelopeInjection');
    expect(loadedConfigs[1]).not.toHaveProperty('envelopeInjection');
    loadedConfigs.forEach(c => registerBot(c));
    setLarkAppId(APP_ID);

    // 2. Negative preflight is NOT cached: false before install -> immediately true after installHook.
    expect(hasInstalledPromptHookCached(settingsPath)).toBe(false);
    installHook('claude-code', {
      configPath: settingsPath,
      format: 'claude-settings',
      userPromptSubmitCommand: `node ${CLI_ENTRY} user-prompt-hook`,
    }, `node ${CLI_ENTRY} hook claude-code`);
    expect(hasInstalledPromptHookCached(settingsPath)).toBe(true);

    // 3. Virgin opening registered in activeSessions with worker=null and
    //    session.backendType=undefined (real production pre-fork state!).
    const sessionId = 'e2e-sess-opening';
    const openingTurnId = 'om_e2e_opening_1';
    const virginDs = {
      session: {
        sessionId,
        status: 'active',
        chatId: 'oc_e2e_chat',
        backendType: undefined,
      },
      larkAppId: APP_ID,
      chatId: 'oc_e2e_chat',
      worker: null,
      hasHistory: false,
    } as unknown as DaemonSession;
    const registry = new Map<string, DaemonSession>([['k', virginDs]]);
    vi.spyOn(workerPool, 'getActiveSessionsRegistry').mockReturnValue(registry);

    const plannedBackend = plannedOpeningBackendType(virginDs, 'claude-code', loadedConfigs[0]);
    expect(plannedBackend).toBe(config.daemon.backendType);

    const rawUserMsg = '\u200B👨\u200D👩\u200D👧\u200D👦 查下登录报错';
    const trustedCaller = { openId: 'ou_caller_e2e', isBot: false };
    const opening = buildNewTopicCliInput(
      rawUserMsg,
      sessionId,
      'claude-code',
      undefined,
      undefined,
      [{ name: 'Alice', openId: 'ou_alice' }],
      [{ name: 'HelperBot', displayName: 'HelperBot', openId: 'ou_helper' }],
      undefined,
      { name: 'MainBot', openId: 'ou_main' },
      'zh',
      { openId: 'ou_sender_e2e', type: 'user', name: 'Tester' },
      {
        larkAppId: APP_ID,
        chatId: 'oc_e2e_chat',
        turnId: openingTurnId,
        sessionBackendType: plannedBackend,
        trustedCaller,
      },
    );

    expect(opening.content).toBe(rawUserMsg);
    expect(opening.content).not.toContain('<user_message>');
    expect(opening.content).not.toContain('<available_bots');
    expect(opening.trustedCaller).toEqual(trustedCaller);

    // 4. Worker appends <botmux_skills> to this short (<30 char) opening via
    //    prepareCliPluginGeneration -> sidecar rekeys transparently.
    const skillDir = join(rootDir, 'skills', 'deploy-helper');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: deploy-helper\ndescription: Deploy checks\n---\nCheck logs.\n');
    installLocalSkill(skillDir, { link: false });
    // This e2e covers the visible prompt-channel catalog and its sidecar rekey
    // through the real hook. Claude auto/native now delivers via --plugin-dir
    // only, so pin the preserved explicit prompt delivery for this assertion.
    writeFileSync(globalConfigPath, JSON.stringify({ skills: { delivery: 'prompt' } }));
    invalidateGlobalConfigCache();
    const generation = prepareCliPluginGeneration({
      sessionId,
      bot: {
        larkAppId: APP_ID,
        skills: { include: ['skill:deploy-helper'] },
      },
      dataDir,
      cliId: 'claude-code',
      adapter: createCliAdapterSync('claude-code', undefined, { configDir: claudeProfileDir }),
      workingDir: rootDir,
      prompt: opening.content,
      turnId: openingTurnId,
      replacesPriorGeneration: false,
    });
    expect(generation.prompt).toContain('<botmux_skills');
    expect(generation.prompt).not.toBe(opening.content);

    // 5. Simulate live worker submitting sanitized prompt to Claude Code ->
    //    real `src/cli.ts user-prompt-hook` subprocess claims via real IPC!
    const workerMessages: unknown[] = [];
    const liveWorker = {
      killed: false,
      connected: true,
      send: (msg: unknown, cb?: (err?: Error | null) => void) => {
        workerMessages.push(msg);
        cb?.(null);
      },
    };
    const liveDs = {
      ...virginDs,
      worker: liveWorker,
      session: { ...virginDs.session, backendType: plannedBackend },
      initConfig: { sessionId, cliId: 'claude-code', backendType: plannedBackend, cliConfigDir: claudeProfileDir, sandbox: 'off' },
      managedTurnOrigin: { turnId: openingTurnId, capability: CAPABILITY },
    } as unknown as DaemonSession;
    registry.set('k', liveDs);
    vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(sid => (sid === sessionId ? liveDs : undefined));

    const claudeTypedOpening = sanitizeClaudeInput(generation.prompt);
    // Opening success claim stays on the source/dist CLI entry so the cli.ts
    // dispatch wiring (not only the standalone leaf branch) is regression-covered.
    const openingHookRes = await runUserPromptHook({
      homeDir,
      dataDir,
      sessionId,
      ipcPort: handle!.port,
      prompt: claudeTypedOpening,
    });
    expect(openingHookRes.status).toBe(0);
    const openingHookJson = JSON.parse(openingHookRes.stdout) as {
      hookSpecificOutput: { hookEventName: string; additionalContext: string };
    };
    expect(openingHookJson.hookSpecificOutput.hookEventName).toBe('UserPromptSubmit');
    expect(openingHookJson.hookSpecificOutput.additionalContext).toContain('<sender ');
    expect(openingHookJson.hookSpecificOutput.additionalContext).toContain('<mentions>');
    expect(openingHookJson.hookSpecificOutput.additionalContext).toContain('<available_bots');
    expect(workerMessages.some(m => (m as { type?: string }).type === 'prompt_submitted')).toBe(true);

    // Second claim for the same turn is a clean fail-open no-op (sidecar unlinked on first claim).
    // Route the replay through the standalone entry to cover its empty-output miss path.
    const replayHookRes = await runUserPromptHook({
      entry: STANDALONE_ENTRY,
      homeDir,
      dataDir,
      sessionId,
      ipcPort: handle!.port,
      prompt: claudeTypedOpening,
    });
    expect(replayHookRes.status).toBe(0);
    expect(replayHookRes.stdout).toBe('');

    // 6. Follow-up turn + LinkRef companion append on short (<30 char) message,
    //    claimed via sandbox capability relay auth (`BOTMUX_SEND_RELAY`).
    const followUpTurnId = 'om_e2e_followup_2';
    liveDs.managedTurnOrigin = { turnId: followUpTurnId, capability: CAPABILITY } as DaemonSession['managedTurnOrigin'];
    const relayDir = join(rootDir, 'relay');
    mkdirSync(relayDir, { recursive: true });
    // Put live IPC port in the relay capability file while passing a stale/dead
    // BOTMUX_DAEMON_IPC_PORT to prove user-prompt-hook prefers claim.ipcPort on
    // reattached sandboxed persistent panes.
    writeFileSync(
      join(relayDir, RELAY_ORIGIN_CAPABILITY_BASENAME),
      JSON.stringify({ sessionId, capability: CAPABILITY, turnId: followUpTurnId, ipcPort: handle!.port }),
      { mode: 0o600 },
    );

    const followUp = buildFollowUpCliInput('看下这个链接', sessionId, {
      cliId: 'claude-code',
      larkAppId: APP_ID,
      chatId: 'oc_e2e_chat',
      sessionBackendType: plannedBackend,
      turnId: followUpTurnId,
      sender: { openId: 'ou_sender_e2e', type: 'user', name: 'Tester' },
      messageLocation: { messageId: followUpTurnId, rootMessageId: 'om_root' },
      linkRefMode: 'enabled',
    });
    expect(followUp.content).toBe('看下这个链接');

    const linkRefRuntime = createLinkRefRuntime(dataDir);
    try {
      const preparedFollowUp = prepareLinkRefTurnPayload({
        runtime: linkRefRuntime,
        key: { appId: APP_ID, sessionId, turnId: followUpTurnId, dispatchAttempt: 1 },
        mode: 'enabled',
        payload: {
          ...followUp,
          linkRefs: {
            mode: 'enabled',
            sources: initialLinkRefSources({ userText: '看下这个链接 https://example.test/issue/42' }),
          },
        },
      });
      expect(preparedFollowUp.content).toContain('<botmux_link_refs>');

      const followUpHookRes = await runUserPromptHook({
        entry: STANDALONE_ENTRY,
        homeDir,
        dataDir,
        sessionId,
        ipcPort: 1, // deliberately dead env port; live port must come from claim.ipcPort
        prompt: sanitizeClaudeInput(preparedFollowUp.content),
        relayDir,
      });
      expect(followUpHookRes.status).toBe(0);
      const followUpHookJson = JSON.parse(followUpHookRes.stdout) as {
        hookSpecificOutput: { hookEventName: string; additionalContext: string };
      };
      expect(followUpHookJson.hookSpecificOutput.additionalContext).toContain('<botmux_reminder>');
      expect(followUpHookJson.hookSpecificOutput.additionalContext).not.toContain('<botmux_formatting>');
      expect(followUpHookJson.hookSpecificOutput.additionalContext).toContain('message_id="om_e2e_followup_2"');
      expect(followUpHookJson.hookSpecificOutput.additionalContext).toContain('<sender ');
    } finally {
      linkRefRuntime.close();
    }

    // 7. Read-only compat API routes never 404/500 and never mutate legacy bots.json.
    const putPath = '/api/bot-envelope-injection';
    const putRes = await fetch(`http://127.0.0.1:${handle!.port}${putPath}`, {
      method: 'PUT',
      headers: daemonIpcAuthHeaders({
        secret: HOST_SECRET,
        port: handle!.port,
        method: 'PUT',
        path: putPath,
        headers: { 'content-type': 'application/json' },
      }),
      body: JSON.stringify({ envelopeInjection: 'off' }),
    });
    expect(putRes.status).toBe(200);
    expect(await putRes.json()).toEqual({ ok: true, envelopeInjection: 'auto' });
    expect(readFileSync(botsPath, 'utf8')).toBe(legacyBotsRaw);

    const getPath = '/api/bot-default-oncall';
    const getRes = await fetch(`http://127.0.0.1:${handle!.port}${getPath}`, {
      method: 'GET',
      headers: daemonIpcAuthHeaders({
        secret: HOST_SECRET,
        port: handle!.port,
        method: 'GET',
        path: getPath,
      }),
    });
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toMatchObject({ envelopeInjection: 'auto' });

    // 8. HIGH-1 disambiguation: two same-base-text turns ("继续" with vs without
    //    <botmux_skills_refresh>) keep distinct exact SHA-256 keys after rekeying.
    const disambigSid = 'e2e-sess-high1';
    try {
      const t1Prompt = '继续';
      const t2Prompt = '继续\n\n<botmux_skills_refresh><botmux_skills mode="priority"></botmux_skills></botmux_skills_refresh>';
      writePromptContext(disambigSid, 't1', t1Prompt, 'ENV_1');
      writePromptContext(disambigSid, 't2', t2Prompt, 'ENV_2');
      const claimed2 = claimPromptContextAmongTurns(disambigSid, ['t1', 't2'], fingerprintPromptText(t2Prompt), prefixOf(t2Prompt));
      const claimed1 = claimPromptContextAmongTurns(disambigSid, ['t1', 't2'], fingerprintPromptText(t1Prompt), prefixOf(t1Prompt));
      expect(claimed2).toEqual({ turnId: 't2', envelope: 'ENV_2' });
      expect(claimed1).toEqual({ turnId: 't1', envelope: 'ENV_1' });
    } finally {
      removePromptContextDir(disambigSid);
      removePromptContextDir(sessionId);
    }

    expect(existsSync(join(dataDir, 'prompt-ctx', sessionId))).toBe(false);
  });

  it('claims a <pasted_content>-wrapped hook prompt via the real hook subprocess with raw+unwrapped candidates', async () => {
    // PR #4818 R4：hook 单次请求携带 raw 主身份 + 一层 unwrapped 候选；宿主候选
    // 消歧让带 outer 壳的普通多行 paste 命中写侧逻辑正文键，worker 收到同一组候选。
    const sessionId = 'e2e-pasted-wrap';
    const turnId = 'om_pasted_turn';
    const logical = '<role context="team" chat_id="oc_e2e">\n团队规则正文\n</role>\n\n@Bot 验证 wrapped claim';
    const wrapped = `\n\n<pasted_content id="b8b1">\n${logical}\n</pasted_content id="b8b1">\n`;
    const envelope = '<mentions><mention name="bot" /></mentions>';

    const worker = new EventEmitter();
    const send = vi.fn((message: unknown, callback?: (error?: Error | null) => void) => {
      callback?.(null);
    });
    const ds = {
      session: { sessionId, status: 'active', cliId: 'claude-code' },
      worker: Object.assign(worker, { connected: true, killed: false, send }),
      managedTurnOrigin: { turnId, capability: CAPABILITY },
      workerGeneration: 1,
    } as unknown as DaemonSession;
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);

    expect(writePromptContext(sessionId, turnId, logical, envelope)).toBe('written');

    const daemonRegistry = join(dataDir, 'dashboard-daemons');
    mkdirSync(daemonRegistry, { recursive: true });
    writeFileSync(join(daemonRegistry, `${APP_ID}.json`), JSON.stringify({
      larkAppId: APP_ID, ipcPort: handle!.port, lastHeartbeat: Date.now(),
    }));

    const res = await runUserPromptHook({
      homeDir,
      dataDir,
      sessionId,
      ipcPort: handle!.port,
      prompt: wrapped,
    });
    expect(res.status).toBe(0);
    const out = JSON.parse(res.stdout) as { hookSpecificOutput: { additionalContext: string } };
    expect(out.hookSpecificOutput.hookEventName).toBe('UserPromptSubmit');
    expect(out.hookSpecificOutput.additionalContext).toBe(envelope);
    expect(send.mock.calls[0]?.[0]).toEqual({
      type: 'prompt_submitted', at: expect.any(Number),
      fingerprint: fingerprintPromptText(wrapped),
      prefix: prefixOf(wrapped),
      keyCandidates: [
        { fingerprint: fingerprintPromptText(wrapped), prefix: prefixOf(wrapped) },
        { fingerprint: fingerprintPromptText(logical), prefix: prefixOf(logical) },
      ],
    });

    removePromptContextDir(sessionId);
  });

  it('claims a literal wrapper received without an outer shell to its own turn amid a plain turn (R3)', async () => {
    // 真实 hook 子进程把字面包装原文作为 prompt 送入（无传输壳）；候选集 raw
    // 优先，宿主在 [字面轮, 普通 foo 排队轮] 候选集里必须领取字面轮的 envelope，
    // 而不是被 unwrapped 候选带到普通 foo 轮。
    const sessionId = 'e2e-pasted-literal-raw';
    const turnLiteral = 'om_literal_turn';
    const turnPlain = 'om_plain_turn';
    const literal = '<pasted_content id="literal">\nfoo\n</pasted_content id="literal">';

    const worker = new EventEmitter();
    const send = vi.fn((message: unknown, callback?: (error?: Error | null) => void) => {
      callback?.(null);
    });
    const ds = {
      session: { sessionId, status: 'active', cliId: 'claude-code' },
      worker: Object.assign(worker, { connected: true, killed: false, send }),
      managedTurnOrigin: { turnId: turnLiteral, capability: CAPABILITY },
      typeAheadPromptTurnIds: [turnPlain],
      workerGeneration: 1,
    } as unknown as DaemonSession;
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);

    expect(writePromptContext(sessionId, turnLiteral, literal, 'ENV-LITERAL')).toBe('written');
    expect(writePromptContext(sessionId, turnPlain, 'foo', 'ENV-PLAIN')).toBe('written');

    const daemonRegistry = join(dataDir, 'dashboard-daemons');
    mkdirSync(daemonRegistry, { recursive: true });
    writeFileSync(join(daemonRegistry, `${APP_ID}.json`), JSON.stringify({
      larkAppId: APP_ID, ipcPort: handle!.port, lastHeartbeat: Date.now(),
    }));

    const res = await runUserPromptHook({
      homeDir,
      dataDir,
      sessionId,
      ipcPort: handle!.port,
      prompt: literal,
    });
    expect(res.status).toBe(0);
    const out = JSON.parse(res.stdout) as { hookSpecificOutput: { additionalContext: string } };
    expect(out.hookSpecificOutput.additionalContext).toBe('ENV-LITERAL');

    const forwarded = send.mock.calls[0]?.[0] as {
      fingerprint?: string;
      keyCandidates?: Array<{ fingerprint: string }>;
    };
    expect(forwarded.fingerprint).toBe(fingerprintPromptText(literal));
    expect(forwarded.keyCandidates?.map(c => c.fingerprint)).toEqual([
      fingerprintPromptText(literal),
      fingerprintPromptText('foo'),
    ]);

    removePromptContextDir(sessionId);
  });

  it('keeps a replayed consumed literal wrapper from consuming the later plain turn through the real hook', async () => {
    // R4 复审 P2 完整序列（真实 hook 子进程 + 真实 IPC + store 墓碑）：
    // 旧字面轮首次提交成功 → 普通 foo 轮成为当前轮 → 重放旧字面正文必须 miss
    // （墓碑拦截 unwrapped 降级，hook 空输出）且不消费普通轮 → 普通轮真实提交成功。
    const sessionId = 'e2e-pasted-replay';
    const turnOld = 'om_old_literal';
    const turnNew = 'om_new_plain';
    const literal = '<pasted_content id="literal">\nfoo\n</pasted_content id="literal">';

    const worker = new EventEmitter();
    const send = vi.fn((message: unknown, callback?: (error?: Error | null) => void) => {
      callback?.(null);
    });
    const ds = {
      session: { sessionId, status: 'active', cliId: 'claude-code' },
      worker: Object.assign(worker, { connected: true, killed: false, send }),
      managedTurnOrigin: { turnId: turnOld, capability: CAPABILITY },
      typeAheadPromptTurnIds: [],
      workerGeneration: 1,
    } as unknown as DaemonSession;
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);

    const daemonRegistry = join(dataDir, 'dashboard-daemons');
    mkdirSync(daemonRegistry, { recursive: true });
    writeFileSync(join(daemonRegistry, `${APP_ID}.json`), JSON.stringify({
      larkAppId: APP_ID, ipcPort: handle!.port, lastHeartbeat: Date.now(),
    }));

    // 1. 旧字面轮首次提交：raw 候选命中并消费。
    expect(writePromptContext(sessionId, turnOld, literal, 'ENV-OLD-LITERAL')).toBe('written');
    const first = await runUserPromptHook({
      homeDir, dataDir, sessionId, ipcPort: handle!.port, prompt: literal,
    });
    expect(first.status).toBe(0);
    expect(JSON.parse(first.stdout).hookSpecificOutput.additionalContext).toBe('ENV-OLD-LITERAL');

    // 2. 普通 foo 轮接管（成为 managedTurnOrigin），写入自己的 sidecar。
    (ds as { managedTurnOrigin: unknown }).managedTurnOrigin = { turnId: turnNew, capability: CAPABILITY };
    expect(writePromptContext(sessionId, turnNew, 'foo', 'ENV-NEW-PLAIN')).toBe('written');

    // 3. Up-arrow 重放旧字面正文：raw 身份已 spent（墓碑），候选降级被拦截 → 空输出。
    const replay = await runUserPromptHook({
      homeDir, dataDir, sessionId, ipcPort: handle!.port, prompt: literal,
    });
    expect(replay.status).toBe(0);
    expect(replay.stdout).toBe('');

    // 4. 普通轮自己的真实提交仍领取到自己的 envelope（未被重放消费）。
    const plain = await runUserPromptHook({
      homeDir, dataDir, sessionId, ipcPort: handle!.port, prompt: 'foo',
    });
    expect(plain.status).toBe(0);
    expect(JSON.parse(plain.stdout).hookSpecificOutput.additionalContext).toBe('ENV-NEW-PLAIN');

    removePromptContextDir(sessionId);
  });
});
