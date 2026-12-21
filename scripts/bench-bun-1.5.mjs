#!/usr/bin/env node
/** Reproducible Bun 1.5 upgrade benchmarks. Linux-only for /proc RSS/CPU data.
 * Run through `bun scripts/fenced-run.ts -- node scripts/bench-bun-1.5.mjs …`.
 * No command touches the live Botmux HOME, ports, tmux socket or daemon.
 */
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, totalmem, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { connect, createServer } from 'node:net';

const argv = process.argv.slice(2);
const mode = argv.shift();
const output = valueOf('--output') ?? 'artifacts/bun-1.5-benchmark.json';
const iterations = Number(valueOf('--iterations') ?? (mode === 'resources' ? 3 : mode === 'measure' ? 7 : 25));
const warmup = Number(valueOf('--warmup') ?? (mode === 'measure' ? 2 : 3));
const seconds = Number(valueOf('--seconds') ?? 15);
const timeoutMs = Number(valueOf('--timeout-ms') ?? 600_000);
const clockTicks = Number(spawnSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).stdout?.trim()) || 100;
const allocatedPorts = new Set();

function valueOf(name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}
function positional() {
  const out = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith('--')) { i += 1; continue; }
    out.push(argv[i]);
  }
  return out;
}
function binaries() {
  return positional().map(value => {
    const split = value.indexOf('=');
    if (split <= 0) throw new Error('binaries must be label=/absolute/or/repo-relative/path');
    return { label: value.slice(0, split), path: resolve(value.slice(split + 1)) };
  });
}
function environment() {
  return {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    kernel: spawnSync('uname', ['-r'], { encoding: 'utf8' }).stdout.trim(),
    libc: spawnSync('getconf', ['GNU_LIBC_VERSION'], { encoding: 'utf8' }).stdout?.trim() ?? 'musl',
    cpu: cpus()[0]?.model,
    cores: cpus().length,
    totalMemoryBytes: totalmem(),
    clockTicks,
    recordedAt: new Date().toISOString(),
  };
}
function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const quantile = q => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))];
  return {
    count: values.length,
    min: sorted[0], p50: quantile(0.5), p95: quantile(0.95), max: sorted.at(-1),
    mean: values.reduce((a, b) => a + b, 0) / values.length,
  };
}
function writeResult(kind, data) {
  mkdirSync(dirname(resolve(output)), { recursive: true });
  const result = { schemaVersion: 1, kind, environment: environment(), ...data };
  writeFileSync(resolve(output), `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result, null, 2));
}
function safeEnv(home, extra = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    (!key.startsWith('BOTMUX_') || key === 'BOTMUX_FENCED_RUN' || key.startsWith('BOTMUX_TMUX_FENCE_')
      || key === 'BOTMUX_HC_FENCE_LOG' || key === 'BOTMUX_SYSTEMD_FENCE_LOG')
    && !['BOTMUX', 'BOTS_CONFIG', 'SESSION_DATA_DIR', 'PM2_HOME', 'PLUGIN_PM2_HOME', 'BUN_BE_BUN', 'BUN_OPTIONS', 'NODE_OPTIONS'].includes(key)));
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    SESSION_DATA_DIR: join(home, '.botmux', 'data'),
    BOTMUX_NO_CLAIM: '1',
    ...extra,
  };
}
function scratch(label) {
  const home = mkdtempSync(join(tmpdir(), `botmux-bun-bench-${label}-`));
  mkdirSync(join(home, '.botmux'), { recursive: true });
  return home;
}
function delay(ms) { return new Promise(resolveDelay => setTimeout(resolveDelay, ms)); }
async function freePort() {
  for (;;) {
    const port = await new Promise((resolvePort, rejectPort) => {
      const server = createServer();
      server.once('error', rejectPort);
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        const value = typeof address === 'object' && address ? address.port : undefined;
        server.close(error => error ? rejectPort(error) : resolvePort(value));
      });
    });
    // The listener is closed before the benchmark child binds. Keep this
    // process's own allocations distinct instead of asking for a fixed block
    // that another runner may already occupy.
    if (Number.isInteger(port) && !allocatedPorts.has(port)) {
      allocatedPorts.add(port);
      return port;
    }
  }
}
function childrenOf(pid) {
  try { return readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim().split(/\s+/).filter(Boolean).map(Number); }
  catch { return []; }
}
function treePids(root) {
  const out = [];
  const queue = [root];
  const seen = new Set();
  while (queue.length) {
    const pid = queue.shift();
    if (seen.has(pid)) continue;
    seen.add(pid);
    try { readFileSync(`/proc/${pid}/stat`, 'utf8'); } catch { continue; }
    out.push(pid);
    queue.push(...childrenOf(pid));
  }
  return out;
}
function processSnapshot(root) {
  let rssBytes = 0;
  let maxProcessHwmBytes = 0;
  let cpuTicks = 0;
  const processes = [];
  for (const pid of treePids(root)) {
    try {
      const status = readFileSync(`/proc/${pid}/status`, 'utf8');
      const rss = Number(/^VmRSS:\s+(\d+) kB/m.exec(status)?.[1] ?? 0) * 1024;
      const hwm = Number(/^VmHWM:\s+(\d+) kB/m.exec(status)?.[1] ?? 0) * 1024;
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(/\s+/);
      const ticks = Number(fields[11]) + Number(fields[12]);
      const name = /^Name:\s+(.+)$/m.exec(status)?.[1] ?? String(pid);
      rssBytes += rss;
      maxProcessHwmBytes = Math.max(maxProcessHwmBytes, hwm);
      cpuTicks += ticks;
      processes.push({ pid, name, rssBytes: rss, hwmBytes: hwm });
    } catch { /* process exited between discovery and read */ }
  }
  return { rssBytes, maxProcessHwmBytes, cpuTicks, processes };
}
async function sampleProcess(root, durationSeconds) {
  const started = performance.now();
  const first = processSnapshot(root);
  const rss = [];
  let maxProcessHwmBytes = first.maxProcessHwmBytes;
  let last = first;
  while (performance.now() - started < durationSeconds * 1000) {
    rss.push(last.rssBytes);
    await delay(100);
    last = processSnapshot(root);
    maxProcessHwmBytes = Math.max(maxProcessHwmBytes, last.maxProcessHwmBytes);
  }
  rss.push(last.rssBytes);
  const elapsedSeconds = (performance.now() - started) / 1000;
  return {
    durationSeconds: elapsedSeconds,
    rssBytes: summarize(rss),
    maxProcessHwmBytes,
    idleCpuPercent: ((last.cpuTicks - first.cpuTicks) / clockTicks) / elapsedSeconds * 100,
    finalProcesses: last.processes,
  };
}
async function stopProcess(child, home) {
  if (child.exitCode === null && child.signalCode === null) {
    const closed = new Promise(resolveClose => child.once('close', resolveClose));
    try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch {} }
    if (await Promise.race([closed.then(() => true), delay(4000).then(() => false)]) !== true) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
      await Promise.race([closed, delay(2000)]);
    }
  }
  if (home) rmSync(home, { recursive: true, force: true });
}
function logsOf(child) {
  const chunks = [];
  child.stdout?.on('data', chunk => chunks.push(chunk.toString()));
  child.stderr?.on('data', chunk => chunks.push(chunk.toString()));
  return () => chunks.join('').slice(-8000);
}
async function waitFor(check, description, child, logs, budgetMs = 60_000) {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`${description}: child exited (${child.exitCode ?? child.signalCode})\n${logs()}`);
    }
    if (await check()) return;
    if (Date.now() >= deadline) throw new Error(`${description}: timeout\n${logs()}`);
    await delay(100);
  }
}
async function waitTcp(port, child, logs) {
  await waitFor(() => new Promise(resolveCheck => {
    const socket = connect({ host: '127.0.0.1', port });
    const finish = value => { socket.destroy(); resolveCheck(value); };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    setTimeout(() => finish(false), 500).unref();
  }), `TCP ${port} readiness`, child, logs);
}
async function startDaemon(binary) {
  const home = scratch('daemon');
  const bots = join(home, '.botmux', 'bots.json');
  writeFileSync(bots, JSON.stringify([{ larkAppId: 'cli_bun_benchmark', apiOnly: true, cliId: 'claude-code', workingDir: home }]));
  const port = await freePort();
  const child = spawn(binary.path, ['__daemon'], {
    cwd: home, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: safeEnv(home, { BOTS_CONFIG: bots, BOTMUX_BOT_INDEX: '0', BOTMUX_DAEMON_IPC_BASE_PORT: String(port) }),
  });
  const logs = logsOf(child);
  return { child, home, ready: waitTcp(port, child, logs), logs };
}
async function startFleet(binary) {
  const home = scratch('fleet');
  writeFileSync(join(home, '.botmux', 'bots.json'), '[]');
  const ports = { ipc: await freePort(), proxy: await freePort(), dashboard: await freePort() };
  const child = spawn(binary.path, ['__supervisor'], {
    cwd: home, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: safeEnv(home, {
      BOTMUX_TOPIC_SEARCH: '1', BOTMUX_DAEMON_IPC_BASE_PORT: String(ports.ipc),
      BOTMUX_WEB_PROXY_BASE_PORT: String(ports.proxy), BOTMUX_DASHBOARD_PORT: String(ports.dashboard),
    }),
  });
  const logs = logsOf(child);
  const ready = waitFor(async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${ports.dashboard}/`, { signal: AbortSignal.timeout(500) });
      return response.status > 0;
    } catch { return false; }
  }, 'dashboard readiness', child, logs);
  return { child, home, ready, logs };
}
function startWorker(binary, active) {
  const home = scratch('worker');
  const fakeCli = join(home, 'fake-cli');
  writeFileSync(fakeCli, '#!/bin/sh\nstty -echo 2>/dev/null\nexec sleep 300\n');
  chmodSync(fakeCli, 0o755);
  const sessionId = `bunbench${process.pid}${active ? 'active' : 'idle'}`;
  const child = spawn(binary.path, ['__worker'], {
    cwd: home, detached: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: safeEnv(home, { BOTMUX_SESSION_ID: sessionId, LARK_APP_ID: 'cli_bun_benchmark', LARK_APP_SECRET: '' }),
  });
  const logs = logsOf(child);
  const messages = [];
  child.on('message', message => messages.push(message));
  child.send({
    type: 'init', sessionId, chatId: 'oc_bun_benchmark', rootMessageId: 'om_bun_benchmark',
    workingDir: home, cliId: 'dsh-tui', cliPathOverride: fakeCli, backendType: 'pty',
    prompt: '', turnId: 'bun-benchmark-init', larkAppId: 'cli_bun_benchmark', larkAppSecret: '',
  });
  const ready = (async () => {
    await waitFor(() => messages.some(message => message?.type === 'ready'), 'worker ready', child, logs);
    child.send({ type: 'session_ready', source: 'startup' });
    if (active) {
      await delay(500);
      child.send({ type: 'message', content: 'Bun benchmark active turn', turnId: 'bun-benchmark-active' });
      await waitFor(() => messages.some(message => message?.type === 'managed_turn_origin'
        && message.turnId === 'bun-benchmark-active'), 'active worker turn', child, logs);
    }
  })();
  return { child, home, ready, logs };
}
async function resourceSample(binary, component, active = false) {
  const started = await (component === 'daemon' ? startDaemon(binary)
    : component === 'fleet' ? startFleet(binary) : startWorker(binary, active));
  try {
    await started.ready;
    await delay(1000);
    return await sampleProcess(started.child.pid, seconds);
  } finally {
    await stopProcess(started.child, started.home);
  }
}
async function runResources() {
  const runs = [];
  for (const binary of binaries()) {
    for (let repeat = 0; repeat < iterations; repeat += 1) {
      for (const [component, active] of [['daemon', false], ['fleet', false], ['worker-idle', false], ['worker-active', true]]) {
        console.error(`[bench] ${binary.label} ${component} ${repeat + 1}/${iterations}`);
        const kind = component.startsWith('worker') ? 'worker' : component;
        const result = await resourceSample(binary, kind, active);
        runs.push({ binary: binary.label, component, repeat: repeat + 1, ...result });
      }
    }
  }
  const summary = [];
  for (const binary of binaries()) {
    for (const component of ['daemon', 'fleet', 'worker-idle', 'worker-active']) {
      const selected = runs.filter(run => run.binary === binary.label && run.component === component);
      summary.push({
        binary: binary.label, component,
        rssP50Bytes: summarize(selected.map(run => run.rssBytes.p50)),
        maxProcessHwmBytes: summarize(selected.map(run => run.maxProcessHwmBytes)),
        idleCpuPercent: summarize(selected.map(run => run.idleCpuPercent)),
      });
    }
  }
  writeResult('resources', { options: { seconds, iterations }, runs, summary });
}
async function measuredCommand(command, args) {
  const started = performance.now();
  const child = spawn(command, args, { detached: true, stdio: 'ignore', env: process.env });
  let maxTreeRssBytes = 0;
  let maxProcessHwmBytes = 0;
  const timer = setInterval(() => {
    const snapshot = processSnapshot(child.pid);
    maxTreeRssBytes = Math.max(maxTreeRssBytes, snapshot.rssBytes);
    maxProcessHwmBytes = Math.max(maxProcessHwmBytes, snapshot.maxProcessHwmBytes);
  }, 5);
  const result = await new Promise((resolveRun, rejectRun) => {
    const timerTimeout = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      rejectRun(new Error(`command timed out: ${command}`));
    }, timeoutMs);
    child.once('error', rejectRun);
    child.once('close', (code, signal) => {
      clearTimeout(timerTimeout);
      if (code === 0) resolveRun(); else rejectRun(new Error(`${command} exited ${code ?? signal}`));
    });
  }).finally(() => clearInterval(timer));
  const snapshot = processSnapshot(child.pid);
  maxTreeRssBytes = Math.max(maxTreeRssBytes, snapshot.rssBytes);
  maxProcessHwmBytes = Math.max(maxProcessHwmBytes, snapshot.maxProcessHwmBytes);
  return { wallMs: performance.now() - started, maxTreeRssBytes, maxProcessHwmBytes, result };
}
async function runMeasure() {
  const separator = argv.indexOf('--');
  if (separator < 0 || separator === argv.length - 1) throw new Error('measure requires -- <command> [args…]');
  const command = argv[separator + 1];
  const args = argv.slice(separator + 2);
  const runs = [];
  for (let i = 0; i < warmup + iterations; i += 1) {
    const result = await measuredCommand(command, args);
    if (i >= warmup) runs.push({ iteration: i - warmup + 1, ...result });
    console.error(`[bench] ${command} ${i + 1}/${warmup + iterations}: ${result.wallMs.toFixed(1)}ms`);
  }
  writeResult('command', {
    command, args, options: { warmup, iterations }, runs,
    summary: {
      wallMs: summarize(runs.map(run => run.wallMs)),
      maxTreeRssBytes: summarize(runs.map(run => run.maxTreeRssBytes)),
      maxProcessHwmBytes: summarize(runs.map(run => run.maxProcessHwmBytes)),
    },
  });
}
async function runStartup() {
  const home = scratch('startup');
  const rows = [];
  try {
    const variants = binaries();
    for (let i = 0; i < warmup + iterations; i += 1) {
      for (let offset = 0; offset < variants.length; offset += 1) {
        const binary = variants[(i + offset) % variants.length];
        for (const argument of ['--version', '--help']) {
          const started = performance.now();
          const result = spawnSync(binary.path, [argument], {
            cwd: home, env: safeEnv(home), stdio: 'ignore', timeout: 30_000,
          });
          const wallMs = performance.now() - started;
          if (result.error || result.status !== 0) throw new Error(`${binary.label} ${argument}: ${result.error?.message ?? result.status}`);
          if (i >= warmup) rows.push({ binary: binary.label, argument, iteration: i - warmup + 1, wallMs });
        }
      }
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
  const summary = [];
  for (const binary of binaries()) {
    for (const argument of ['--version', '--help']) {
      summary.push({ binary: binary.label, argument, wallMs: summarize(rows.filter(row => row.binary === binary.label && row.argument === argument).map(row => row.wallMs)) });
    }
  }
  writeResult('startup', { note: 'new process with a warm OS page cache; not a cold-disk measurement', options: { warmup, iterations }, runs: rows, summary });
}

if (mode === 'startup') await runStartup();
else if (mode === 'resources') await runResources();
else if (mode === 'measure') await runMeasure();
else {
  console.error('usage:');
  console.error('  startup [--iterations 25 --warmup 3 --output file] label=binary…');
  console.error('  resources [--iterations 3 --seconds 15 --output file] label=binary…');
  console.error('  measure [--iterations 7 --warmup 2 --output file] -- command args…');
  process.exitCode = 2;
}
