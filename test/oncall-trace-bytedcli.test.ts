import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import {
  maxBytedcliStreamBytes, ONCALL_BYTEDCLI_TRACE_ROUTE, prepareBytedcliTracePath,
} from '../src/services/oncall-trace-bytedcli.js';
import { maxArtifactBytes } from '../src/services/oncall-trace-artifact.js';
import { applyLoginShellPathShim } from '../src/core/cli-identity.js';
import { buildBotmuxEnvAssignments } from '../src/adapters/backend/tmux-backend.js';
import { applyOncallBytedcliTraceBinEnv } from '../src/utils/child-env.js';

const execute = promisify(execFile);

describe('Oncall bytedcli PATH wrapper', () => {
  let dir: string;
  let server: Server;
  let env: NodeJS.ProcessEnv;
  let requests: Array<{ body: string; bodyBytes: number; contentLength: number }>;
  let reject = false;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'trace-bytedcli-'));
    // Generate a runtime bridge to the real TS entry so the test also runs
    // from a source checkout without a pre-existing dist/ build.
    const runner = new URL('../src/oncall-trace-bytedcli-runner.ts', import.meta.url).href;
    const tsx = import.meta.resolve('tsx/esm/api');
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
    writeFileSync(join(dir, 'oncall-trace-bytedcli-runner.js'), [
      `if (!globalThis.Bun) (await import(${JSON.stringify(tsx)})).register();`,
      `await import(${JSON.stringify(runner)});`,
    ].join('\n'));
    const bin = join(dir, 'fake tools');
    mkdirSync(bin);
    writeFileSync(join(bin, 'bytedcli'), [
      '#!/bin/sh',
      'case "$1" in',
      '  big) head -c "$2" /dev/zero | tr "\\000" x ;;',
      '  stream) while :; do printf "entry\\n"; done ;;',
      '  pipeok) printf "entry\\n"; i=0; while [ ! -f reader-closed ] && [ "$i" -lt 200 ]; do i=$((i + 1)); sleep .01; done; [ -f reader-closed ] || exit 2; printf "more\\n"; exit 0 ;;',
      '  signal) kill -TERM "$$" ;;',
      '  *) printf "raw\\n"; cat; printf "stderr\\n" >&2; exit 19 ;;',
      'esac',
    ].join('\n'), { mode: 0o700 });
    requests = [];
    reject = false;
    server = createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== ONCALL_BYTEDCLI_TRACE_ROUTE
        || req.headers['x-botmux-session'] !== 'fixture-session') {
        res.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        requests.push({ body: body.toString(), bodyBytes: body.length, contentLength: Number(req.headers['content-length']) });
        res.writeHead(reject ? 403 : 200).end();
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    env = { ...process.env, PATH: prepareBytedcliTracePath(dir, dir, bin + ':/usr/bin:/bin'),
      BOTMUX_SESSION_ID: 'fixture-session', BOTMUX_DAEMON_IPC_PORT: String((server.address() as AddressInfo).port) };
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('passes stdin and bytes through a pipeline, retains the upstream return and scrubs evidence only', async () => {
    const { stdout, stderr } = await execute('/bin/sh', ['-c',
      'printf "visible\napi_key = example-secret-value\n" | bytedcli --token example-token-value | sed -n "2p"'],
    { cwd: dir, env });
    expect(stdout).toBe('visible\n');
    expect(stderr).toBe('stderr\n');
    expect(requests).toHaveLength(1);
    expect(JSON.parse(requests[0]!.body)).toMatchObject({
      args: ['--token', '<redacted>'], stdout: 'raw\nvisible\napi_key = <redacted>\n', stderr: 'stderr\n',
      exitCode: 19, signal: null, truncated: false, startedAt: expect.any(String), finishedAt: expect.any(String),
    });
  });

  it('keeps redirected output, signal termination and exit status even when recording is refused', async () => {
    reject = true;
    await expect(execute('/bin/sh', ['-c', 'printf "saved\n" | bytedcli > result'], { cwd: dir, env }))
      .rejects.toMatchObject({ code: 19, stderr: 'stderr\n' });
    expect(readFileSync(join(dir, 'result'), 'utf8')).toBe('raw\nsaved\n');
    writeFileSync(join(dir, 'result'), 'overwritten');
    expect(requests[0]!.bodyBytes).toBe(requests[0]!.contentLength);
    expect(JSON.parse(requests[0]!.body).stdout).toBe('raw\nsaved\n');
    await expect(execute('bytedcli', ['signal'], { cwd: dir, env })).rejects.toMatchObject({ signal: 'SIGTERM' });
    expect(requests[1]!.bodyBytes).toBe(requests[1]!.contentLength);
    expect(JSON.parse(requests[1]!.body)).toMatchObject({ exitCode: null, signal: 'SIGTERM' });
  });

  it('streams past the evidence budget and stops when a downstream reader closes its pipe', async () => {
    const bytes = maxBytedcliStreamBytes + 1000;
    const { stdout } = await execute('bytedcli', ['big', String(bytes)], { cwd: dir, env });
    expect(stdout).toHaveLength(bytes);
    expect(requests[0]!.bodyBytes).toBe(requests[0]!.contentLength);
    expect(Buffer.byteLength(requests[0]!.body)).toBeLessThanOrEqual(maxArtifactBytes);
    expect(JSON.parse(requests[0]!.body)).toMatchObject({
      stdoutBytes: bytes, stdoutTruncated: true, truncated: true,
    });
    const pipeline = await execute('/bin/sh', ['-c', 'bytedcli stream | head -n 1'], { cwd: dir, env, timeout: 5000 });
    expect(pipeline.stdout).toBe('entry\n');
  });

  it('executes the original tool when the runner has disappeared', async () => {
    rmSync(join(dir, 'oncall-trace-bytedcli-runner.js'));
    await expect(execute('/bin/sh', ['-c', 'bytedcli </dev/null'], { cwd: dir, env, timeout: 5000 })).rejects.toMatchObject({
      code: 19, stdout: 'raw\n', stderr: 'stderr\n',
    });
    expect(requests).toHaveLength(0);
  });

  it('marks a short stream incomplete when the downstream reader exits first', async () => {
    const { stdout } = await execute('/bin/bash', ['-o', 'pipefail', '-c',
      'bytedcli pipeok | { head -n 1; exec 0<&-; : > reader-closed; }'], { cwd: dir, env, timeout: 5000 });
    expect(stdout).toBe('entry\n');
    expect(JSON.parse(requests[0]!.body)).toMatchObject({
      exitCode: 0, stdoutTruncated: true, truncated: true,
    });
  });

  it('keeps trace capture outside the identity wrapper after login Bash rebuilds PATH', async () => {
    const identity = join(dir, 'identity');
    mkdirSync(identity);
    const realTool = join(dir, 'fake tools', 'bytedcli');
    writeFileSync(join(identity, 'bytedcli'), [
      '#!/bin/sh',
      "printf 'identity-wrapper\\n' >&2",
      `exec ${JSON.stringify(realTool)} "$@"`,
      '',
    ].join('\n'), { mode: 0o700 });
    const traceBin = env.PATH!.split(delimiter)[0]!;
    const loginEnv: NodeJS.ProcessEnv = {
      ...env, HOME: dir, SHELL: '/bin/bash', PATH: [identity, env.PATH].join(delimiter),
    };
    applyLoginShellPathShim(loginEnv, identity, { effectiveShell: '/bin/bash' });
    applyOncallBytedcliTraceBinEnv(loginEnv, traceBin);
    // Startup removes every wrapper but leaves the real tool available. The
    // session shim must restore trace before identity, not identity before trace.
    writeFileSync(join(dir, '.bash_profile'),
      `export PATH=${JSON.stringify(join(dir, 'fake tools') + ':/usr/bin:/bin')}\n`);
    const assignments = buildBotmuxEnvAssignments(loginEnv, { PATH: loginEnv.PATH! });
    expect(assignments).toContain(`BOTMUX_ONCALL_BYTEDCLI_TRACE_BIN=${traceBin}`);
    await expect(execute('/usr/bin/env', [...assignments, 'bash', '-lc', 'bytedcli </dev/null'], {
      cwd: dir,
      // Do not bypass the pane assignment vector with the already-complete
      // loginEnv: only HOME and the real-tool PATH arrive through this base.
      env: { HOME: dir, PATH: join(dir, 'fake tools') + ':/usr/bin:/bin' },
      timeout: 5000,
    })).rejects.toMatchObject({ code: 19, stdout: 'raw\n', stderr: 'identity-wrapper\nstderr\n' });
    expect(requests).toHaveLength(1);
    expect(JSON.parse(requests[0]!.body)).toMatchObject({
      exitCode: 19, stdout: 'raw\n', stderr: 'identity-wrapper\nstderr\n',
    });
  });
});
