/**
 * The identity runner prints the env-assignment body the shell wrapper `eval`s
 * from a pipe (`src/core/cli-identity.ts` proven model). The compiled entry
 * (`src/cli.ts`, `__cli-identity-runner` branch) awaits the runner module and
 * immediately calls `process.exit(process.exitCode ?? 0)`.
 *
 * `process.stdout.write()` on a saturated or degraded pipe only returns after
 * queueing the chunk; when the chunk exceeds the current pipe capacity the
 * remainder stays buffered in user space and the write callback fires later
 * after `drain`. Exiting before that callback truncates the body.
 *
 * This test reproduces that backpressure contract deterministically without
 * depending on the host's `pipe-user-pages-soft` state: inside the child, the
 * write callback is deferred until a timer (as a real pipe would defer it
 * until drain). The child mirrors the compiled entry's exit call right after
 * the runner settles. An implementation that exits without awaiting the
 * callback is killed before the deferred write reaches the parent.
 *
 * The underlying stream guarantee (`writeAndFlush` over a real multi-KiB pipe
 * with an explicit exit) is covered separately by `test/stdout-flush.test.ts`.
 */

import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';
import { describe, expect, it } from 'vitest';

const IDENTITY_SCHEMA = 'botmux.current-execution-identity.v1';

/** Largest env body the identity document validator accepts (16 KiB), which is
 *  still well above a degraded 8 KiB pipe capacity. */
function largeEnvBody(): string {
  const prefix = "BOTMUX_IDENTITY_MODE='user'\n";
  const tail = "\nBOTMUX_FLUSH_TAIL='delivered'\n";
  const assignmentPrefix = "BOTMUX_FLUSH_PAD='";
  const assignmentSuffix = "'\n";
  const padLength = 16_384 - prefix.length - tail.length
    - assignmentPrefix.length - assignmentSuffix.length;
  const env = prefix + assignmentPrefix + 'a'.repeat(padLength) + assignmentSuffix + tail;
  if (env.length > 16_384) throw new Error(`test env is ${env.length} bytes, over the protocol cap`);
  if (env.length <= 8 * 1024) throw new Error(`test env is only ${env.length} bytes`);
  return env;
}

function runRunnerWithDeferredStdoutWrite(env: string): Promise<{ code: number | null; stdout: Buffer }> {
  // The child starts its own loopback daemon so it exercises the real runner
  // and the real response validation, then patches stdout to emulate a full
  // pipe whose completion callback is delayed until drain.
  const source = `
const { createServer } = await import('node:http');
const env = ${JSON.stringify(env)};
const schema = ${JSON.stringify(IDENTITY_SCHEMA)};
const server = createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      schema, status: 'verified', larkAppId: 'cli_runner_test',
      sessionId: 'session-a', tool: 'bytedcli', identityTurnId: 'turn-a', env,
    }));
  });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
process.argv = ['node', 'cli-identity-runner',
  '--session-id', 'session-a', '--app-id', 'cli_runner_test',
  '--ipc-port', String(port), '--tool', 'bytedcli'];
process.env.BOTMUX_AS = '';

const realWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...rest) => {
  const callback = typeof rest[0] === 'function' ? rest[0]
    : typeof rest[1] === 'function' ? rest[1] : undefined;
  // Model backpressure: the chunk is not handed to the OS until the pipe
  // drains, and the completion callback only fires after that real write.
  setTimeout(() => {
    if (callback) realWrite(chunk, error => callback(error));
    else realWrite(chunk);
  }, 250);
  return false;
};

await import('./src/cli-identity-runner.js');
// Mirror src/cli.ts __cli-identity-runner dispatch: exit immediately after
// the imported runner module settles.
process.exit(process.exitCode ?? 0);
`;

  return new Promise((resolve, reject) => {
    const child = spawnTsEvalWithRepoImports(source, {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const chunks: Buffer[] = [];
    child.stdout?.on('data', chunk => chunks.push(chunk));
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout: Buffer.concat(chunks) }));
  });
}

describe('cli-identity-runner stdout flush', () => {
  it('delivers the complete large env body before the entry exits', async () => {
    const env = largeEnvBody();
    expect(env.length).toBeGreaterThan(8 * 1024);

    const { code, stdout } = await runRunnerWithDeferredStdoutWrite(env);

    expect(code).toBe(0);
    expect(stdout.length).toBe(env.length);
    expect(stdout.toString('utf8')).toBe(env);
    expect(stdout.toString('utf8').endsWith("BOTMUX_FLUSH_TAIL='delivered'\n")).toBe(true);
  }, 30_000);
});
