import { randomUUID } from 'node:crypto';
import { execFileSync, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fakeLarkHelpScript } from './helpers/lark-tool-help.js';
import { spawnNodeTsScript } from './helpers/ts-runner.js';
import { killProcessTree } from './helpers/process-tree.js';
import { privateTmuxEnv } from './helpers/private-tmux-env.js';
import { waitForWorkerMessage } from './helpers/worker-ipc-waiter.js';
import { probeTmuxFunctional } from '../src/setup/ensure-tmux.js';
import { preferredManagedTmuxSocket, tmuxSocketArgs } from '../src/adapters/backend/tmux-socket.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';

const tmuxAvailable = probeTmuxFunctional().ok;
const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
type EntryKind = 'direct' | 'name-sensitive' | 'relative-chain' | 'sibling-resource';

describe('Codex launch entries through real worker IPC', () => {
  it.skipIf(!tmuxAvailable)(
    'RPC preserves the named entry and invokes managed and ordinary tools before the viewer starts',
    () => launch('name-sensitive', 'tmux', true), 90_000,
  );
  it.skipIf(!tmuxAvailable)(
    'RPC anchors a relative cliPathOverride to the worker cwd (no session-cwd drift)',
    () => launch('name-sensitive', 'tmux', true, true), 90_000,
  );
  for (const backendType of ['pty', 'tmux'] as const) {
    for (const kind of ['direct', 'name-sensitive', 'relative-chain', 'sibling-resource'] as const) {
      it.skipIf(backendType === 'tmux' && !tmuxAvailable)(
        `${backendType} preserves the ${kind} entry, arguments and environment`,
        () => launch(kind, backendType), 90_000,
      );
    }
  }
});

async function launch(kind: EntryKind, backendType: 'pty' | 'tmux', rpc = false, relativeEntry = false): Promise<void> {
  // Short private socket path, isolated HOME/data, no live daemon or model calls.
  // The relative-entry regression roots the fixture under the worker cwd (repo
  // root) so a relative cliPathOverride is anchored exactly like production.
  const root = realpathSync(relativeEntry
    ? mkdtempSync(join(resolve('.'), '.pr4544-rpc-'))
    : mkdtempSync('/tmp/bmx-entry-'));
  if (relativeEntry) {
    // The fixture lives inside the ESM repo tree ("type": "module"); force
    // CommonJS so the extensionless Node tool dispatchers (which use require)
    // load as they do under /tmp, where no ancestor package.json applies.
    writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'commonjs' }));
  }
  const sessionId = randomUUID();
  const dataDir = join(root, 'data');
  const binDir = join(root, 'bin with spaces');
  const targetDir = join(root, 'implementation');
  for (const dir of [dataDir, binDir, targetDir]) mkdirSync(dir);
  mkdirSync(join(root, '.botmux'), { mode: 0o700 });
  writeFileSync(join(root, '.zshrc'), '# isolated worker fixture\n');
  const observation = join(root, 'observed.json');
  const pidFile = join(root, 'cli.pid');
  const cli = join(binDir, 'codex');
  const cliOverride = relativeEntry ? relative(resolve('.'), cli) : cli;
  const target = kind === 'direct' ? cli : join(targetDir, 'dispatcher');
  const recorder = join(root, 'record.cjs');
  const rpcThread = join(root, 'rpc-thread.json');
  const tools = join(root, 'tools'); mkdirSync(tools);
  const toolDispatcher = join(tools, 'dispatcher');
  writeFileSync(toolDispatcher, '#!/usr/bin/env node\n'
    + 'const tool = require("node:path").basename(process.argv[1]);\n'
    + 'if (tool === "mos") { console.log("mos-fixture"); process.exit(0); }\n'
    + 'if (tool !== "lark-cli") process.exit(126);\n'
    + fakeLarkHelpScript() + 'process.stdout.write(process.env.LARKSUITE_CLI_APP_ID);\n', { mode: 0o755 });
  for (const name of ['lark-cli', 'mos']) symlinkSync('dispatcher', join(tools, name));
  writeFileSync(recorder, `
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
const {spawnSync} = require('node:child_process');
const tools = Object.fromEntries(['lark-cli', 'mos'].map(name => {
  const r = spawnSync(name, ['--version'], { encoding: 'utf8' });
  return [name, { status: r.status, out: r.stdout, err: r.stderr }];
}));
fs.writeFileSync(${JSON.stringify(observation)}, JSON.stringify({
  entry: process.env.FIXTURE_ENTRY, resource: process.env.FIXTURE_RESOURCE,
  forwarded: process.env.FIXTURE_FORWARDED, cwd: process.cwd(), argv: process.argv.slice(2), tools
}));
if (process.argv.includes('app-server')) {
  import(${JSON.stringify(resolve('test/fixtures/fake-codex-rpc-server.mjs'))});
} else {
process.stdin.resume();
process.stdout.write('› Ask Codex to do anything\\r\\n  custom-model · /tmp\\r\\n');
setInterval(() => {}, 1000);
}
`);
  // $0 matters to both multicall dispatchers and wrappers loading adjacent files.
  // No Volta-specific path/name check: the fixture models their observable contract.
  writeFileSync(target, `#!/bin/sh
[ "$1" = '--version' ] && { echo 'codex-cli 0.172.0'; exit 0; }
${kind === 'name-sensitive' || kind === 'relative-chain' ? '[ "${0##*/}" = codex ] || exit 126' : ''}
${kind === 'sibling-resource' ? '. "${0%/*}/entry.conf" || exit 126' : ''}
export FIXTURE_ENTRY="$0"
exec node ${quote(recorder)} "$@"
`, { mode: 0o755 });
  chmodSync(target, 0o755);
  if (kind === 'relative-chain') {
    const middle = join(root, 'intermediate');
    symlinkSync(relative(dirname(middle), target), middle);
    symlinkSync(relative(binDir, middle), cli);
  } else if (kind !== 'direct') {
    symlinkSync(target, cli);
  }
  if (kind === 'sibling-resource') writeFileSync(join(binDir, 'entry.conf'), 'export FIXTURE_RESOURCE=from-entry-directory\n');
  const bootstrap = join(root, 'bootstrap.ts');
  writeFileSync(bootstrap, `
(async () => {
await import(${JSON.stringify(resolve('src/worker-ipc-preload.ts'))});
await import(${JSON.stringify(resolve('src/worker.ts'))});
process.send?.({ type: 'worker_ipc_ready' });
})().catch(error => { console.error(error); process.exitCode = 1; });
`);
  const env = privateTmuxEnv(root, {
    HOME: root, CODEX_HOME: join(root, '.codex'), SESSION_DATA_DIR: dataDir,
    BOTMUX_SESSION_ID: sessionId, LARK_APP_ID: 'cli_test', LARK_APP_SECRET: 'fixture-only',
  });
  const logs: string[] = [];
  const messages: WorkerToDaemon[] = [];
  let child: ChildProcess | undefined;
  try {
    child = spawnNodeTsScript(bootstrap, [], { cwd: resolve('.'), env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    child.on('message', raw => messages.push(raw as WorkerToDaemon));
    child.stdout?.on('data', b => logs.push(b.toString()));
    child.stderr?.on('data', b => logs.push(b.toString()));
    await waitForWorkerMessage(child, messages, 'worker_ipc_ready', logs, 60_000);
    child.send({
      type: 'init', sessionId, chatId: 'oc_fixture', rootMessageId: 'om_fixture',
      workingDir: dataDir, cliId: 'codex', cliPathOverride: cliOverride, backendType, prompt: rpc ? 'fixture prompt' : '',
      ...(rpc ? { codexRpcInput: true, cliRuntime: { id: 'fixture', displayName: 'Fixture', source: 'configured', executable: cliOverride, update: { provider: 'none' } } } : {}),
      model: 'fixture-model', env: { FIXTURE_FORWARDED: 'value with spaces', PATH: `${tools}:${process.env.PATH}`, FAKE_THREAD_CONFIG_FILE: rpcThread },
      larkAppId: 'cli_test', larkAppSecret: 'fixture-only',
    } satisfies DaemonToWorker);
    const deadline = Date.now() + 20_000;
    let actual: { entry: string; resource?: string; forwarded: string; cwd: string; argv: string[]; tools: Record<string, {status: number; out: string; err: string}> } | undefined;
    while (!actual) {
      try { actual = JSON.parse(readFileSync(observation, 'utf8')); } catch { /* creation precedes the completed write */ }
      if (actual) break;
      if (Date.now() >= deadline || child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`CLI did not reach its entry recorder (${kind}/${backendType})\n${logs.join('')}`);
      }
      await new Promise(r => setTimeout(r, 25));
    }
    expect(actual.entry).toBe(cli);
    expect(actual.forwarded).toBe('value with spaces');
    expect(actual.cwd).toBe(dataDir);
    expect(actual.tools['lark-cli'].status, actual.tools['lark-cli'].err).toBe(0);
    expect(actual.tools['lark-cli'].out).toBe('cli_test');
    expect(actual.tools.mos.status, actual.tools.mos.err).toBe(0);
    expect(actual.tools.mos.out.trim()).toBe('mos-fixture');
    if (rpc) {
      expect(actual.argv).toContain('app-server');
      const until = Date.now() + 15000;
      while (child.exitCode === null && Date.now() < until) {
        try { if (JSON.parse(readFileSync(rpcThread, 'utf8')).config?.model === 'fixture-model') break; } catch { /* not published yet */ }
        await new Promise(r => setTimeout(r, 25));
      }
      expect(existsSync(rpcThread), logs.join('')).toBe(true);
      expect(JSON.parse(readFileSync(rpcThread, 'utf8')).config?.model).toBe('fixture-model');
    } else {
      expect(actual.argv[actual.argv.indexOf('--model') + 1]).toBe('fixture-model');
      expect(actual.argv).toContain('--no-alt-screen');
    }
    if (kind === 'sibling-resource') expect(actual.resource).toBe('from-entry-directory');
  } finally {
    if (child) await killProcessTree(child);
    if (existsSync(pidFile)) {
      try { process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL'); } catch { /* exited */ }
    }
    if (backendType === 'tmux') {
      for (const socket of new Set([undefined, preferredManagedTmuxSocket(env)])) {
        try { execFileSync('tmux', [...tmuxSocketArgs(socket), 'kill-server'], { env, stdio: 'ignore' }); } catch { /* exited */ }
      }
    }
    rmSync(root, { recursive: true, force: true });
  }
}
