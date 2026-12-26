import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createServer, type Server, type Socket } from 'node:net';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createCliAdapterSync } from '../src/adapters/cli/registry.js';
import { encodeRunnerInput } from '../src/adapters/cli/runner-input.js';
import {
  CodexAppControlLineDecoder,
  codexAppControlSocketPath,
  createCodexAppControlBootstrap,
  encodeCodexAppControlAccepted,
  encodeCodexAppControlAck,
  encodeCodexAppControlChallenge,
  generateCodexAppControlChallenge,
  parseCodexAppControlWireRecord,
  verifyCodexAppControlAuth,
} from '../src/utils/codex-app-control.js';
import { DISPATCH_TURN_PROTOCOL_MARKER, renderDispatchTurnProtocol } from '../src/core/dispatch-turn-protocol.js';
import { appendLegacyDispatchReportProtocol } from '../src/core/dispatch.js';
import { tsRunnerPrefix } from './helpers/ts-runner.js';
import { readPidFile } from './helpers/pid-file.js';
import { seedFeishuEmphasisOverride } from './helpers/prompt-override-store.js';

/**
 * The developer instructions the real codex-app runner sends on thread/start,
 * for the argv the real adapter builds. The runner is a CLI child and never sees
 * the native gateway marker, so in a native gateway core the adapter has to tell
 * it; without that the model is told it talks to Feishu/Lark.
 */
const APP = 'local_wecom_runnerfix';
const SESSION_ID = 'session-runner-native';
const RUNNER = resolve('src/codex-app-runner.ts');
const FAKE = resolve('test/fixtures/fake-codex-app-server.mjs');
// Run last-registered first: the runner and its app-server stop before the
// socket closes and before their directories are removed (a still-running
// app-server appending to its log made the removal fail with ENOTEMPTY, and the
// throw skipped the kill, orphaning the runner). Every step runs; the first
// failure is reported after all of them.
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  const failures: unknown[] = [];
  for (const f of cleanups.splice(0).reverse()) {
    try { await f(); } catch (error) { failures.push(error); }
  }
  if (failures.length) throw failures[0];
});

/** SIGTERM (the runner closes its app-server on it), SIGKILL after a grace period; resolves on exit. */
async function stopRunner(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>(resolveExit => {
    const force = setTimeout(() => child.kill('SIGKILL'), 2_000);
    child.once('exit', () => { clearTimeout(force); resolveExit(); });
    child.kill('SIGTERM');
  });
}

/** Wait until the fake app-server (the runner's child, not ours to reap) is gone. */
async function waitForAppServerExit(pidPath: string, timeoutMs = 10_000): Promise<void> {
  const pid = readPidFile(pidPath);
  if (pid === undefined) return; // never started
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try { process.kill(pid, 0); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
      throw error;
    }
    if (Date.now() > deadline) throw new Error(`fake app-server ${pid} still running ${timeoutMs}ms after its runner exited`);
    await new Promise(r => setTimeout(r, 25));
  }
}

function adapterArgv(mode: 'native' | 'bare-core', locale: 'zh' | 'en', botName = APP): string[] {
  vi.unstubAllEnvs();
  vi.stubEnv('BOTMUX_CORE_ONLY', '1');
  if (mode === 'native') vi.stubEnv('BOTMUX_NATIVE_GATEWAY_CORE', '1');
  const argv = createCliAdapterSync('codex-app').buildArgs({
    sessionId: SESSION_ID, resume: false, workingDir: '/placeholder', botName, botOpenId: `bot_${APP}`, larkAppId: APP, locale,
  } as any) as string[];
  vi.unstubAllEnvs();
  return argv;
}

/** Run the runner with the adapter's flags until it sends thread/start; return its developerInstructions. */
async function developerInstructions(argv: string[], promptOverride?: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-runner-native-'));
  if (promptOverride !== undefined) seedFeishuEmphasisOverride(dir, 'zh', promptOverride);
  const sockDir = mkdtempSync('/tmp/bca-sock-');
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); rmSync(sockDir, { recursive: true, force: true }); });
  const fake = join(dir, 'fake-codex');
  copyFileSync(FAKE, fake);
  chmodSync(fake, 0o755);
  const log = join(dir, 'requests.jsonl');
  const pidPath = join(dir, 'app-server.pid');
  const cwd = join(dir, 'cwd');
  mkdirSync(cwd);
  const socketPath = codexAppControlSocketPath(sockDir, SESSION_ID);
  const bootstrap = createCodexAppControlBootstrap(dir, SESSION_ID, socketPath);
  const server: Server = createServer((socket: Socket) => {
    const decoder = new CodexAppControlLineDecoder();
    const challenge = generateCodexAppControlChallenge();
    let authenticated = false;
    socket.on('data', chunk => {
      for (const line of decoder.push(chunk).lines) {
        const record = parseCodexAppControlWireRecord(line);
        if (!record || record.sessionId !== SESSION_ID) { socket.destroy(); return; }
        if (!authenticated) {
          if (record.type !== 'auth' || !verifyCodexAppControlAuth(record, bootstrap.identity.publicKey)) { socket.destroy(); return; }
          authenticated = true;
          socket.write(`${encodeCodexAppControlAccepted(SESSION_ID, bootstrap.identity.generation, challenge)}\n`);
        } else if (record.type === 'marker') {
          socket.write(`${encodeCodexAppControlAck(SESSION_ID, bootstrap.identity.generation, challenge, record.seq)}\n`);
        }
      }
    });
    socket.on('error', () => undefined);
    socket.write(`${encodeCodexAppControlChallenge(SESSION_ID, challenge)}\n`);
  });
  await new Promise<void>(r => server.listen(socketPath, () => r()));
  cleanups.push(() => new Promise<void>(closed => server.close(() => closed())));
  // The adapter's runner flags, minus the three this test points at its fixture.
  const flags: string[] = [];
  for (let i = argv.indexOf('--session-id'); i < argv.length; i++) {
    if (['--session-id', '--codex-bin', '--cwd'].includes(argv[i])) { i++; continue; }
    flags.push(argv[i]);
  }
  const { command, prefixArgs } = tsRunnerPrefix();
  const env: NodeJS.ProcessEnv = { ...process.env, FAKE_CODEX_LOG: log, FAKE_CODEX_PID_PATH: pidPath, FAKE_CODEX_VERSION: '0.146.1', FAKE_CODEX_BEHAVIOR: 'success',
    NODE_ENV: 'test', BOTMUX_CODEX_APP_CONTROL_BOOTSTRAP: bootstrap.path,
    ...(promptOverride !== undefined ? { SESSION_DATA_DIR: dir } : {}) };
  delete env.BOTMUX_CODEX_APP_CONTROL_NONCE;
  delete env.BOTMUX_NATIVE_GATEWAY_CORE;
  const child = spawn(command, [...prefixArgs, RUNNER, '--session-id', SESSION_ID, '--codex-bin', fake, '--cwd', cwd, ...flags],
    { env, stdio: ['pipe', 'pipe', 'pipe'] }) as ChildProcessWithoutNullStreams;
  cleanups.push(async () => { await stopRunner(child); await waitForAppServerExit(pidPath); });
  let stdout = ''; let stderr = '';
  child.stdout.on('data', c => { stdout += c; });
  child.stderr.on('data', c => { stderr += c; });
  const deadline = Date.now() + 30_000;
  let sent = false;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 50));
    if (!sent && stdout.includes('Codex App connected.')) {
      sent = true;
      child.stdin.write(`::botmux-codex-app:${encodeRunnerInput('hello (fake)')}\r`);
    }
    if (!existsSync(log)) continue;
    for (const line of readFileSync(log, 'utf8').split('\n').filter(Boolean)) {
      let record: any;
      try { record = JSON.parse(line); } catch { continue; }
      const params = record.params ?? record.request?.params;
      if ((record.method ?? record.request?.method) === 'thread/start' && typeof params?.developerInstructions === 'string') {
        return params.developerInstructions;
      }
    }
  }
  throw new Error(`no thread/start\nstdout:${stdout}\nstderr:${stderr}`);
}

/** Sentences banning `botmux report` whose own text (or the very next sentence)
 *  does not carve out the dispatch completion convention (#6276). A bare ban lets
 *  the model treat a dispatch report as a normal reply and drop the result. */
function unscopedReportBans(text: string): string[] {
  const sentences = text.split(/\n|(?<=[.;。；])/).map(s => s.trim()).filter(Boolean);
  return sentences.filter((s, i) => /botmux report/.test(s)
    && (/\b(do not|don't|never)\b|不要|禁止|不得/i.test(s))
    && !(/\b(other|unless|except|only)\b|其它|其他|除非|只有/i.test(s))
    && !`${s} ${sentences[i + 1] ?? ''}`.includes(DISPATCH_TURN_PROTOCOL_MARKER));
}

/** Sentences banning botmux send with no exception (as in native-gateway-prompt.test.ts). */
function unconditionalSendBans(text: string): string[] {
  const sentences = text.split(/\n|(?<=[.;。；])/).map(s => s.trim()).filter(Boolean);
  return sentences.filter((s, i) => /botmux send\b/.test(s)
    && (/\b(do not|don't|never)\b|不要|禁止|不得/i.test(s))
    && !(/\b(other|unless|except|only)\b|其它|其他|除非|只有/i.test(s))
    && !`${s} ${sentences[i + 1] ?? ''}`.includes(DISPATCH_TURN_PROTOCOL_MARKER));
}

describe('codex-app runner instructions in a native gateway core', () => {
  it('the adapter flags the runner only in a native gateway core', () => {
    expect(adapterArgv('native', 'zh')).toContain('--native-gateway');
    expect(adapterArgv('bare-core', 'zh')).not.toContain('--native-gateway');
  });

  it.each(['zh', 'en'] as const)('[%s] describe the channel gateway, not Feishu/Lark, and keep the send rule of the turn', async (locale) => {
    const native = await developerInstructions(adapterArgv('native', locale));
    expect(native).not.toMatch(/飞书|Feishu|Lark/i);
    expect(native).not.toMatch(/botmux (history|quoted|bots)/);
    expect(unconditionalSendBans(native)).toEqual([]);
    expect(native).toContain('request_user_input');
    expect(native).toContain('--no-custom');
    expect(native).toContain('--quick');
    expect(native).toContain('--layout row');
    expect(native).not.toContain('open_id');
    expect(native).not.toContain(APP);
    // Same runner, same identity, without the flag: the existing instructions
    // plus the session-level Feishu formatting guidance (omitted on native).
    const bare = await developerInstructions(adapterArgv('bare-core', locale));
    expect(bare).not.toBe(native);
    expect(bare).toMatch(/Lark/);
    expect(bare).toContain('--no-custom');
    expect(bare).toContain('--quick');
    expect(bare).toContain('--layout row');
    expect(bare).toContain('BOTMUX_NOTHING_TO_SEND');
    expect(bare).toContain('botmux report');
    expect(native).not.toContain('BOTMUX_NOTHING_TO_SEND');
    if (locale === 'zh') {
      expect(bare).toContain('短进度优先纯文本');
      expect(native).not.toContain('短进度优先纯文本');
      // 原生网关为 Lark/企微共用：只能承诺频道中性的自定义回复能力，不能写死卡内输入框。
      expect(native).toContain('自定义回复能力');
      expect(native).not.toContain('输入框');
      expect(bare).toContain('自定义回复输入框');
      expect(native).toContain('不要自行加');
      expect(bare).toContain('不要自行加');
    } else {
      expect(bare).toContain('Prefer plain text for short progress updates');
      expect(native).not.toContain('Prefer plain text for short progress updates');
      expect(native).toContain('custom replies enabled');
      expect(native).not.toContain('custom reply input');
      expect(bare).toContain('custom reply input');
      expect(native).toContain('omit --no-custom');
      expect(bare).toContain('omit --no-custom');
    }
  });

  it('honours a Feishu emphasis prompt override from the runner data dir', async () => {
    const custom = 'CUSTOM_CODEX_APP_FEISHU_EMPHASIS';
    const instructions = await developerInstructions(adapterArgv('bare-core', 'zh'), custom);
    expect(instructions).toContain(custom);
    expect(instructions).not.toContain('短进度优先纯文本');
  });

  it('scopes the no-botmux-report rule to the dispatch completion convention it injects', async () => {
    // What the receiving turn actually gets from botmux for a dispatch kickoff.
    const convention = renderDispatchTurnProtocol(
      { dispatchRoot: 'om_root', resultDelivery: 'relay', sameTopicSendEnabled: false }, 'om_kickoff');
    expect(convention).toContain('botmux report --dispatch-root om_root');
    for (const locale of ['zh', 'en'] as const) {
      const instructions = await developerInstructions(adapterArgv('bare-core', locale));
      // The marker the exception quotes is the one the hidden context carries.
      expect(instructions).toContain(`「${DISPATCH_TURN_PROTOCOL_MARKER}」`);
      expect(instructions).toContain('botmux report --dispatch-root');
      expect(unscopedReportBans(instructions)).toEqual([]);
    }
  });

  it('carves out the legacy --bot footer and the same-topic archive send from the auto-reply ban', async () => {
    // Legacy --bot footers carry no hidden marker and their visible text is a
    // cross-version strip contract (see dispatch.ts), so the report exception
    // must recognize the 「— 完成回报 —」 heading and name the
    // --legacy-dispatch form; the archive is a `botmux send --no-mention` the
    // send rule must not suppress.
    const legacy = appendLegacyDispatchReportProtocol('跨机器任务');
    expect(legacy).toContain('--legacy-dispatch');
    expect(legacy).toContain('— 完成回报 —');
    expect(legacy).not.toContain(DISPATCH_TURN_PROTOCOL_MARKER);
    for (const locale of ['zh', 'en'] as const) {
      const instructions = await developerInstructions(adapterArgv('bare-core', locale));
      expect(instructions).toContain('--legacy-dispatch');
      expect(instructions).toContain('botmux send --no-mention');
      expect(unscopedReportBans(instructions)).toEqual([]);
      // The send rule must not be a bare "only for …" list that omits the
      // archive: the archive sentence itself names the --no-mention form.
      const sendSentences = instructions.split(/\n|(?<=[.;。；])/)
        .filter(s => /botmux send\b/.test(s) && /--no-mention/.test(s));
      expect(sendSentences.length).toBeGreaterThan(0);
    }
  });

  it('scopes the no-botmux-report rule to the visible completion footer (#6283)', async () => {
    // Legacy `--bot` dispatches and older CLIs' exact-root inline fallback
    // carry the report protocol as a visible 「— 完成回报 —」 footer with no
    // hidden marker, so the exception must recognize the heading and name
    // both report forms, or the ban wins and the report never returns.
    for (const locale of ['zh', 'en'] as const) {
      const instructions = await developerInstructions(adapterArgv('bare-core', locale));
      const reportParagraph = instructions.split(/\n{2,}/)
        .find(p => p.includes('— 完成回报 —') && p.includes('botmux report'));
      expect(reportParagraph).toBeTruthy();
      expect(reportParagraph).toContain('--legacy-dispatch');
      expect(reportParagraph).toContain('--dispatch-root');
      expect(unscopedReportBans(instructions)).toEqual([]);
    }
  });

  it('carves out the same-topic archive send from the botmux send rule (#6283)', async () => {
    // When dispatchCompletionEnabled is on, the kickoff appends a
    // 「— 原话题留档 —」 section requiring `botmux send --no-mention`; the
    // send rule must not suppress it as a non-explicit push.
    for (const locale of ['zh', 'en'] as const) {
      const instructions = await developerInstructions(adapterArgv('bare-core', locale));
      expect(instructions).toContain('— 原话题留档 —');
      expect(instructions).toContain('botmux send --no-mention');
      // The exception must sit in the same instruction paragraph as the
      // archive heading, so the model reads it as the carve-out for the
      // general send ban rather than as an unrelated note. Paragraphs are
      // separated by blank lines; sentence punctuation (；。 ;) inside the
      // paragraph must not split the association.
      const paragraphs = instructions.split(/\n{2,}/);
      expect(paragraphs.some(p => p.includes('botmux send --no-mention') && p.includes('— 原话题留档 —'))).toBe(true);
      // The command clause must positively permit the archive send (not just
      // co-locate the command with the heading): the clause carries an
      // affirmative modal and no negation governing that command.
      const segments = instructions.split(/\n|(?<=[.;。；])/).map(s => s.trim()).filter(Boolean);
      const commandSegment = segments.find(s => s.includes('botmux send --no-mention'));
      expect(commandSegment).toBeTruthy();
      if (locale === 'zh') {
        expect(commandSegment).toMatch(/还须运行|需要运行|应当运行|须运行/);
        expect(commandSegment).not.toMatch(/不要运行|禁止运行|不得运行|切勿运行/);
      } else {
        expect(commandSegment).toMatch(/also run|must run|should run/i);
        expect(commandSegment).not.toMatch(/do not run|don't run|never run/i);
      }
      expect(unconditionalSendBans(instructions)).toEqual([]);
    }
  });

  it('a configured display name still reaches the identity', async () => {
    const native = await developerInstructions(adapterArgv('native', 'en', '客服小助手'));
    expect(native).toContain('客服小助手');
    expect(native).not.toContain('open_id');
  });
});
