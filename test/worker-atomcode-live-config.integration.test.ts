import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { spawnNodeTsScript, tsRunnerPrefix } from './helpers/ts-runner.js';
import { killProcessTree } from './helpers/process-tree.js';

const quote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

describe('AtomCode worker live effort and model hot-switch integration', () => {
  it('routes atomcode_effort and atomcode_config through worker -> runner -> ACP without restarting', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-live-cfg-'));
    const dataDir = join(root, 'data');
    const home = join(root, 'home');
    const acHome = join(root, 'atomcode-home');
    const fakeBin = join(root, 'atomcode');
    const logPath = join(root, 'acp-calls.jsonl');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(acHome, { recursive: true });
    const prefix = tsRunnerPrefix();
    writeFileSync(
      fakeBin,
      `#!/bin/sh\nexec ${[prefix.command, resolve('test/fixtures/fake-atomcode-acp.mjs')].map(quote).join(' ')} "$@"\n`,
      { mode: 0o755 },
    );
    chmodSync(fakeBin, 0o755);

    const sessionId = 'atomcode-live-config-worker';
    const messages: Array<Record<string, unknown>> = [];
    let logs = '';
    let worker: ReturnType<typeof spawnNodeTsScript> | undefined;
    const waitForMsg = async (pred: (m: Record<string, unknown>) => boolean, label: string) => {
      const deadline = Date.now() + 25_000;
      while (!messages.some(pred)) {
        if (worker?.exitCode !== null || Date.now() >= deadline) {
          throw new Error(`Timed out waiting for ${label}. messages=${JSON.stringify(messages)}\nlogs=${logs}`);
        }
        await new Promise(r => setTimeout(r, 25));
      }
      return messages.find(pred)!;
    };

    try {
      worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
        cwd: resolve('.'),
        env: {
          ...process.env,
          NODE_ENV: 'test',
          SESSION_DATA_DIR: dataDir,
          BOTMUX_SESSION_ID: sessionId,
          HOME: home,
          ATOMCODE_HOME: acHome,
          ATOMCODE_TEST_LOG: logPath,
          BOTMUX_NO_CLAIM: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      worker.stdout?.on('data', chunk => { logs += chunk.toString(); });
      worker.stderr?.on('data', chunk => { logs += chunk.toString(); });
      worker.on('message', msg => { if (msg && typeof msg === 'object') messages.push(msg as Record<string, unknown>); });

      worker.send({
        type: 'init',
        sessionId,
        chatId: 'oc_live_cfg',
        rootMessageId: 'om_live_cfg',
        workingDir: dataDir,
        cliId: 'atomcode',
        cliPathOverride: fakeBin,
        backendType: 'tmux',
        model: 'demo-default',
        reasoningEffort: 'high',
        prompt: 'turn-one',
        turnId: 'om_turn_1',
        larkAppId: 'app_test',
        larkAppSecret: 'test',
      });

      await waitForMsg(m => m.type === 'final_output' && m.turnId === 'om_turn_1', 'turn 1 final_output');

      // Live /effort max
      worker.send({ type: 'atomcode_effort', requestId: 'req-effort-max', effort: 'max' });
      const effOk = await waitForMsg(
        m => m.type === 'atomcode_effort_result' && m.requestId === 'req-effort-max',
        'atomcode_effort_result max',
      );
      expect(effOk).toMatchObject({ type: 'atomcode_effort_result', requestId: 'req-effort-max', status: 'future_only', reason: 'cli_next_turn' });

      // Live /effort low -> invalid with choices
      worker.send({ type: 'atomcode_effort', requestId: 'req-effort-low', effort: 'low' });
      const effBad = await waitForMsg(
        m => m.type === 'atomcode_effort_result' && m.requestId === 'req-effort-low',
        'atomcode_effort_result low',
      );
      expect(effBad).toMatchObject({ type: 'atomcode_effort_result', requestId: 'req-effort-low', status: 'invalid', choices: ['high', 'max'] });

      // Live /modelpin codingplan/glm-5 high
      worker.send({ type: 'atomcode_config', requestId: 'req-cfg-glm', model: 'codingplan/glm-5', effort: 'high' });
      const cfgOk = await waitForMsg(
        m => m.type === 'atomcode_config_result' && m.requestId === 'req-cfg-glm',
        'atomcode_config_result glm',
      );
      expect(cfgOk).toMatchObject({ type: 'atomcode_config_result', requestId: 'req-cfg-glm', status: 'applied' });

      // Turn 2 runs on the warm session without restarting.
      worker.send({ type: 'message', content: 'turn-two', turnId: 'om_turn_2' });
      await waitForMsg(m => m.type === 'final_output' && m.turnId === 'om_turn_2', 'turn 2 final_output');

      const runtimeMsgs = messages.filter(m => m.type === 'active_runtime');
      expect(runtimeMsgs.at(-1)).toMatchObject({
        type: 'active_runtime',
        model: 'codingplan/glm-5',
        reasoningEffort: 'high',
      });
    } finally {
      if (worker) await killProcessTree(worker);
      rmSync(root, { recursive: true, force: true });
    }
  }, 45_000);
});
