#!/usr/bin/env bun
/**
 * Verify bytedcli supervision in the real botmux AOT executable. First check the
 * hidden entry and control fd; then use the same ELF's __bytedcli-auth-smoke to
 * check runBytedcliInHome normal output and timeout process-group cleanup.
 * No real account, fleet, HOME or provider is touched.
 *
 * Usage: bun scripts/smoke-bun-bytedcli-supervisor.mjs <botmux-binary>
 */
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const binary = process.argv[2] && resolve(process.argv[2]);
if (!binary || !existsSync(binary)) throw new Error('usage: bun scripts/smoke-bun-bytedcli-supervisor.mjs <botmux-binary>');
const root = mkdtempSync(join(tmpdir(), 'botmux-bytedcli-supervisor-smoke-'));
const bin = join(root, 'bin');
mkdirSync(bin, { recursive: true });
const stub = join(bin, 'bytedcli');
writeFileSync(stub, `#!/bin/sh
if [ "$SMOKE_MODE" = timeout ]; then
  (trap '' TERM HUP; exec sleep 600) & echo $! > "$STUB_DIR/helper.pid"
  exit 0
fi
case "$1 $2" in
  "auth status") printf '%s\\n' '{"status":"success","data":{"authenticated":false}}' ;;
esac
`);
chmodSync(stub, 0o755);
const env = { ...process.env, HOME: root, STUB_DIR: root, PATH: `${bin}:${process.env.PATH}` };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function mainEntry() {
  const child = spawn(binary, ['__bytedcli-process-supervisor', 'bytedcli', 'auth', 'status'], {
    env, stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'], detached: true,
  });
  let stdout = '', stderr = '', control = '';
  child.stdout.on('data', d => { stdout += String(d); });
  child.stderr.on('data', d => { stderr += String(d); });
  child.stdio[3].on('data', d => { control += String(d); });
  const closed = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`main supervisor entry did not exit: ${JSON.stringify({ stdout, stderr, control })}`)), 10_000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => { clearTimeout(timer); resolve(code); });
  });
  // Match the parent: release only after the real CLI's exit report arrives.
  let attempts = 0;
  while (!control.includes('"code":') && attempts++ < 100) await delay(10);
  child.stdio[4].end();
  const code = await closed;
  if (code !== 0 || !stdout.includes('"authenticated":false') || !control.includes('"code":0')) {
    throw new Error(`main hidden entry failed: ${JSON.stringify({ code, stdout, stderr, control })}`);
  }
  if (/Usage:|botmux --help|Commands:/i.test(stdout + stderr + control) || (stdout === '' && control === '')) {
    throw new Error(`main hidden entry returned help/empty success: ${JSON.stringify({ code, stdout, stderr, control })}`);
  }
  console.log('smoke: ✅ AOT hidden supervisor entry returns real CLI output and exit report');
}

async function driver(mode) {
  const child = spawn(binary, ['__bytedcli-auth-smoke', root], { env: { ...env, SMOKE_MODE: mode }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', d => { stdout += String(d); });
  child.stderr.on('data', d => { stderr += String(d); });
  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`driver ${mode} did not finish: ${JSON.stringify({ stdout, stderr })}`)), mode === 'timeout' ? 45_000 : 15_000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => { clearTimeout(timer); resolve(code); });
  });
  return { code, stdout, stderr };
}

function alive(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return !stat.startsWith('Z');
  } catch { return false; }
}

try {
  await mainEntry();
  const normal = await driver('normal');
  const parsedNormal = JSON.parse(normal.stdout);
  if (normal.code !== 0 || parsedNormal.ok !== true || !parsedNormal.stdout.includes('"authenticated":false')) {
    throw new Error(`AOT normal call failed: ${JSON.stringify(normal)}`);
  }
  console.log('smoke: ✅ AOT runBytedcliInHome returns provider stdout without a help fallback');

  const timeout = await driver('timeout');
  const parsedTimeout = JSON.parse(timeout.stdout);
  if (timeout.code !== 0 || parsedTimeout.ok !== false || !parsedTimeout.stderr.includes('[bytedcli-auth] timed out')) {
    throw new Error(`AOT timeout did not fire correctly: ${JSON.stringify(timeout)}`);
  }
  const helperPid = Number(readFileSync(join(root, 'helper.pid'), 'utf8'));
  for (let i = 0; i < 100 && alive(helperPid); i++) await delay(50);
  if (alive(helperPid)) throw new Error(`helper survived AOT timeout: ${helperPid}`);
  console.log('smoke: ✅ AOT timeout kills the process group after the real CLI has already exited');
} finally {
  try {
    const helperPid = Number(readFileSync(join(root, 'helper.pid'), 'utf8'));
    if (alive(helperPid)) process.kill(helperPid, 'SIGKILL');
  } catch { /* absent */ }
  rmSync(root, { recursive: true, force: true });
}
