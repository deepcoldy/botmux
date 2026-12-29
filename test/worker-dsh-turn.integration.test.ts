/**
 * Worker-level integration test for the dsh adapter: spawns a real worker
 * with cliId 'dsh', drives one turn through the fake dsh server, and asserts
 * the final_output IPC contract (content, turnId, usage) and that OSC control
 * bytes never leak into the display stream.
 *
 * Run: pnpm vitest run test/worker-dsh-turn.integration.test.ts
 */
import { type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { spawnNodeTsScript } from './helpers/ts-runner.js';
import { probeHostCredentialIsolationMechanism } from '../src/adapters/backend/sandbox.js';
import { DSH_TEST_READY_FLUSH_BARRIER_ENV, dshTestReadyFlushBarrierContent } from '../src/services/dsh-test-barrier.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';
import { killWorkerTmuxSession } from './helpers/worker-tmux-session.js';

// Dep gate for the sandbox case (same shape as sandbox.test.ts): the direct
// sandbox must actually ESTABLISH bwrap's namespaces (--unshare-user & co.),
// not merely find bwrap on PATH. Stock Ubuntu 23.10+ (incl. GitHub's
// ubuntu-24.04 runners and colima VMs) sets
// kernel.apparmor_restrict_unprivileged_userns=1 and the 24.04 bubblewrap
// package ships no AppArmor profile, so bwrap dies instantly with
// "bwrap: setting up uid map: Permission denied" (exit 1) — an environment
// limitation, not a code bug. Probe the product's own namespace set and skip
// loudly when the host can't do it; ci.yml lifts the restriction so the case
// still truly runs on CI runners.
const sandboxHost = probeHostCredentialIsolationMechanism();
if (!sandboxHost.supported) {
  console.warn(`[worker-dsh-turn] sandbox case will SKIP — host cannot establish the file sandbox: ${sandboxHost.reason}`);
}

const children = new Set<ChildProcess>();
const tempDirs = new Set<string>();
const tmuxSessions = new Set<string>();

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>(resolvePromise => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 3_000);
    child.once('exit', () => { clearTimeout(timer); resolvePromise(); });
    if (child.connected) child.send({ type: 'close' } satisfies DaemonToWorker);
    else child.kill('SIGTERM');
  });
}

afterEach(async () => {
  await Promise.all([...children].map(stopChild));
  children.clear();
  for (const session of tmuxSessions) killWorkerTmuxSession(session);
  tmuxSessions.clear();
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true }); }
    catch { /* sandbox may leave root-owned mount points; best effort */ }
  }
  tempDirs.clear();
});

function waitFor(
  child: ChildProcess,
  logs: string[],
  predicate: () => boolean,
  timeoutMs = 30_000,
): Promise<void> {
  if (predicate()) return Promise.resolve();
  return new Promise((resolvePromise, rejectPromise) => {
    const poll = setInterval(() => {
      if (!predicate()) return;
      cleanup();
      resolvePromise();
    }, 50);
    const timer = setTimeout(() => {
      cleanup();
      rejectPromise(new Error(`worker dsh timeout\n${logs.join('')}`));
    }, timeoutMs);
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      rejectPromise(new Error(`worker exited early (${code ?? signal})\n${logs.join('')}`));
    };
    const cleanup = () => {
      clearInterval(poll);
      clearTimeout(timer);
      child.off('exit', onExit);
    };
    child.once('exit', onExit);
  });
}

describe('dsh worker final_output integration', () => {
  it.each([
    { scenario: 'happy', timeoutMs: undefined, dshRuntime: 'official' as const },
    { scenario: 'reasoning', timeoutMs: undefined, dshRuntime: undefined },
    { scenario: 'progressive', timeoutMs: 300, dshRuntime: undefined },
    { scenario: 'empty', timeoutMs: undefined, dshRuntime: undefined },
  ])('delivers one final_output with correct content/turnId after $scenario', async ({ scenario, timeoutMs, dshRuntime }) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-dsh-'));
    tempDirs.add(root);
    const fakeDsh = join(root, 'fake-dsh-server');
    copyFileSync(resolve('test/fixtures/fake-dsh-server.mjs'), fakeDsh);
    chmodSync(fakeDsh, 0o755);

    const sessionId = `${randomBytes(4).toString('hex')}-dsh-it-${process.pid}`;
    tmuxSessions.add(`bmx-${sessionId.slice(0, 8)}`);
    const logs: string[] = [];
    const messages: WorkerToDaemon[] = [];
    const child = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: {
        ...process.env,
        HOME: root,
        DSH_HOME: join(root, '.dsh'),
        NODE_ENV: 'test',
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--import=tsx'].filter(Boolean).join(' '),
        BOTMUX_TEST_DSH_RUNNER_PATH: resolve('src/dsh-runner.ts'),
        SESSION_DATA_DIR: root,
        BOTMUX_SESSION_ID: sessionId,
        LARK_APP_ID: 'app_dsh_it',
        LARK_APP_SECRET: 'secret',
        FAKE_DSH_SCENARIO: scenario,
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    children.add(child);
    child.stdout?.on('data', chunk => logs.push(chunk.toString()));
    child.stderr?.on('data', chunk => logs.push(chunk.toString()));
    child.on('message', raw => {
      const message = raw as WorkerToDaemon;
      messages.push(message);
      if (message.type === 'error') logs.push(`[worker-ipc-error] ${message.message}\n`);
    });

    const init: DaemonToWorker = {
      type: 'init',
      sessionId,
      chatId: 'oc_dsh_it',
      rootMessageId: 'om_dsh_it_root',
      workingDir: resolve('.'),
      cliId: 'dsh',
      cliPathOverride: fakeDsh,
      backendType: 'tmux',
      prompt: '<user_message>你好 dsh</user_message>',
      larkAppId: 'app_dsh_it',
      larkAppSecret: 'secret',
      turnId: 'om_dsh_it_turn_1',
      ...(dshRuntime ? { dshRuntime } : {}),
      ...(timeoutMs ? { turnTimeoutMs: timeoutMs } : {}),
    };

    try {
      child.send(init);
      await waitFor(child, logs, () =>
        messages.some(m => m.type === 'final_output')
        && (scenario !== 'reasoning' || messages.some(m => m.type === 'turn_terminal')));

      const finals = messages.filter(
        (m): m is Extract<WorkerToDaemon, { type: 'final_output' }> => m.type === 'final_output',
      );
      expect(finals).toHaveLength(1);
      if (scenario === 'empty') {
        expect(finals[0].content).toContain('没有生成最终回复');
        expect(finals[0].content).toContain('无法确认任务是否成功');
      } else {
        expect(finals[0].content).toContain('你好，我是 dsh。');
      }
      expect(finals[0].turnId).toBe('om_dsh_it_turn_1');
      if (dshRuntime === 'official' && process.platform === 'linux') {
        // This must travel through the REAL spawnCliBody initialization: the
        // unit fixture cannot prove that an explicit official value creates
        // dshProcessAttestation before process_ready arrives.
        const attested = messages.filter(
          (m): m is Extract<WorkerToDaemon, { type: 'local_process_attestation' }>
            & { enginePid: number; engineProcStart: string } =>
            m.type === 'local_process_attestation'
            && m.enginePid !== undefined && m.engineProcStart !== undefined,
        );
        expect(attested.length).toBeGreaterThan(0);
        expect(attested.at(-1)?.enginePid).not.toBe(attested.at(-1)?.cliPid);
      }
      if (scenario === 'reasoning') {
        expect(finals[0].content).toBe('你好，我是 dsh。');
        const updates = messages.filter(
          (m): m is Extract<WorkerToDaemon, { type: 'thinking_update' }> => m.type === 'thinking_update',
        );
        expect(updates.length).toBeGreaterThan(0);
        for (const update of updates) expect(update.turnId).toBe('om_dsh_it_turn_1');
        const lastUpdate = updates[updates.length - 1];
        expect(lastUpdate.entries.map(entry => entry.kind)).toEqual([
          'thinking', 'text', 'tool_call', 'tool_result', 'thinking',
        ]);
        expect(JSON.stringify(lastUpdate.entries)).not.toContain(finals[0].content);
        const terminalIndex = messages.findIndex(m => m.type === 'turn_terminal');
        expect(terminalIndex).toBeGreaterThan(messages.indexOf(lastUpdate));
      }
      // Usage comes through the four-bucket shape.
      if (scenario === 'happy' || scenario === 'reasoning') {
        expect(finals[0].usage).toEqual({
          inputTokens: 100,
          outputTokens: 42,
          cacheReadTokens: 10,
          cacheCreateTokens: 0,
        });
      } else {
        expect(finals[0].usage).toBeUndefined();
      }

      // OSC control bytes must not appear in any screen/display payload.
      const screenLeaks = messages
        .filter(m => m.type === 'screen_update' || m.type === 'display')
        .filter(m => JSON.stringify(m).includes('\x1b]777;botmux:'));
      expect(screenLeaks).toHaveLength(0);
    } finally {
      await stopChild(child);
    }
  }, 60_000);

  it('delivers an autonomous follow-up under its origin without settling a newer user turn', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-dsh-autonomous-'));
    tempDirs.add(root);
    const fakeDsh = join(root, 'fake-dsh-server');
    copyFileSync(resolve('test/fixtures/fake-dsh-server.mjs'), fakeDsh);
    chmodSync(fakeDsh, 0o755);
    const fakeLog = join(root, 'fake-dsh.jsonl');
    const release = join(root, 'release-autonomous');
    const finish = join(root, 'finish-autonomous');

    const sessionId = `${randomBytes(4).toString('hex')}-dsh-auto-${process.pid}`;
    tmuxSessions.add(`bmx-${sessionId.slice(0, 8)}`);
    const logs: string[] = [];
    const messages: WorkerToDaemon[] = [];
    const child = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: {
        ...process.env,
        HOME: root,
        DSH_HOME: join(root, '.dsh'),
        NODE_ENV: 'test',
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--import=tsx'].filter(Boolean).join(' '),
        BOTMUX_TEST_DSH_RUNNER_PATH: resolve('src/dsh-runner.ts'),
        SESSION_DATA_DIR: root,
        BOTMUX_SESSION_ID: sessionId,
        LARK_APP_ID: 'app_dsh_auto',
        LARK_APP_SECRET: 'secret',
        FAKE_DSH_SCENARIO: 'autonomous-goal',
        FAKE_DSH_LOG: fakeLog,
        FAKE_DSH_AUTONOMOUS_RELEASE: release,
        FAKE_DSH_AUTONOMOUS_FINISH: finish,
        FAKE_DSH_FINAL_TEXT: '新用户问题的独立答复',
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    children.add(child);
    child.stdout?.on('data', chunk => logs.push(chunk.toString()));
    child.stderr?.on('data', chunk => logs.push(chunk.toString()));
    child.on('message', raw => messages.push(raw as WorkerToDaemon));
    const finals = () => messages.filter(
      (m): m is Extract<WorkerToDaemon, { type: 'final_output' }> => m.type === 'final_output',
    );
    const terminals = () => messages.filter(
      (m): m is Extract<WorkerToDaemon, { type: 'turn_terminal' }> => m.type === 'turn_terminal',
    );
    const promptCount = () => existsSync(fakeLog)
      ? readFileSync(fakeLog, 'utf8').split('\n').filter(line => line.includes('"prompt"')).length
      : 0;

    try {
      child.send({
        type: 'init', sessionId, chatId: 'oc_dsh_auto', rootMessageId: 'om_dsh_auto_root',
        workingDir: resolve('.'), cliId: 'dsh', cliPathOverride: fakeDsh, backendType: 'tmux',
        prompt: '<user_message>启动 Goal</user_message>', larkAppId: 'app_dsh_auto', larkAppSecret: 'secret',
        turnId: 'om_dsh_auto_turn_1',
      } satisfies DaemonToWorker);
      await waitFor(child, logs, () => finals().length === 1 && terminals().length === 1);
      writeFileSync(release, '1');
      await waitFor(child, logs, () => existsSync(fakeLog) && readFileSync(fakeLog, 'utf8').includes('"autonomousStarted"'));

      child.send({
        type: 'message', content: '<user_message>中途的新问题</user_message>', turnId: 'om_dsh_auto_turn_2',
      } satisfies DaemonToWorker);
      await new Promise(resolvePromise => setTimeout(resolvePromise, 120));
      expect(promptCount()).toBe(1);
      expect(finals()).toHaveLength(1);

      writeFileSync(finish, '1');
      await waitFor(child, logs, () => finals().length === 3 && terminals().length === 2);
      expect(finals().map(final => ({ turnId: final.turnId, replyTurnId: final.replyTurnId, content: final.content }))).toEqual([
        { turnId: 'om_dsh_auto_turn_1', replyTurnId: undefined, content: '首轮 Goal 过渡答复' },
        {
          turnId: `late-recovery-dsh-session-${sessionId}:2`, replyTurnId: 'om_dsh_auto_turn_1',
          content: 'Goal 自主续跑最终答复',
        },
        { turnId: 'om_dsh_auto_turn_2', replyTurnId: undefined, content: '新用户问题的独立答复' },
      ]);
      expect(finals()[1].dshFollowUp).toBe(true);
      expect(finals()[1].lastUuid).not.toBe(finals()[0].lastUuid);
      expect(finals()[1].usage).toEqual({
        inputTokens: 20, outputTokens: 7, cacheReadTokens: 2, cacheCreateTokens: 3,
      });
      expect(terminals().map(terminal => terminal.turnId)).toEqual([
        'om_dsh_auto_turn_1', 'om_dsh_auto_turn_2',
      ]);
      expect(promptCount()).toBe(2);
    } finally {
      await stopChild(child);
    }
  }, 60_000);

  it('does not replay a turn the runner already finalized after its watchdog timed out', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-dsh-timeout-'));
    tempDirs.add(root);
    const fakeDsh = join(root, 'fake-dsh-server');
    copyFileSync(resolve('test/fixtures/fake-dsh-server.mjs'), fakeDsh);
    chmodSync(fakeDsh, 0o755);
    const fakeLog = join(root, 'fake-dsh.jsonl');
    const runnerWithBarrier = join(root, 'dsh-runner-with-barrier.mjs');
    // The tmux transport intentionally strips unlisted BOTMUX_* variables.
    // Restore this test-only switch inside the runner process, then execute the
    // real source runner; the fake server inherits the same setting from it.
    writeFileSync(runnerWithBarrier,
      `process.env[${JSON.stringify(DSH_TEST_READY_FLUSH_BARRIER_ENV)}] = '1';\n`
      + `await import(${JSON.stringify(pathToFileURL(resolve('src/dsh-runner.ts')).href)});\n`);

    const sessionId = `${randomBytes(4).toString('hex')}-dsh-to-${process.pid}`;
    tmuxSessions.add(`bmx-${sessionId.slice(0, 8)}`);
    const logs: string[] = [];
    const messages: WorkerToDaemon[] = [];
    const child = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: {
        ...process.env,
        HOME: root,
        DSH_HOME: join(root, '.dsh'),
        NODE_ENV: 'test',
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--import=tsx'].filter(Boolean).join(' '),
        BOTMUX_TEST_DSH_RUNNER_PATH: runnerWithBarrier,
        SESSION_DATA_DIR: root,
        BOTMUX_SESSION_ID: sessionId,
        LARK_APP_ID: 'app_dsh_to',
        LARK_APP_SECRET: 'secret',
        FAKE_DSH_SCENARIO: 'hang',
        FAKE_DSH_LOG: fakeLog,
        // The watchdog kill restarts the runner with --resume; the shared fake
        // server's session/resume handler needs a persistent store to answer.
        FAKE_DSH_STORE: join(root, 'native-store'),
        // Queue a generation-scoped checkpoint through the real runner and fake
        // server after the ready edge's pending-input flush has settled.
        [DSH_TEST_READY_FLUSH_BARRIER_ENV]: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    children.add(child);
    child.stdout?.on('data', chunk => logs.push(chunk.toString()));
    child.stderr?.on('data', chunk => logs.push(chunk.toString()));
    child.on('message', raw => messages.push(raw as WorkerToDaemon));
    const prompts = () => existsSync(fakeLog)
      ? readFileSync(fakeLog, 'utf8').split('\n').filter(line => line.includes('"prompt"')).length
      : 0;
    const runnerStarts = () => existsSync(fakeLog)
      ? readFileSync(fakeLog, 'utf8').split('\n').filter(line => line.includes('"initialize"')).length
      : 0;

    try {
      child.send({
        type: 'init',
        sessionId,
        chatId: 'oc_dsh_to',
        rootMessageId: 'om_dsh_to_root',
        workingDir: resolve('.'),
        cliId: 'dsh',
        cliPathOverride: fakeDsh,
        backendType: 'tmux',
        prompt: '<user_message>跑一个很长的任务</user_message>',
        larkAppId: 'app_dsh_to',
        larkAppSecret: 'secret',
        turnId: 'om_dsh_to_turn_1',
        turnTimeoutMs: 500,
      } satisfies DaemonToWorker);

      await waitFor(child, logs, () => messages.some(m => m.type === 'final_output'));
      // The runner exits after its timeout final and the daemon auto-restarts the
      // CLI; wait for the replacement runner's handshake so any carried-over
      // input would have been written to it.
      await waitFor(child, logs, () => messages.some(m => m.type === 'claude_exit'));
      child.send({ type: 'restart', reason: 'cli_crash' } satisfies DaemonToWorker);
      await waitFor(child, logs, () => runnerStarts() >= 2);
      // prompt_ready precedes flushPending, and the first prompt already makes
      // prompts() >= 1. Wait instead for the fake server's exact checkpoint:
      // the runner serializes it after this generation's prompt ACK operation,
      // so every earlier replay has already been appended to the same fake log.
      const readyMessages = () => messages.filter(
        (m): m is Extract<WorkerToDaemon, { type: 'prompt_ready' }> => m.type === 'prompt_ready',
      );
      await waitFor(child, logs, () => readyMessages().length >= 2);
      const secondReady = readyMessages()[1];
      if (secondReady?.cliGeneration === undefined) throw new Error('second prompt_ready has no cliGeneration');
      const barrierContent = dshTestReadyFlushBarrierContent(secondReady.cliGeneration, secondReady.episode ?? 0);
      const barrierLogToken = `"readyFlushBarrier":${JSON.stringify(barrierContent)}`;
      await waitFor(child, logs, () => existsSync(fakeLog)
        && readFileSync(fakeLog, 'utf8').includes(barrierLogToken), 10_000);

      expect(prompts()).toBe(1);
    } finally {
      await stopChild(child);
    }
  }, 60_000);

  it.skipIf(!sandboxHost.supported)('survives the file sandbox and persists config/sessions to the real HOME', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-dsh-sb-'));
    tempDirs.add(root);
    const fakeDsh = join(root, 'fake-dsh-server');
    copyFileSync(resolve('test/fixtures/fake-dsh-server.mjs'), fakeDsh);
    chmodSync(fakeDsh, 0o755);

    const sessionId = `${randomBytes(4).toString('hex')}-dsh-sb-${process.pid}`;
    tmuxSessions.add(`bmx-${sessionId.slice(0, 8)}`);
    const logs: string[] = [];
    const messages: WorkerToDaemon[] = [];
    const child = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: {
        ...process.env,
        HOME: root,
        DSH_HOME: join(root, '.dsh'),
        NODE_ENV: 'test',
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--import=tsx'].filter(Boolean).join(' '),
        BOTMUX_TEST_DSH_RUNNER_PATH: resolve('src/dsh-runner.ts'),
        SESSION_DATA_DIR: root,
        BOTMUX_SESSION_ID: sessionId,
        LARK_APP_ID: 'app_dsh_sb',
        LARK_APP_SECRET: 'secret',
        FAKE_DSH_SCENARIO: 'happy',
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    children.add(child);
    child.stdout?.on('data', chunk => logs.push(chunk.toString()));
    child.stderr?.on('data', chunk => logs.push(chunk.toString()));
    child.on('message', raw => {
      const message = raw as WorkerToDaemon;
      messages.push(message);
      if (message.type === 'error') logs.push(`[worker-ipc-error] ${message.message}\n`);
    });

    const init: DaemonToWorker = {
      type: 'init',
      sessionId,
      chatId: 'oc_dsh_sb',
      rootMessageId: 'om_dsh_sb_root',
      workingDir: resolve('.'),
      cliId: 'dsh',
      cliPathOverride: fakeDsh,
      backendType: 'tmux',
      sandbox: true,
      prompt: '<user_message>沙盒测试</user_message>',
      larkAppId: 'app_dsh_sb',
      larkAppSecret: 'secret',
      turnId: 'om_dsh_sb_turn_1',
    };

    try {
      child.send(init);
      await waitFor(child, logs, () =>
        messages.some(m => m.type === 'final_output'));

      const finals = messages.filter(
        (m): m is Extract<WorkerToDaemon, { type: 'final_output' }> => m.type === 'final_output',
      );
      expect(finals).toHaveLength(1);
      expect(finals[0].content).toContain('你好，我是 dsh。');

      // The generated composition and session JSONL must land in the REAL
      // HOME's native dsh dir, not in a throwaway tmpfs that dies with the sandbox.
      // The runner no longer generates cordis.yml — the dsh --profile CLI
      // handles composition. It only creates the profile directory.
      expect(existsSync(join(root, '.dsh', 'profiles', 'botmux'))).toBe(true);
      expect(existsSync(join(root, '.dsh', 'sessions', 'botmux', sessionId))).toBe(true);
    } finally {
      await stopChild(child);
    }
  }, 60_000);
});
