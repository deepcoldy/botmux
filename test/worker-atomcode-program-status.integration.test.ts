import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { nodeTsRunnerPrefix, spawnNodeTsScript } from './helpers/ts-runner.js';
import { killProcessTree } from './helpers/process-tree.js';

const quote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

/** Real worker.ts -> atomcode-runner.ts -> fake-atomcode-acp.mjs end-to-end:
 *  verifies OSC 7501 Program Status eliminates the 2-3.2s IdleDetector
 *  quiescence/spinner-guard wait after every turn while strictly preserving
 *  `final_output` + `turn_terminal` before `prompt_ready` / `screen_update:idle`. */
describe('AtomCode worker OSC 7501 fast idle transitions', () => {
  it('transitions to idle immediately via source=program-status strictly after final_output and turn_terminal', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-osc7501-'));
    const dataDir = join(root, 'data');
    const home = join(root, 'home');
    const atomcodeHome = join(root, 'atomcode-home');
    const workDir = join(root, 'work');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(atomcodeHome, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    const prefix = nodeTsRunnerPrefix();
    const fakeBin = join(root, 'atomcode');
    writeFileSync(
      fakeBin,
      `#!/bin/sh\nexec ${[prefix.command, resolve('test/fixtures/fake-atomcode-acp.mjs')].map(quote).join(' ')} "$@"\n`,
      { mode: 0o700 },
    );

    const runnerShim = join(root, 'run-atomcode-runner.mjs');
    writeFileSync(
      runnerShim,
      `import { spawn } from 'node:child_process';
const child = spawn(${JSON.stringify(prefix.command)}, [${prefix.prefixArgs.map(a => JSON.stringify(a)).join(', ')}, ${JSON.stringify(resolve('src/atomcode-runner.ts'))}, ...process.argv.slice(2)], { cwd: ${JSON.stringify(resolve('.'))}, stdio: 'inherit', env: process.env });
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => child.kill(sig));
child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exit(code ?? 0); });
`,
    );

    const sessionId = 'atomcode-osc7501-fast-idle';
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
          ATOMCODE_HOME: atomcodeHome,
          BOTMUX_NO_CLAIM: '1',
          BOTMUX_TEST_ATOMCODE_RUNNER_PATH: runnerShim,
          ATOMCODE_TEST_LOG: join(root, 'calls.jsonl'),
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

      const done = new Promise<void>((resolveDone, rejectDone) => {
        const timer = setTimeout(() => {
          rejectDone(new Error(`timed out in phase=${phase} timeline=${JSON.stringify(timeline)}\nlogs=${logs.slice(-1500)}`));
        }, 25_000);
        const fail = (reason: string) => {
          clearTimeout(timer);
          rejectDone(new Error(`${reason}; timeline=${JSON.stringify(timeline)}\nlogs=${logs.slice(-1500)}`));
        };
        worker!.on('error', err => { clearTimeout(timer); rejectDone(err); });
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
        cliId: 'atomcode',
        cliPathOverride: fakeBin,
        backendType: 'pty',
        prompt: '',
        larkAppId: 'app_test',
        larkAppSecret: 'test',
        env: { ATOMCODE_HOME: atomcodeHome },
      });

      await done;

      expect(finals.map(f => f.turnId)).toEqual(['turn-fast-1', 'turn-fast-2']);
      expect(finals[0]?.content).toContain('echo:fast-1');
      expect(finals[1]?.content).toContain('echo:fast-2');

      // Deterministic proof: all 3 idle edges (boot + turn 1 + turn 2) came from OSC 7501 program-status.
      const programStatusIdles = logs.match(/Prompt detected \(idle\) source=program-status/g) ?? [];
      expect(programStatusIdles.length).toBeGreaterThanOrEqual(3);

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

      // Without OSC 7501, fast turns hit IdleDetector's 2000ms QUIESCENCE_MS + 3000ms SPINNER_GUARD_MS (~3100ms).
      // With OSC 7501, final_output -> idle settles in a few milliseconds (generous CI margin < 1500ms).
      expect(tTurn1Idle - tTurn1Final).toBeLessThan(1_500);
      expect(tTurn2Idle - tTurn2Final).toBeLessThan(1_500);
    } finally {
      if (worker) await killProcessTree(worker);
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
