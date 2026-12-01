import { afterEach, describe, expect, it } from 'vitest';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { seedFeishuEmphasisOverride } from './helpers/prompt-override-store.js';
import { readJsonLines } from './helpers/read-json-lines.js';
import { spawnTsScript } from './helpers/ts-runner.js';

const RUNNER = resolve('src/mir-runner.ts');
const FAKE = resolve('test/fixtures/fake-mircli.mjs');
const children: ChildProcessWithoutNullStreams[] = [];
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(children.splice(0).map(child => new Promise<void>(done => {
    if (child.exitCode !== null || child.signalCode !== null) { done(); return; }
    const force = setTimeout(() => child.kill('SIGKILL'), 2_000);
    child.once('exit', () => { clearTimeout(force); done(); });
    child.kill('SIGTERM');
  })));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('mir runner prompt overrides', () => {
  it('honours a Feishu emphasis override from the runner data dir', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mir-prompt-override-'));
    dirs.push(dir);
    const custom = 'CUSTOM_MIR_FEISHU_EMPHASIS';
    seedFeishuEmphasisOverride(dir, 'zh', custom);
    const fake = join(dir, 'fake-mircli.mjs');
    copyFileSync(FAKE, fake);
    chmodSync(fake, 0o755);
    const log = join(dir, 'mircli.jsonl');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: dir,
      SESSION_DATA_DIR: dir,
      MIRCLI_AUTO_START_MIRAMCP: '0',
      MIRCLI_PATCH_MIRAMCP_CONFIG: '0',
      MIRCLI_RUNNER_TIMEOUT_MS: '5000',
      FAKE_MIRCLI_LOG: log,
      NODE_ENV: 'test',
    };
    delete env.BOTMUX_NATIVE_GATEWAY_CORE;
    const child = spawnTsScript(RUNNER, [
      '--session-id', 'mir-override-test', '--mircli-bin', fake, '--locale', 'zh',
    ], { env, stdio: ['pipe', 'pipe', 'pipe'] }) as ChildProcessWithoutNullStreams;
    children.push(child);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString(); });
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    const until = async (condition: () => boolean, label: string) => {
      const deadline = Date.now() + 15_000;
      while (!condition()) {
        if (Date.now() > deadline || child.exitCode !== null) {
          throw new Error(`timed out waiting for ${label}\nstdout:${stdout}\nstderr:${stderr}`);
        }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    };
    await until(() => stdout.includes('Mir CLI runner ready.'), 'runner ready');
    const input = Buffer.from(JSON.stringify({ type: 'message', content: 'hello (fake)' }), 'utf8').toString('base64');
    child.stdin.write(`::botmux-mir:${input}\n`);
    await until(() => existsSync(log) && readJsonLines(log).length > 0, 'mircli invocation');

    const invocation = readJsonLines(log)[0] as { systemPrompt?: string };
    expect(invocation.systemPrompt).toContain(custom);
    expect(invocation.systemPrompt).not.toContain('短进度优先纯文本');
  });
});
