#!/usr/bin/env node
/** Cross-compile-mode lifecycle smoke: real JIT↔AOT replacement, crash restart
 * and full plugin-supervisor recovery, for both env inheritance policies.
 * Usage: node scripts/smoke-bun-mixed-runtime.mjs <jit-binary> <aot-binary>
 */
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const jit = process.argv[2] && resolve(process.argv[2]);
const aot = process.argv[3] && resolve(process.argv[3]);
if (!jit || !aot || !existsSync(jit) || !existsSync(aot)) {
  console.error('usage: node scripts/smoke-bun-mixed-runtime.mjs <jit-binary> <aot-binary>');
  process.exit(2);
}
const delay = ms => new Promise(resolveDelay => setTimeout(resolveDelay, ms));
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const read = path => JSON.parse(readFileSync(path, 'utf8'));
let sequence = 0;

function serviceSource(extension) {
  if (extension === 'mjs') return `
    import { appendFileSync } from 'node:fs';
    if (!import.meta.main) throw new Error('import.meta.main is false');
    const record = () => {
      const row = { pid: process.pid, argv: process.argv.slice(2), parent: process.env.PROBE_PARENT ?? null,
        home: process.env.SYNTH_HOME_FILE_TOKEN ?? null, cwd: process.env.PROBE_CWD ?? null,
        local: process.env.PROBE_LOCAL ?? null, development: process.env.PROBE_DEVELOPMENT ?? null,
        precedence: process.env.PROBE_PRECEDENCE ?? null, expanded: process.env.DOTENV_EXPANDED ?? null, own: process.env.PROBE_OWN };
      appendFileSync(process.env.PROBE_LAUNCHES, JSON.stringify(row) + '\\n');
    };
    record();
    process.on('SIGTERM', () => process.exit(0));
    setInterval(() => {}, 1000);
  `;
  const typed = extension === 'ts' || extension === 'tsx' ? "const typed: string = 'ok';" : '';
  const staticImport = extension === 'tsx' ? "import { appendFileSync } from 'node:fs';" : '';
  const append = extension === 'tsx' ? 'appendFileSync' : "require('node:fs').appendFileSync";
  return `
    ${staticImport}
    ${typed}
    if (require.main !== module) throw new Error('CommonJS main is false');
    ${append}(process.env.PROBE_LAUNCHES, JSON.stringify({
      pid: process.pid, argv: process.argv.slice(2), parent: process.env.PROBE_PARENT ?? null,
      home: process.env.SYNTH_HOME_FILE_TOKEN ?? null, cwd: process.env.PROBE_CWD ?? null,
      local: process.env.PROBE_LOCAL ?? null, development: process.env.PROBE_DEVELOPMENT ?? null,
      precedence: process.env.PROBE_PRECEDENCE ?? null, expanded: process.env.DOTENV_EXPANDED ?? null, own: process.env.PROBE_OWN,
    }) + '\\n');
    process.on('SIGTERM', () => process.exit(0));
    setInterval(() => {}, 1000);
  `;
}

function serviceManifest(extension) {
  if (extension !== 'mjs') return `module.exports = { pm2: {
    script: './service/main.${extension}', args: ['argument with spaces'], killTimeoutMs: 200,
    envInheritance: process.env.PROBE_POLICY, env: {
      PROBE_LAUNCHES: process.env.PROBE_LAUNCHES,
      PROBE_OWN: 'synthetic-own',
      EXPECT_SYSTEM: process.env.PROBE_POLICY === 'system' ? '1' : '0',
    } } };`;
  return `export default { pm2: {
    script: './service/main.mjs', args: ['argument with spaces'], killTimeoutMs: 200,
    envInheritance: process.env.PROBE_POLICY, env: {
      PROBE_LAUNCHES: process.env.PROBE_LAUNCHES,
      PROBE_OWN: 'synthetic-own',
      EXPECT_SYSTEM: process.env.PROBE_POLICY === 'system' ? '1' : '0',
    } } };`;
}

async function scenario(from, to, policy, recovery, extension) {
  sequence += 1;
  const id = `mixed-${sequence}`;
  const root = mkdtempSync(join(tmpdir(), `botmux-mixed-${id}-`));
  const home = join(root, 'home');
  const plugin = join(root, 'plugin');
  const binary = join(root, 'botmux');
  const launches = join(root, 'launches.ndjson');
  const modulePackage = extension === 'mjs';
  mkdirSync(join(home, '.botmux'), { recursive: true });
  mkdirSync(join(plugin, 'dist', 'service'), { recursive: true });
  writeFileSync(join(home, '.botmux', 'bots.json'), '[]');
  writeFileSync(join(home, '.botmux', '.env'), 'SYNTH_HOME_FILE_TOKEN=synthetic-home\n');
  writeFileSync(join(plugin, 'package.json'), JSON.stringify({
    name: `@botmux-ai/plugin-${id}`, version: '1.0.0', keywords: ['botmux-plugin'],
    botmux: { schemaVersion: 1, id, service: { mode: 'manual' } },
  }));
  writeFileSync(join(plugin, 'dist', 'package.json'), JSON.stringify({ type: modulePackage ? 'module' : 'commonjs' }));
  writeFileSync(join(plugin, 'dist', 'service', 'index.js'), serviceManifest(extension));
  writeFileSync(join(plugin, 'dist', 'service', `main.${extension}`), serviceSource(extension));
  writeFileSync(join(plugin, 'dist', '.env'), 'PROBE_CWD=synthetic-cwd\nPROBE_PRECEDENCE=base\nDOTENV_BASE_VALUE=base\nDOTENV_EXPANDED=${DOTENV_BASE_VALUE}-expanded\n');
  writeFileSync(join(plugin, 'dist', '.env.local'), 'PROBE_LOCAL=local\nPROBE_PRECEDENCE=local\n');
  writeFileSync(join(plugin, 'dist', '.env.development'), 'PROBE_DEVELOPMENT=development\nPROBE_PRECEDENCE=development\n');
  copyFileSync(from, binary);
  chmodSync(binary, 0o755);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !key.startsWith('BOTMUX_') && !['BOTMUX', 'BOTS_CONFIG', 'SESSION_DATA_DIR', 'PM2_HOME', 'PLUGIN_PM2_HOME', 'BUN_BE_BUN'].includes(key)));
  Object.assign(env, {
    HOME: home, USERPROFILE: home, SESSION_DATA_DIR: join(home, '.botmux', 'data'),
    BOTMUX_NO_CLAIM: '1', BOTMUX_FENCED_RUN: '1',
    BOTMUX_DAEMON_IPC_BASE_PORT: String(27_000 + (process.pid % 1000) * 10 + sequence),
    PROBE_PARENT: 'synthetic-parent', PROBE_PRECEDENCE: 'parent', PROBE_LAUNCHES: launches,
    PROBE_POLICY: policy, NODE_ENV: 'development', DOTENV_BASE_VALUE: 'parent',
  });
  const statePath = join(home, '.botmux', 'plugin-supervisor', 'state.json');
  const errorPath = join(home, '.botmux', 'plugin-supervisor', 'logs', `${id}-err.log`);
  const cli = args => {
    const result = spawnSync(binary, args, { cwd: home, env, encoding: 'utf8', timeout: 40_000 });
    if (result.error || result.status !== 0) {
      throw new Error(`${args.join(' ')} failed: ${result.error?.message ?? result.stderr ?? result.stdout}`);
    }
  };
  const rows = () => existsSync(launches)
    ? readFileSync(launches, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  const state = () => existsSync(statePath) ? read(statePath) : { procs: [] };
  const pids = new Set();
  let recovered;
  try {
    cli(['plugin', 'install', plugin]);
    cli(['plugin', 'service', 'start', id]);
    const deadline = Date.now() + 20_000;
    while (rows().length < 1 && Date.now() < deadline) await delay(50);
    if (rows().length !== 1 || !alive(rows()[0].pid)) {
      throw new Error(`initial service failed: ${JSON.stringify({ rows: rows(), state: state(), error: existsSync(errorPath) ? readFileSync(errorPath, 'utf8') : '' })}`);
    }
    pids.add(rows()[0].pid);
    copyFileSync(to, `${binary}.next`);
    chmodSync(`${binary}.next`, 0o755);
    renameSync(`${binary}.next`, binary);
    if (recovery) {
      const owner = state().supervisorPid;
      pids.add(owner);
      process.kill(owner, 'SIGKILL');
      const fd = openSync(join(root, 'recovered.log'), 'a');
      recovered = spawn(binary, ['__plugin-supervisor'], { cwd: join(home, '.botmux'), env, detached: true, stdio: ['ignore', fd, fd] });
      closeSync(fd);
      recovered.unref();
      pids.add(recovered.pid);
    } else {
      process.kill(rows()[0].pid, 'SIGKILL');
    }
    const restartDeadline = Date.now() + 20_000;
    while (rows().length < 2 && Date.now() < restartDeadline) await delay(50);
    await delay(750); // any immediate crash loop would produce additional rows
    const finalRows = rows();
    if (finalRows.length !== 2 || !alive(finalRows[1].pid) || finalRows[1].pid === finalRows[0].pid) {
      throw new Error(`replacement did not produce one healthy successor: ${JSON.stringify({ rows: finalRows, state: state(), error: existsSync(errorPath) ? readFileSync(errorPath, 'utf8') : '' })}`);
    }
    pids.add(finalRows[1].pid);
    for (const row of finalRows) {
      if (row.argv.join(' ') !== 'argument with spaces') throw new Error(`service argv changed: ${JSON.stringify(row)}`);
      if (row.own !== 'synthetic-own') throw new Error('explicit service env was lost');
      if (policy === 'system') {
        for (const key of ['parent', 'home', 'cwd', 'local', 'development', 'expanded']) {
          if (row[key] !== null) throw new Error(`system ${key} leaked after replacement: ${JSON.stringify(row)}`);
        }
      } else {
        const expected = { parent: 'synthetic-parent', home: 'synthetic-home', cwd: 'synthetic-cwd', local: 'local', development: 'development', precedence: 'parent', expanded: 'parent-expanded' };
        for (const [key, value] of Object.entries(expected)) {
          if (row[key] !== value) throw new Error(`legacy ${key} mismatch: ${JSON.stringify({ row, expected: value })}`);
        }
      }
    }
    const proc = state().procs.find(item => item.name === `botmux-plugin-${id}`);
    if (proc && proc.status !== 'online') throw new Error(`successor is not online: ${JSON.stringify(proc)}`);
    cli(['plugin', 'service', 'stop', '--all']);
    return { from: from === jit ? 'jit' : 'aot', to: to === jit ? 'jit' : 'aot', policy, recovery, extension, launches: finalRows.map(row => row.pid) };
  } finally {
    try { cli(['plugin', 'service', 'stop', '--all']); } catch {}
    try { recovered?.kill('SIGTERM'); } catch {}
    for (const proc of state().procs ?? []) if (proc.pid > 1) pids.add(proc.pid);
    if (state().supervisorPid > 1) pids.add(state().supervisorPid);
    for (const row of rows()) pids.add(row.pid);
    for (const pid of pids) if (Number.isInteger(pid) && pid > 1 && pid !== process.pid && alive(pid)) {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
    rmSync(root, { recursive: true, force: true });
  }
}

const results = [];
for (const [from, to] of [[jit, aot], [aot, jit]]) {
  results.push(await scenario(from, to, 'all', false, 'cjs'));
  results.push(await scenario(from, to, 'system', false, 'tsx'));
  results.push(await scenario(from, to, 'all', true, 'mjs'));
  results.push(await scenario(from, to, 'system', true, 'cjs'));
}
console.log(JSON.stringify({ ok: true, results }, null, 2));
