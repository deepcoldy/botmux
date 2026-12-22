import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PROBE = '\x1b]7501;?\x07';
const PROBE_REPLY = '\x1b]7501;?\x1b\\';
const DA1 = '\x1b[c';
const DA1_REPLY = '\x1b[?1;2c';
const STD_ERR = 'relay fixture stderr restored';
const READY = 'relay fixture received both replies';
const FINISH = 'finish relay fixture';
const PAYLOAD_ARG = 'relay fixture arguments with spaces and 雪';

function runPayload() {
  assert.equal(process.argv[3], PAYLOAD_ARG);
  assert.ok(process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY, 'payload lost its TTY');
  process.stdin.setRawMode(true);
  let received = '';
  let ready = false;
  process.stdin.on('data', (data) => {
    received += data.toString('latin1');
    const da1 = received.indexOf(DA1_REPLY);
    if (!ready && da1 !== -1) {
      const probe = received.indexOf(PROBE_REPLY);
      assert.ok(probe !== -1 && probe < da1, 'program-status reply must precede DA1');
      ready = true;
      writeSync(2, STD_ERR + '\n');
      writeSync(1, READY + '\n');
    }
    if (ready && received.endsWith(FINISH)) {
      process.stdin.pause();
      process.exitCode = 23;
    }
  });
  writeSync(1, PROBE + DA1);
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function runSmoke(binary, imageDigest) {
  assert.equal(process.platform, 'linux', 'the native relay smoke requires Linux');
  assert.equal(process.env.BOTMUX_FENCED_RUN, '1', 'use scripts/fenced-run.ts to launch the smoke');
  assert.ok(binary && /^[a-f0-9]{64}$/.test(imageDigest ?? ''), 'expected a compiled binary and helper SHA-256');
  const { spawn } = await import('../src/utils/pty.ts');
  const { NATIVE_RELAY_ARGV0, nativeRelayArgv } = await import('../dist/core/program-status-relay-launch.js');
  const root = mkdtempSync(join(tmpdir(), 'botmux-native-relay-smoke-'));
  const plan = JSON.stringify({
    bin: process.execPath,
    args: [fileURLToPath(import.meta.url), '--fixture', PAYLOAD_ARG],
  });
  const planDigest = sha256(plan);
  let pane;
  let exited = false;
  let timer;
  try {
    const planPath = join(mkdtempSync(join(root, 'botmux-psr-')), 'plan.json');
    writeFileSync(planPath, plan, { mode: 0o600 });
    pane = spawn(resolve(binary), ['__program-status-relay', planDigest, planPath], {
      name: 'xterm-256color', cols: 80, rows: 24, cwd: root, env: process.env,
    });
    let terminalOutput = '';
    let answeredDa1 = false;
    let provedImage = false;
    const status = await new Promise((settle, reject) => {
      timer = setTimeout(() => reject(new Error('native relay timed out: ' + JSON.stringify(terminalOutput))), 12_000);
      pane.onExit((event) => {
        exited = true;
        settle(event);
      });
      pane.onData((chunk) => {
        terminalOutput += chunk;
        try {
          if (!answeredDa1 && terminalOutput.includes(DA1)) {
            answeredDa1 = true;
            pane.write(DA1_REPLY);
          }
          if (!provedImage && terminalOutput.includes(READY)) {
            assert.ok(answeredDa1 && terminalOutput.includes(STD_ERR), 'terminal did not receive payload stderr');
            assert.ok(!terminalOutput.includes(PROBE), 'program-status probe escaped to the outer TTY');
            assert.ok(!existsSync(planPath), 'the relay did not consume its launch plan');
            const proc = '/proc/' + pane.pid;
            assert.equal(readlinkSync(proc + '/exe'), '/memfd:' + NATIVE_RELAY_ARGV0 + ' (deleted)', 'native image was not mapped');
            assert.equal(sha256(readFileSync(proc + '/exe')), imageDigest, 'mapped helper SHA-256 differs from build');
            const cmdline = readFileSync(proc + '/cmdline', 'utf8');
            const argv = nativeRelayArgv(planDigest, planPath);
            assert.ok(argv && cmdline === argv.join('\0') + '\0', 'unexpected native relay argv');
            provedImage = true;
            pane.write(FINISH);
          }
        } catch (error) {
          reject(error);
        }
      });
    });
    assert.ok(provedImage, 'relay exited before mapping and PTY proof: ' + JSON.stringify(terminalOutput));
    assert.equal(status.exitCode, 23, 'relay did not propagate the payload exit code');
    assert.ok(!status.signal, 'relay was terminated by a signal');
    console.log('Native relay OK: mapped helper SHA-256 ' + imageDigest + ', ordered PTY replies, stderr, exit 23');
  } finally {
    clearTimeout(timer);
    if (pane && !exited) pane.kill();
    rmSync(root, { force: true, recursive: true });
  }
}

if (process.argv[2] === '--fixture') runPayload();
else await runSmoke(process.argv[2], process.argv[3]);
