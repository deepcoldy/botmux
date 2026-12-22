import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { nodeTsRunnerPrefix, spawnNodeTsScript } from './helpers/ts-runner.js';
import { killProcessTree } from './helpers/process-tree.js';

const quote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

async function waitFor(check: () => boolean, timeoutMs = 15_000, intervalMs = 100): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`waitFor condition not met within ${timeoutMs}ms`);
    await new Promise(r => setTimeout(r, intervalMs));
  }
}

/** Real worker.ts -> adapter runner -> fake-atomcode-acp.mjs end-to-end:
 *  verifies OSC 7501 Program Status eliminates the 2-3.2s IdleDetector
 *  quiescence/spinner-guard wait after every turn while strictly preserving
 *  `final_output` + `turn_terminal` before `prompt_ready` / `screen_update:idle`. */
describe.each(['atomcode', 'onlyloops'] as const)('%s worker OSC 7501 fast idle transitions', cliId => {
  const display = cliId === 'onlyloops' ? 'OnlyLoops' : 'AtomCode';
  const homeKey = `${cliId.toUpperCase()}_HOME`;
  const runnerKey = `BOTMUX_TEST_${cliId.toUpperCase()}_RUNNER_PATH`;
  it('transitions to idle immediately via source=program-status strictly after final_output and turn_terminal', async () => {
    const root = mkdtempSync(join(tmpdir(), `botmux-${cliId}-osc7501-`));
    const dataDir = join(root, 'data');
    const home = join(root, 'home');
    const agentHome = join(root, 'agent-home');
    const workDir = join(root, 'work');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(agentHome, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    const prefix = nodeTsRunnerPrefix();
    const fakeBin = join(root, cliId);
    writeFileSync(
      fakeBin,
      `#!/bin/sh\nexec ${[prefix.command, resolve('test/fixtures/fake-atomcode-acp.mjs')].map(quote).join(' ')} "$@"\n`,
      { mode: 0o700 },
    );

    const runnerShim = join(root, `run-${cliId}-runner.mjs`);
    writeFileSync(
      runnerShim,
      `import { spawn } from 'node:child_process';
const child = spawn(${JSON.stringify(prefix.command)}, [${prefix.prefixArgs.map(a => JSON.stringify(a)).join(', ')}, ${JSON.stringify(resolve(`src/${cliId}-runner.ts`))}, ...process.argv.slice(2)], { cwd: ${JSON.stringify(resolve('.'))}, stdio: 'inherit', env: process.env });
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => child.kill(sig));
child.on('exit', (code, signal) => {
  // Drop our own signal handlers before self-signalling: otherwise the signal
  // re-enters the handler and re-kills the already-exited child while this shim
  // stays alive instead of mirroring the child's exit.
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.removeAllListeners(sig);
  if (signal) process.kill(process.pid, signal); else process.exit(code ?? 0);
});
`,
    );

    const sessionId = `${cliId}-osc7501-fast-idle`;
    let logs = '';
    let worker: ReturnType<typeof spawnNodeTsScript> | undefined;
    try {
      worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
        cwd: resolve('.'),
        env: {
          ...process.env,
          NODE_ENV: 'test',
          SESSION_DATA_DIR: dataDir,
          BOTMUX_SESSION_ID: sessionId,
          HOME: home,
          USERPROFILE: home,
          BOTMUX_HOME: join(home, '.botmux'),
          [homeKey]: agentHome,
          BOTMUX_NO_CLAIM: '1',
          [runnerKey]: runnerShim,
          ATOMCODE_TEST_LOG: join(root, 'calls.jsonl'),
          // Push IdleDetector's quiescence/spinner-guard fallbacks out to 6000ms
          // (production defaults: 2000ms / 3000ms) so the wall-clock bound below
          // can tolerate multi-process CI shard jitter (< 4500ms) while still
          // proving OSC 7501 bypassed the fallback timers completely.
          BOTMUX_TEST_IDLE_QUIESCENCE_MS: '6000',
          BOTMUX_TEST_IDLE_SPINNER_GUARD_MS: '6000',
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      worker.stdout?.on('data', chunk => { logs += chunk.toString(); });
      worker.stderr?.on('data', chunk => { logs += chunk.toString(); });

      // Phases:
      // 1: awaiting boot prompt_ready / screen_update(idle)
      // 2: turn 1 in flight (must NOT see prompt_ready or screen_update(idle) before final_output + turn_terminal)
      // 3: turn 1 settled, awaiting post-turn-1 idle
      // 4: turn 2 in flight (must NOT see prompt_ready or screen_update(idle) before final_output + turn_terminal)
      // 5: turn 2 settled, awaiting post-turn-2 idle
      let phase = 1;
      let tTurn1Final = 0;
      let tTurn1Idle = 0;
      let tTurn2Final = 0;
      let tTurn2Idle = 0;
      const finals: Array<{ turnId?: string; content?: string }> = [];
      const timeline: string[] = [];
      // Every idle screen snapshot the worker publishes, with the phase at
      // arrival; used to assert the renderer had drained the turn's final text.
      const idleScreens: Array<{ phase: number; turnId?: string; content: string }> = [];

      const done = new Promise<void>((resolveDone, rejectDone) => {
        const timer = setTimeout(() => {
          rejectDone(new Error(`timed out in phase=${phase} timeline=${JSON.stringify(timeline)}\nlogs=${logs.slice(-1500)}`));
        }, 35_000);
        const fail = (reason: string) => {
          clearTimeout(timer);
          rejectDone(new Error(`${reason}; timeline=${JSON.stringify(timeline)}\nlogs=${logs.slice(-1500)}`));
        };
        worker!.on('error', err => { clearTimeout(timer); rejectDone(err); });
        worker!.once('exit', (code, signal) => {
          if (phase < 6) fail(`worker exited prematurely (code=${code}, signal=${signal})`);
        });
        worker!.on('message', (msg: any) => {
          if (!msg || typeof msg !== 'object') return;
          const now = performance.now();
          if (msg.type === 'error') {
            fail(`worker error: ${msg.message}`);
            return;
          }
          if (msg.type === 'final_output') {
            timeline.push(`final_output:${msg.turnId}`);
            finals.push({ turnId: msg.turnId, content: msg.content });
            if (msg.turnId === 'turn-fast-1' && phase === 2) tTurn1Final = now;
            else if (msg.turnId === 'turn-fast-2' && phase === 4) tTurn2Final = now;
            return;
          }
          if (msg.type === 'turn_terminal') {
            timeline.push(`turn_terminal:${msg.turnId}`);
            if (msg.turnId === 'turn-fast-1' && phase === 2) phase = 3;
            else if (msg.turnId === 'turn-fast-2' && phase === 4) phase = 5;
            return;
          }
          if (msg.type === 'prompt_ready') {
            timeline.push('prompt_ready');
            if (phase === 2 || phase === 4) {
              fail(`premature prompt_ready while turn ${phase === 2 ? 1 : 2} was still in flight before final_output/turn_terminal`);
              return;
            }
            if (phase === 1) {
              phase = 2;
              worker!.send({ type: 'message', content: 'fast-1', turnId: 'turn-fast-1', dispatchAttempt: 1 });
            } else if (phase === 3) {
              tTurn1Idle = now;
              phase = 4;
              worker!.send({ type: 'message', content: 'fast-2', turnId: 'turn-fast-2', dispatchAttempt: 1 });
            } else if (phase === 5) {
              tTurn2Idle = now;
              phase = 6;
              clearTimeout(timer);
              resolveDone();
            }
            return;
          }
          if (msg.type === 'screen_update' && msg.status === 'idle') {
            idleScreens.push({ phase, turnId: msg.turnId, content: String(msg.content ?? '') });
            const activeTurnId = phase === 2 ? 'turn-fast-1' : phase === 4 ? 'turn-fast-2' : undefined;
            if (activeTurnId && msg.turnId === activeTurnId) {
              fail(`premature screen_update:idle for active turn ${activeTurnId} before final_output/turn_terminal`);
            }
          }
        });
      });

      worker.send({
        type: 'init',
        sessionId,
        chatId: 'oc_test',
        rootMessageId: 'om_root',
        workingDir: workDir,
        cliId,
        cliPathOverride: fakeBin,
        backendType: 'tmux',
        prompt: '',
        larkAppId: 'app_test',
        larkAppSecret: 'test',
        env: { [homeKey]: agentHome },
      });

      await done;

      expect(finals.map(f => f.turnId)).toEqual(['turn-fast-1', 'turn-fast-2']);
      expect(finals[0]?.content).toContain('echo:fast-1');
      expect(finals[1]?.content).toContain('echo:fast-2');

      // Logs (worker stdout) and the IPC channel are separate transports: after
      // the last prompt_ready IPC the matching idle log line may still be in
      // flight, so wait for the log drain instead of counting immediately.
      await waitFor(
        () => (logs.match(/Prompt detected \(idle\) source=program-status/g) ?? []).length >= 3,
        15_000,
      );
      // Deterministic proof: all 3 idle edges (boot + turn 1 + turn 2) came from OSC 7501 program-status,
      // and bounded recovery (RUNNER_PROGRAM_STATUS_RECOVERY_MS = 2500ms) never triggered.
      const programStatusIdles = logs.match(/Prompt detected \(idle\) source=program-status/g) ?? [];
      expect(programStatusIdles.length).toBeGreaterThanOrEqual(3);
      expect(logs).not.toContain('bounded recovery released the held working');

      // R2 finding 2: the idle screen snapshot for each turn must already contain
      // that turn's streamed final text. Without the renderer writeAndFlush
      // barrier the fast idle edge snapshots the pre-final `[AtomCode] running…`
      // frame (xterm-headless applies renderer.write() asynchronously).
      await waitFor(
        () => idleScreens.some(s => s.turnId === 'turn-fast-1' && s.content.includes('echo:fast-1')),
        15_000,
      );
      expect(idleScreens.some(s => s.turnId === 'turn-fast-1' && s.content.includes('echo:fast-1'))).toBe(true);
      await waitFor(
        () => idleScreens.some(s => s.turnId === 'turn-fast-2' && s.content.includes('echo:fast-2')),
        15_000,
      );
      expect(idleScreens.some(s => s.turnId === 'turn-fast-2' && s.content.includes('echo:fast-2'))).toBe(true);

      // Strict wire ordering: boot prompt_ready -> final_output -> turn_terminal -> prompt_ready -> turn 2 -> prompt_ready.
      expect(timeline).toEqual([
        'prompt_ready',
        'final_output:turn-fast-1',
        'turn_terminal:turn-fast-1',
        'prompt_ready',
        'final_output:turn-fast-2',
        'turn_terminal:turn-fast-2',
        'prompt_ready',
      ]);

      // Without OSC 7501, fast turns would wait for IdleDetector's quiescence/spinner-guard
      // timers (6000ms here; 2000ms/3000ms in prod) or bounded recovery (2500ms, already ruled
      // out by `source=program-status` and the absence of bounded-recovery logs above).
      // Allow 4500ms across the 3-process chain for CI shard scheduling jitter while still
      // proving strictly faster than the 6000ms fallback wait.
      expect(tTurn1Idle - tTurn1Final).toBeLessThan(4_500);
      expect(tTurn2Idle - tTurn2Final).toBeLessThan(4_500);
    } finally {
      if (worker) await killProcessTree(worker);
      rmSync(root, { recursive: true, force: true });
    }
  }, 45_000);

  it('recovers a lost turn-end OSC 7501 idle via the trusted final plus rendered prompt bounded recovery', async () => {
    const root = mkdtempSync(join(tmpdir(), `botmux-${cliId}-osc7501-recovery-`));
    const dataDir = join(root, 'data');
    const home = join(root, 'home');
    const agentHome = join(root, 'agent-home');
    const workDir = join(root, 'work');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(agentHome, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    const fakeBin = join(root, `${cliId}-bin`);
    writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o700 });

    // Fault runner: boot idle plus per-turn working/final/prompt, but NEVER the
    // turn-end OSC 7501 idle — simulates a lost terminal status frame after the
    // trusted final. The worker's bounded recovery must still release the hold.
    const faultRunner = join(root, 'fault-runner.mjs');
    writeFileSync(
      faultRunner,
      `import { createInterface } from 'node:readline';
const BEL = '\\x07';
const ESC = '\\x1b';
const osc7501 = (state) => ESC + ']7501;state=' + state + ':app=${cliId}' + BEL;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
process.stdout.write('${display} runner ready (fault).\\n');
process.stdout.write('›\\n');
process.stdout.write(osc7501('idle'));
let turn = 0;
const rl = createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  const prefix = '::botmux-${cliId}:';
  if (!line.startsWith(prefix)) return;
  let payload;
  try { payload = JSON.parse(Buffer.from(line.slice(prefix.length), 'base64').toString('utf8')); } catch { return; }
  if (!payload || payload.type !== 'message' || typeof payload.content !== 'string') return;
  turn += 1;
  const turnId = typeof payload.replyTurnId === 'string' ? payload.replyTurnId : 'fault-turn-' + turn;
  await sleep(50);
  process.stdout.write(osc7501('working'));
  process.stdout.write('[${display}] running…\\n');
  await sleep(50);
  const finalPayload = JSON.stringify({ content: 'echo:recovery-' + turn, turnId, ...(payload.replyDispatchAttempt !== undefined ? { dispatchAttempt: payload.replyDispatchAttempt } : {}) });
  process.stdout.write(ESC + ']777;botmux:final:' + Buffer.from(finalPayload, 'utf8').toString('base64') + BEL);
  process.stdout.write('│ echo:recovery-' + turn + '\\n');
  process.stdout.write('›\\n');
});
`,
    );

    const sessionId = `${cliId}-osc7501-recovery`;
    let logs = '';
    let worker: ReturnType<typeof spawnNodeTsScript> | undefined;
    try {
      worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
        cwd: resolve('.'),
        env: {
          ...process.env,
          NODE_ENV: 'test',
          SESSION_DATA_DIR: dataDir,
          BOTMUX_SESSION_ID: sessionId,
          HOME: home,
          USERPROFILE: home,
          BOTMUX_HOME: join(home, '.botmux'),
          [homeKey]: agentHome,
          BOTMUX_NO_CLAIM: '1',
          [runnerKey]: faultRunner,
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      worker.stdout?.on('data', chunk => { logs += chunk.toString(); });
      worker.stderr?.on('data', chunk => { logs += chunk.toString(); });

      const timeline: string[] = [];
      const done = new Promise<void>((resolveDone, rejectDone) => {
        const timer = setTimeout(() => {
          rejectDone(new Error(`recovery timed out timeline=${JSON.stringify(timeline)}\nlogs=${logs.slice(-1500)}`));
        }, 30_000);
        worker!.on('error', err => { clearTimeout(timer); rejectDone(err); });
        worker!.on('message', (msg: any) => {
          if (!msg || typeof msg !== 'object') return;
          if (msg.type === 'error') {
            clearTimeout(timer);
            rejectDone(new Error(`worker error: ${msg.message}`));
            return;
          }
          if (msg.type === 'final_output') timeline.push(`final:${msg.turnId}`);
          if (msg.type === 'turn_terminal') timeline.push(`terminal:${msg.turnId}`);
          if (msg.type === 'prompt_ready') {
            timeline.push('ready');
            const readyCount = timeline.filter(t => t === 'ready').length;
            if (readyCount === 1) {
              worker!.send({ type: 'message', content: 'rec-1', turnId: 'turn-rec-1', dispatchAttempt: 1 });
            } else if (readyCount === 2) {
              worker!.send({ type: 'message', content: 'rec-2', turnId: 'turn-rec-2', dispatchAttempt: 1 });
            } else if (readyCount === 3) {
              clearTimeout(timer);
              resolveDone();
            }
          }
        });
      });

      worker.send({
        type: 'init',
        sessionId,
        chatId: 'oc_test',
        rootMessageId: 'om_root',
        workingDir: workDir,
        cliId,
        cliPathOverride: fakeBin,
        backendType: 'tmux',
        prompt: '',
        larkAppId: 'app_test',
        larkAppSecret: 'test',
        env: { [homeKey]: agentHome },
      });

      await done;

      // Both turns lost their terminal idle but were recovered by the bounded path.
      await waitFor(() => (logs.match(/bounded recovery released the held working/g) ?? []).length >= 2, 8_000);
      expect((logs.match(/bounded recovery released the held working/g) ?? []).length).toBeGreaterThanOrEqual(2);
      expect(timeline).toEqual([
        'ready',
        'final:turn-rec-1',
        'terminal:turn-rec-1',
        'ready',
        'final:turn-rec-2',
        'terminal:turn-rec-2',
        'ready',
      ]);
    } finally {
      if (worker) await killProcessTree(worker);
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it('does not publish ready from a stale idle when the same burst immediately reports working', async () => {
    const root = mkdtempSync(join(tmpdir(), `botmux-${cliId}-osc7501-race-`));
    const dataDir = join(root, 'data');
    const home = join(root, 'home');
    const agentHome = join(root, 'agent-home');
    const workDir = join(root, 'work');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(agentHome, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    const fakeBin = join(root, `${cliId}-bin`);
    writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o700 });

    // Fault runner: boot idle for the initial ready; on the test turn it emits
    // idle THEN working (plus the running line) in a single stdout write — the
    // R3 shared-path race where the flush-awaiting old idle must not publish
    // prompt_ready over the newer working hold.
    const raceRunner = join(root, 'fault-race-runner.mjs');
    writeFileSync(
      raceRunner,
      `import { createInterface } from 'node:readline';
const BEL = '\\x07';
const ESC = '\\x1b';
const osc7501 = (state) => ESC + ']7501;state=' + state + ':app=${cliId}' + BEL;
process.stdout.write('${display} runner ready (race).\\n');
process.stdout.write('›\\n');
process.stdout.write(osc7501('idle'));
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const prefix = '::botmux-${cliId}:';
  if (!line.startsWith(prefix)) return;
  let payload;
  try { payload = JSON.parse(Buffer.from(line.slice(prefix.length), 'base64').toString('utf8')); } catch { return; }
  if (!payload || payload.type !== 'message') return;
  process.stdout.write(osc7501('idle') + osc7501('working') + '[${display}] running…\\n');
});
`,
    );

    const sessionId = `${cliId}-osc7501-race`;
    let logs = '';
    let worker: ReturnType<typeof spawnNodeTsScript> | undefined;
    let promptReadyCount = 0;
    let unexpected: string | null = null;
    try {
      worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
        cwd: resolve('.'),
        env: {
          ...process.env,
          NODE_ENV: 'test',
          SESSION_DATA_DIR: dataDir,
          BOTMUX_SESSION_ID: sessionId,
          HOME: home,
          USERPROFILE: home,
          BOTMUX_HOME: join(home, '.botmux'),
          [homeKey]: agentHome,
          BOTMUX_NO_CLAIM: '1',
          [runnerKey]: raceRunner,
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      worker.stdout?.on('data', chunk => { logs += chunk.toString(); });
      worker.stderr?.on('data', chunk => { logs += chunk.toString(); });

      worker.on('message', (msg: any) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'error') {
          unexpected = `worker error: ${msg.message}`;
          return;
        }
        if (msg.type === 'prompt_ready') {
          promptReadyCount += 1;
          if (promptReadyCount === 1) {
            // Boot ready: admit the race turn.
            worker!.send({ type: 'message', content: 'race-1', turnId: 'turn-race-1', dispatchAttempt: 1 });
          } else {
            unexpected = `stale idle published prompt_ready #${promptReadyCount} after the idle→working burst`;
          }
          return;
        }
        if (msg.type === 'screen_update' && msg.status === 'idle' && msg.turnId === 'turn-race-1') {
          unexpected = 'stale idle published screen_update:idle for turn-race-1 over the new working hold';
        }
      });
      worker.on('error', err => { unexpected = `worker spawn error: ${err.message}`; });

      worker.send({
        type: 'init',
        sessionId,
        chatId: 'oc_test',
        rootMessageId: 'om_root',
        workingDir: workDir,
        cliId,
        cliPathOverride: fakeBin,
        backendType: 'tmux',
        prompt: '',
        larkAppId: 'app_test',
        larkAppSecret: 'test',
        env: { [homeKey]: agentHome },
      });

      // Positive evidence the race burst was processed and the new guard aborted
      // the stale continuation: the skip log carries heldBusy=true, i.e. the
      // newer working had already re-armed the detector when the flush await
      // resumed. (The busy-transition INFO log is gated on isPromptReady, which
      // the submit path may already have revoked, so it is not a reliable signal.)
      await waitFor(() => logs.includes('idle edge superseded after renderer flush'), 12_000);
      // Settle window for any late spurious ready/screen message.
      await new Promise(r => setTimeout(r, 1_500));

      expect(unexpected).toBeNull();
      expect(promptReadyCount).toBe(1);
      expect(logs).toContain('heldBusy=true');
    } finally {
      if (worker) await killProcessTree(worker);
      rmSync(root, { recursive: true, force: true });
    }
  }, 45_000);
});
