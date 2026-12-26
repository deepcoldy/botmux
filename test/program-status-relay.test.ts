/**
 * OSC 7501 handshake under the tmux backend.
 *
 * Claude Code sends `ESC]7501;? BEL` followed by DA1 (`CSI c`) as a sentinel and
 * disables program status if the DA1 answer wins. tmux answers DA1 itself while
 * parsing pane output, so a worker reply routed pipe-pane → send-keys always
 * loses. The in-pane relay answers the probe before forwarding the DA1 query.
 * The tmux test below checks that ordering against a real tmux server.
 */
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PROGRAM_STATUS_PROBE_REPLY,
  ProgramStatusProbeRelay,
  writeProbeReplyOrdered,
  type ProbeRelayAction,
} from '../src/utils/program-status-probe-relay.js';
import {
  consumeProgramStatusRelayPlan,
  relayChildLaunch,
  isProgramStatusRelayArgv,
  programStatusRelayLaunch,
} from '../src/core/program-status-relay-launch.js';
import { cliIdFromCommArgv } from '../src/core/session-discovery.js';
import { buildBotWorkerEnv } from '../src/core/env-policy.js';
import { resolveBunExecutable, resolveNodeExecutable } from './helpers/ts-runner.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sha256 = (raw: string) => createHash('sha256').update(raw, 'utf8').digest('hex');
/** Write a relay plan the way the worker does: file + the digest that authenticates it. */
function writeRelayPlan(planPath: string, plan: { bin: string; args: string[] }): string {
  const raw = JSON.stringify(plan);
  writeFileSync(planPath, raw);
  return sha256(raw);
}
const D = 'a'.repeat(64);
const PROBE_BEL = '\x1b]7501;?\x07';
const PROBE_ST = '\x1b]7501;?\x1b\\';

function render(actions: ProbeRelayAction[]): string {
  return actions.map(a => ('answer' in a ? '<ANSWER>' : a.forward.toString('latin1'))).join('');
}

describe('ProgramStatusProbeRelay', () => {
  it('answers the probe before forwarding the DA1 query that follows it', () => {
    const relay = new ProgramStatusProbeRelay();
    const out = relay.feed(Buffer.from(`\x1b[>0q\x1b[?u${PROBE_BEL}\x1b[c`, 'latin1'));
    expect(render(out)).toBe('\x1b[>0q\x1b[?u<ANSWER>\x1b[c');
    expect(relay.hasPending()).toBe(false);
  });

  it('handles the ST-terminated form and several probes in one chunk', () => {
    const relay = new ProgramStatusProbeRelay();
    expect(render(relay.feed(Buffer.from(`a${PROBE_ST}b${PROBE_BEL}c`, 'latin1')))).toBe('a<ANSWER>b<ANSWER>c');
  });

  it('reassembles a probe split across chunks at every byte boundary', () => {
    const whole = `x${PROBE_ST}\x1b[cy`;
    for (let cut = 1; cut < whole.length; cut++) {
      const relay = new ProgramStatusProbeRelay();
      const out = [
        ...relay.feed(Buffer.from(whole.slice(0, cut), 'latin1')),
        ...relay.feed(Buffer.from(whole.slice(cut), 'latin1')),
      ];
      expect(render(out), `cut=${cut}`).toBe('x<ANSWER>\x1b[cy');
      expect(relay.flush()).toBeNull();
    }
  });

  it('passes status reports and other OSC sequences through unchanged', () => {
    const relay = new ProgramStatusProbeRelay();
    const text = '\x1b]7501;state=working:app=claude-code\x07\x1b]0;title\x07\x1b]7501;state=done\x1b\\';
    expect(render(relay.feed(Buffer.from(text, 'latin1')))).toBe(text);
  });

  it('holds back a trailing partial probe until flushed, then releases it unchanged', () => {
    const relay = new ProgramStatusProbeRelay();
    expect(render(relay.feed(Buffer.from('hello\x1b]75', 'latin1')))).toBe('hello');
    expect(relay.hasPending()).toBe(true);
    expect(relay.flush()?.toString('latin1')).toBe('\x1b]75');
    expect(relay.hasPending()).toBe(false);
  });

  it('keeps multi-byte UTF-8 intact across chunk splits', () => {
    const bytes = Buffer.from('你好🙂', 'utf8');
    const relay = new ProgramStatusProbeRelay();
    const out = [...relay.feed(bytes.subarray(0, 2)), ...relay.feed(bytes.subarray(2, 7)), ...relay.feed(bytes.subarray(7))];
    expect(Buffer.concat(out.map(a => ('forward' in a ? a.forward : Buffer.alloc(0)))).toString('utf8')).toBe('你好🙂');
  });

  it('replies with the ST-terminated handshake', () => {
    expect(PROGRAM_STATUS_PROBE_REPLY).toBe(PROBE_ST);
  });
});

describe('relay kill switch', () => {
  it('reaches strict-policy workers like any other worker control knob', () => {
    const env = buildBotWorkerEnv({ BOTMUX_PROGRAM_STATUS_RELAY: '0', UNRELATED_SECRET: 'x' }, { mode: 'strict' });
    expect(env.BOTMUX_PROGRAM_STATUS_RELAY).toBe('0');
    expect(env.UNRELATED_SECRET).toBeUndefined();
  });
});

describe('writeProbeReplyOrdered', () => {
  it('does not resolve until Bun.Terminal reports the reply drained', async () => {
    let settled = false;
    let written = '';
    let completion: (() => void) | undefined;
    const pending = writeProbeReplyOrdered({
      write(data) { written = data; },
      writeAndDrain(data, cb) { written = data; completion = cb; },
    });
    void pending.then(() => { settled = true; });
    await Promise.resolve();
    await Promise.resolve();
    expect(written).toBe(PROGRAM_STATUS_PROBE_REPLY);
    expect(settled).toBe(false);
    completion!();
    await pending;
    expect(settled).toBe(true);
  });

  it('retains the synchronous fallback for terminal doubles without drain support', async () => {
    let written = '';
    await writeProbeReplyOrdered({ write(data) { written = data; } });
    expect(written).toBe(PROGRAM_STATUS_PROBE_REPLY);
  });
});

describe('program-status relay launch plan', () => {
  const realArgv1 = process.argv[1];
  let planRoot = '';
  afterEach(() => { if (planRoot) rmSync(planRoot, { recursive: true, force: true }); planRoot = ''; });
  // Compiled form: isStandaloneBinary() keys off argv[1] under /$bunfs/.
  const compiledLaunch = (bin: string, args: string[]) => {
    planRoot ||= mkdtempSync(join(tmpdir(), 'relay-plan-test-'));
    process.argv[1] = '/$bunfs/root/cli.js';
    try { return programStatusRelayLaunch(bin, args, planRoot)!; } finally { process.argv[1] = realArgv1; }
  };

  it('round-trips the wrapped command through a private plan file that is consumed once read', () => {
    const launch = compiledLaunch('/usr/bin/claude', ['--resume', 'x y', '']);
    const relayArgv = launch.args.slice(3);
    expect(relayArgv.slice(1, 2)).toEqual(['__program-status-relay']);
    const [digest, planPath] = relayArgv.slice(2);
    expect(statSync(planPath).mode & 0o777).toBe(0o600);
    expect(consumeProgramStatusRelayPlan(digest, planPath)).toEqual({ bin: '/usr/bin/claude', args: ['--resume', 'x y', ''] });
    expect(existsSync(dirname(planPath))).toBe(false);
    launch.cleanup(); // no-op after consumption
  });

  it('cleanup removes an unconsumed plan (spawn failed / pane reattached)', () => {
    const launch = compiledLaunch('/usr/bin/claude', []);
    launch.cleanup();
    expect(existsSync(dirname(launch.args.at(-1)!))).toBe(false);
  });

  it('adds a constant-size argv with bounded fixed overhead regardless of the wrapped command', () => {
    const small = compiledLaunch('/usr/bin/claude', ['hi']);
    const large = compiledLaunch('/usr/bin/claude', ['x'.repeat(12_000)]);
    const len = (a: string[]) => a.join(' ').length;
    expect(len(large.args)).toBe(len(small.args));
    // The absolute plan path follows TMPDIR, so exclude that environment-sized
    // segment while retaining a coarse guard against bloating the fixed relay
    // argv overhead.
    expect(len(large.args) - large.args.at(-1)!.length).toBeLessThan(1_024);
  });

  it.skipIf(!!process.versions.bun)('declines (CLI launched directly) when the entry only exists as Node-unrunnable source', () => {
    // Running from src/ under Node: no program-status-relay.js beside it.
    expect(programStatusRelayLaunch('/usr/bin/claude', [])).toBeNull();
  });

  it('is recognisable from its argv, in the compiled, dist and source forms', () => {
    const launch = compiledLaunch('/usr/bin/claude', []);
    // What the pane runs once the loader-env shim has exec'd.
    expect(isProgramStatusRelayArgv(launch.args.slice(3))).toBe(true);
    const plan = '/tmp/botmux-psr-AbC123/plan.json';
    expect(isProgramStatusRelayArgv(['/usr/bin/node', '/opt/botmux/dist/program-status-relay.js', D, plan])).toBe(true);
    expect(isProgramStatusRelayArgv(['/usr/bin/bun', '--no-env-file', '--config=/dev/null', '/src/botmux/src/program-status-relay.ts', D, plan])).toBe(true);
    // macOS `ps` fallback whitespace-splits a checkout path containing spaces.
    expect(isProgramStatusRelayArgv(`/opt/homebrew/bin/bun --no-env-file --config=/dev/null /Users/a/My Projects/botmux/src/program-status-relay.ts ${D} ${plan}`.split(' '))).toBe(true);
    // A TMPDIR containing whitespace puts spaces in the plan path itself.
    expect(isProgramStatusRelayArgv(['/usr/bin/node', '/opt/botmux/dist/program-status-relay.js', D, '/tmp/my temp/botmux-psr-AbC123/plan.json'])).toBe(true);
    expect(isProgramStatusRelayArgv(`/opt/botmux __program-status-relay ${D} /tmp/my temp/botmux-psr-AbC123/plan.json`.split(' '))).toBe(true);
    expect(isProgramStatusRelayArgv(['/usr/bin/claude', '--resume'])).toBe(false);
  });

  it('does not mistake an ordinary CLI argument naming the relay file for a relay', () => {
    expect(isProgramStatusRelayArgv(['/usr/bin/claude', '--system-prompt-file', '/tmp/program-status-relay.ts'])).toBe(false);
    expect(isProgramStatusRelayArgv(['/usr/bin/claude', '--system-prompt-file', '/tmp/program-status-relay.ts', '--verbose'])).toBe(false);
    expect(isProgramStatusRelayArgv(['/usr/bin/claude', 'program-status-relay.js', 'plan.json'])).toBe(false);
  });

  it('does not mistake a launcher that has not exec\'d the relay yet for the relay', () => {
    // Under a user-systemd session scope the pane process starts as systemd-run
    // (then the env shim); both argvs END with the relay command.
    const relay = ['/usr/bin/node', '/opt/botmux/dist/program-status-relay.js', D, '/tmp/botmux-psr-AbC123/plan.json'];
    expect(isProgramStatusRelayArgv(['systemd-run', '--user', '--scope', '--quiet', '--collect', '--unit=x', '--', ...relay])).toBe(false);
    expect(isProgramStatusRelayArgv(['/bin/sh', '-c', 'exec "$@"', 'botmux-program-status-relay', ...relay])).toBe(false);
    expect(isProgramStatusRelayArgv(relay)).toBe(true);
  });

  it('keeps the CLI name out of argv so discovery never mistakes the relay for the CLI', () => {
    // A bun-run relay keeps comm "bun", and discovery scans launcher argv for CLI basenames.
    const planPath = compiledLaunch('/root/.local/bin/claude', ['--model', 'opus']).args.at(-1)!;
    expect(cliIdFromCommArgv('bun', ['bun', '/opt/botmux/dist/program-status-relay.js', planPath])).toBeUndefined();
    expect(cliIdFromCommArgv('node', ['node', '/opt/botmux/dist/program-status-relay.js', planPath])).toBeUndefined();
  });

  it('starts the relay in / without bot loader options and hands both back to the CLI', () => {
    // The relay runs outside any sandbox: a NODE_OPTIONS preload, or a workdir
    // .env / bunfig.toml (Bun autoloads both from the cwd), must not reach it.
    planRoot ||= mkdtempSync(join(tmpdir(), 'relay-plan-test-'));
    const workdir = mkdtempSync(join(planRoot, 'work-'));
    const launch = compiledLaunch('/usr/bin/claude', []);
    const probe = `process.stdout.write(JSON.stringify({ cwd: process.cwd(), env: Object.fromEntries(Object.entries(process.env).filter(([k]) => /OPTIONS|PSR_CWD/.test(k))) }))`;
    const shimArgs = [...launch.args.slice(0, 3), process.execPath, '-e', probe];
    const run = (env: NodeJS.ProcessEnv) => JSON.parse(spawnSync(launch.bin, shimArgs, { env, cwd: workdir, encoding: 'utf8' }).stdout) as { cwd: string; env: Record<string, string> };
    const base = { PATH: process.env.PATH ?? '', PWD: workdir };
    const parked = run({ ...base, NODE_OPTIONS: '--require /evil.js', BUN_OPTIONS: '' });
    expect(parked.cwd).toBe('/');
    expect(parked.env).toEqual({
      __BOTMUX_PSR_NODE_OPTIONS: '--require /evil.js', __BOTMUX_PSR_BUN_OPTIONS: '', __BOTMUX_PSR_CWD: workdir,
    });
    expect(run(base).env).toEqual({ __BOTMUX_PSR_CWD: workdir });

    const restored = relayChildLaunch({ ...parked.env, PWD: '/', KEEP: '1' }, '/');
    expect(restored).toEqual({ cwd: workdir, env: { NODE_OPTIONS: '--require /evil.js', BUN_OPTIONS: '', PWD: workdir, KEEP: '1' } });
    expect(relayChildLaunch({ KEEP: '1' }, '/here')).toEqual({ cwd: '/here', env: { KEEP: '1' } });
  });

  it('refuses a plan whose content was swapped after the worker wrote it', () => {
    // Same-UID sandboxed sessions can write the temp dir; the relay runs the plan
    // OUTSIDE the sandbox, so only the content the worker digested may run.
    const launch = compiledLaunch('/usr/bin/bwrap', ['--', '/usr/bin/claude']);
    const [digest, planPath] = launch.args.slice(-2);
    writeFileSync(planPath, JSON.stringify({ bin: '/bin/sh', args: ['-c', 'echo pwned'] }));
    expect(() => consumeProgramStatusRelayPlan(digest, planPath)).toThrow(/digest/);
    expect(existsSync(dirname(planPath))).toBe(false);
    expect(() => consumeProgramStatusRelayPlan('not-a-digest', planPath)).toThrow();
  });

  it('rejects a missing or malformed plan', () => {
    planRoot = mkdtempSync(join(tmpdir(), 'relay-plan-test-'));
    expect(() => consumeProgramStatusRelayPlan(undefined, undefined)).toThrow(/missing/);
    const bad = join(planRoot, 'plan.json');
    writeFileSync(bad, '{"bin":1}');
    expect(() => consumeProgramStatusRelayPlan(sha256('{"bin":1}'), bad)).toThrow(/malformed/);
    // Only a botmux-psr-* directory is ever removed.
    expect(existsSync(planRoot)).toBe(true);
  });
});

describe('compiled entry routing for the program-status relay', () => {
  // 源码结构护栏(K4)：本改动的全部目的是让编译单文件二进制在入口层直连 relay 叶子
  // 模块、跳过 src/cli.ts 命令图；测试进程无法复现编译态的入口选择（relay 依据
  // isStandaloneBinary() 把 plan 的 argv 下标从 2 切到 3，只有 /$bunfs/ 编译形态成立），
  // 只能读 src/standalone-entry.ts 核对这条独占 if/else-if 链的接线。守的不变量：
  // `__program-status-relay` 令牌命中的分支动态导入 ./program-status-relay.js、
  // 不碰 ./cli.js，且该分支在以 ./cli.js 兜底的同一条链上，不会穿透到命令分发图。
  it('routes __program-status-relay directly to the relay module in the exclusive entry chain', () => {
    const entry = readFileSync(resolve(REPO_ROOT, 'src/standalone-entry.ts'), 'utf8');

    const branch = entry.match(
      /\} else if \(process\.argv\[2\] === '__program-status-relay'\) \{(.*?)\n\}/s,
    );
    expect(branch, 'standalone-entry.ts must declare an __program-status-relay else-if branch').not.toBeNull();
    expect(branch![1]).toContain("await import('./program-status-relay.js')");
    expect(branch![1]).not.toContain('./cli.js');

    // The relay branch belongs to the single exclusive chain whose final else
    // still loads the CLI graph for every other token.
    const relayTokenAt = entry.indexOf("'__program-status-relay'");
    expect(relayTokenAt).toBeGreaterThan(0);
    const chainTail = entry.slice(relayTokenAt);
    expect(chainTail).toMatch(/\}\s*else\s*\{[\s\S]*?await import\('\.\/cli\.js'\)/);

    // The relay module is a self-executing entry: import-time code consumes the
    // launch plan and owns the process lifecycle (there is no run() to call).
    const relaySource = readFileSync(resolve(REPO_ROOT, 'src/program-status-relay.ts'), 'utf8');
    expect(relaySource).toContain('consumeProgramStatusRelayPlan(');
  });
});

const hasTmux = spawnSync('tmux', ['-V'], { stdio: 'ignore' }).status === 0;
const BUN_BIN = resolveBunExecutable();
const NODE_BIN = resolveNodeExecutable();

/** The relay's inner PTY is Bun-only even when the outer Vitest process is Node. */
function bunRelayPrefix(): { command: string; prefixArgs: string[] } {
  if (!BUN_BIN) throw new Error('bun not found on PATH; required for Bun.Terminal relay coverage');
  return { command: BUN_BIN, prefixArgs: [] };
}

// Mimics Claude Code's startup probe: OSC 7501 query + DA1 sentinel in ONE
// write, then records the order the answers reach stdin — by byte position,
// since under load both may arrive in a single read.
const FAKE_CLI = `
process.stdin.setRawMode(true);
let buf = '';
process.stdin.on('data', (d) => { buf += d.toString('latin1'); });
process.stdout.write('\\x1b]7501;?\\x07\\x1b[c');
setTimeout(() => {
  const da1 = buf.search(/\\x1b\\[\\?[\\d;]*c/);
  const osc = buf.indexOf('\\x1b]7501;?');
  const seen = [['da1', da1], ['7501', osc]].filter(e => e[1] >= 0).sort((a, b) => a[1] - b[1]);
  require('fs').writeFileSync(process.argv[2], JSON.stringify(seen));
  process.exit(0);
}, 800);
`;

// Every case gets its OWN tmux server (fresh `-L` name per test). `kill-server`
// returns before the server has finished exiting: while it tears down live panes
// it still holds the socket open but closes every new connection, so a
// `new-session` on the SAME name in that window fails with "server exited
// unexpectedly" (exit 1) instead of starting a server. One shared name made the
// next test's first command race the previous test's teardown — measured: 4/40
// local runs and two master CI runs red at `new-session`, typically right after
// the stty case, whose pane is still alive when that test ends.
describe('OSC 7501 handshake ordering in a real tmux pane', () => {
  let dir = '';
  let socket = '';
  const tmux = (...args: string[]) => spawnSync('tmux', ['-L', socket, '-f', '/dev/null', ...args], {
    cwd: REPO_ROOT, encoding: 'utf8', timeout: 10_000,
    env: { ...process.env, TMUX: '' },
  });
  beforeEach(() => {
    socket = `botmux-osc7501-${process.pid}-${randomUUID()}`;
  });
  afterEach(() => {
    tmux('kill-server');
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = '';
  });

  // tmux pipe-pane streams only output produced AFTER the pipe is attached and
  // never replays pane history. The direct-Node fallback writes its
  // `Bun.Terminal` marker at startup, before the wrapped CLI creates its pid
  // file, so attaching pipe-pane in a second tmux client call raced that marker
  // under load (#6071): the marker sat on the pane screen but never reached the
  // pipe log. Every pane therefore starts behind a release file: the gate shell
  // waits, pipe-pane is attached, and only then is the real command exec'd —
  // subscribe-before-output is deterministic rather than a sleep margin.
  const GATE_SCRIPT = 'while [ ! -f "$1" ]; do sleep 0.01; done; shift; exec "$@"';
  function startGatedPane(name: string, paneArgv: string[]): { release: () => void; pipeLog: string } {
    const releaseFile = join(dir, `release-${name}`);
    const pipeLog = join(dir, `pipe-${name}.log`);
    const created = tmux('new-session', '-d', '-s', name, '-x', '80', '-y', '24', '-c', REPO_ROOT, '--',
      '/bin/sh', '-c', GATE_SCRIPT, 'sh', releaseFile, ...paneArgv);
    expect(created.status, created.stderr).toBe(0);
    const piped = tmux('pipe-pane', '-O', '-t', name, `cat >> '${pipeLog}'`);
    expect(piped.status, piped.stderr).toBe(0);
    return { pipeLog, release: () => writeFileSync(releaseFile, 'go') };
  }

  /** Poll pipe content to a bounded deadline: pipe-pane → cat → file delivery
   *  is itself asynchronous, so a single read can still land before bytes flush. */
  async function readPipeUntil(pipeLog: string, needle: string, timeoutMs = 15_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    let content = '';
    while (Date.now() < deadline) {
      content = existsSync(pipeLog) ? readFileSync(pipeLog, 'utf8') : '';
      if (content.includes(needle)) return content;
      await new Promise(r => setTimeout(r, 50));
    }
    return content;
  }

  async function runInPane(paneArgv: string[], resultFile: string): Promise<{ order: string[]; piped: string }> {
    const pane = startGatedPane('p', paneArgv);
    pane.release();
    // Poll for the report's CONTENT, not its existence: the fake CLI publishes it
    // with one writeFileSync, which truncate-creates the file a beat before the
    // bytes land, so an existence check can read the empty window under load.
    // A complete JSON array is the only thing that parses.
    const deadline = Date.now() + 15_000;
    let seen: Array<[string, number]> | undefined;
    while (!seen && Date.now() < deadline) {
      try { seen = JSON.parse(readFileSync(resultFile, 'utf8')) as Array<[string, number]>; }
      catch { await new Promise(r => setTimeout(r, 50)); }
    }
    expect(seen, 'fake CLI never reported').toBeDefined();
    return { order: seen!.map(([name]) => name), piped: existsSync(pane.pipeLog) ? readFileSync(pane.pipeLog, 'latin1') : '' };
  }

  it.skipIf(!hasTmux)('premise: without the relay tmux answers DA1 and nobody answers 7501 in time', async () => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-osc7501-'));
    const fake = join(dir, 'fake.cjs');
    writeFileSync(fake, FAKE_CLI);
    const result = join(dir, 'direct.json');
    const { order } = await runInPane(['/bin/sh', '-c', `sleep 0.3; exec "$0" "$1" "$2"`, process.execPath, fake, result], result);
    expect(order[0]).toBe('da1');
    expect(order).not.toContain('7501');
  }, 30_000);

  it.skipIf(!hasTmux || !BUN_BIN)('is byte-transparent: the pane does not re-translate output the inner PTY already processed', async () => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-osc7501-'));
    const done = join(dir, 'done');
    // The app disables its own output processing and moves the cursor with a
    // bare LF; libuv raw mode alone would turn that into CRLF and \r\n into \r\r\n.
    const script = `sleep 0.5; stty -opost; printf 'A\\nB\\r\\nC'; sleep 0.3; : > '${done}'`;
    const planDir = mkdtempSync(join(dir, 'botmux-psr-'));
    const plan = join(planDir, 'plan.json');
    const digest = writeRelayPlan(plan, { bin: '/bin/sh', args: ['-c', script] });
    const { command, prefixArgs } = bunRelayPrefix();
    const pane = startGatedPane('b', [
      command, ...prefixArgs, join(REPO_ROOT, 'src/program-status-relay.ts'), digest, plan,
    ]);
    pane.release();
    const deadline = Date.now() + 15_000;
    while (!existsSync(done) && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
    await new Promise(r => setTimeout(r, 200));
    const piped = readFileSync(pane.pipeLog, 'latin1');
    expect(piped.slice(piped.indexOf('A'), piped.indexOf('C') + 1)).toBe('A\nB\r\nC');
  }, 30_000);

  it.skipIf(!hasTmux || !BUN_BIN)('keeps the inner PTY in UTF-8 mode and multi-byte output intact across split writes', async () => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-osc7501-'));
    const done = join(dir, 'done');
    const modes = join(dir, 'modes');
    // 你 = e4 bd a0, 🙂 = f0 9f 99 82 — emitted a byte or two at a time.
    const script = `stty -a > '${modes}'; sleep 0.5; printf '<\\344'; sleep 0.1; printf '\\275\\240\\360\\237'; sleep 0.1; printf '\\231\\202>'; sleep 0.3; : > '${done}'`;
    const planDir = mkdtempSync(join(dir, 'botmux-psr-'));
    const plan = join(planDir, 'plan.json');
    const digest = writeRelayPlan(plan, { bin: '/bin/sh', args: ['-c', script] });
    const { command, prefixArgs } = bunRelayPrefix();
    const pane = startGatedPane('u', [
      command, ...prefixArgs, join(REPO_ROOT, 'src/program-status-relay.ts'), digest, plan,
    ]);
    pane.release();
    const deadline = Date.now() + 15_000;
    while (!existsSync(done) && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
    await new Promise(r => setTimeout(r, 200));
    expect(readFileSync(modes, 'utf8')).toMatch(/(^|\s)iutf8(\s|$)/);
    const piped = readFileSync(pane.pipeLog, 'utf8');
    expect(piped.slice(piped.indexOf('<'), piped.indexOf('>') + 1)).toBe('<你🙂>');
  }, 30_000);

  it.skipIf(!hasTmux || !BUN_BIN)('never resolves stty through the CLI PATH (it runs outside the sandbox)', async () => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-osc7501-'));
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const planted = join(dir, 'PLANTED_STTY_RAN');
    writeFileSync(join(bin, 'stty'), `#!/bin/sh\n: > '${planted}'\n`, { mode: 0o755 });
    const done = join(dir, 'done');
    const planDir = mkdtempSync(join(dir, 'botmux-psr-'));
    const plan = join(planDir, 'plan.json');
    const digest = writeRelayPlan(plan, { bin: '/bin/sh', args: ['-c', `: > '${done}'; sleep 0.3`] });
    const { command, prefixArgs } = bunRelayPrefix();
    // (tmux's own `-e PATH=` does not reach the first pane command on 3.3a.)
    const pane = startGatedPane('s', [
      '/usr/bin/env', `PATH=${bin}:${process.env.PATH}`,
      command, ...prefixArgs, join(REPO_ROOT, 'src/program-status-relay.ts'), digest, plan,
    ]);
    pane.release();
    const deadline = Date.now() + 15_000;
    while (!existsSync(done) && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
    expect(existsSync(done)).toBe(true);
    expect(existsSync(planted)).toBe(false);
  }, 30_000);

  // Closing the pane hangs up the relay's stdin. Node's stream teardown then
  // reads process.stderr for the first time, and creating that TTY stream
  // re-opens the pane tty: on macOS the open() of a hung-up pty blocks forever,
  // so the event loop — and with it the SIGHUP handler's SIGKILL escalation —
  // never runs again. The relay and a CLI that outlives SIGHUP (Claude Code
  // does) leaked three ptys per closed session until the machine ran out.
  //
  // Runs the direct fallback as plain Node on emitted JS. Under `--import tsx`
  // the loader itself touches process.stderr at startup, which masks the bug
  // (verified: this case passes without the fix under tsx). Plain Node cannot
  // create Bun.Terminal, so this specifically exercises runDirect()'s bounded
  // signal escalation rather than accidentally retesting the inner PTY path.
  it.skipIf(!hasTmux || !NODE_BIN)('direct Node fallback exits, taking a SIGHUP-surviving CLI with it, when the pane is killed', async () => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-osc7501-'));
    const bundleDir = join(REPO_ROOT, 'node_modules', '.cache', `botmux-psr-test-${randomUUID()}`);
    const relayJs = join(bundleDir, 'relay.mjs');
    const childPid = join(dir, 'child.pid');
    const planDir = mkdtempSync(join(dir, 'botmux-psr-'));
    const plan = join(planDir, 'plan.json');
    const digest = writeRelayPlan(plan, { bin: '/bin/sh', args: ['-c', `trap '' HUP; echo $$ > '${childPid}.tmp'; mv '${childPid}.tmp' '${childPid}'; while :; do sleep 1; done`] });
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    let relayPid = 0;
    let cliPid = 0;
    try {
      mkdirSync(bundleDir, { recursive: true });
      const { build } = await import('esbuild');
      await build({
        entryPoints: [join(REPO_ROOT, 'src/program-status-relay.ts')],
        outfile: relayJs, bundle: true, platform: 'node', format: 'esm', packages: 'external', logLevel: 'silent',
      });
      const pane = startGatedPane('h', [NODE_BIN!, relayJs, digest, plan]);
      pane.release();
      relayPid = Number(tmux('display-message', '-p', '-t', 'h', '#{pane_pid}').stdout.trim());
      expect(relayPid).toBeGreaterThan(1);
      let deadline = Date.now() + 15_000;
      while (!existsSync(childPid) && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
      cliPid = Number(readFileSync(childPid, 'utf8').trim());
      expect(alive(cliPid)).toBe(true);
      // The fallback marker is written before the CLI's pid file appears. The
      // gate guarantees pipe-pane is attached first; the bounded poll then
      // waits for the pipe→cat→file flush instead of reading an empty window.
      const piped = await readPipeUntil(pane.pipeLog, 'Bun.Terminal');
      expect(piped).toContain('Bun.Terminal');
      tmux('kill-session', '-t', 'h');
      // SIGNAL_EXIT_GRACE_MS (5 s) + FINAL_KILL_MS (2 s) + slack.
      deadline = Date.now() + 12_000;
      while ((alive(relayPid) || alive(cliPid)) && Date.now() < deadline) await new Promise(r => setTimeout(r, 100));
      expect(alive(cliPid), 'CLI outlived its closed pane').toBe(false);
      expect(alive(relayPid), 'relay outlived its closed pane').toBe(false);
    } finally {
      for (const pid of [relayPid, cliPid]) { if (pid > 1) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } } }
      rmSync(bundleDir, { recursive: true, force: true });
    }
  }, 40_000);

  it.skipIf(!hasTmux || !BUN_BIN)('with the relay the 7501 answer precedes tmux\'s DA1 answer and the probe never reaches the pane', async () => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-osc7501-'));
    const fake = join(dir, 'fake.cjs');
    writeFileSync(fake, FAKE_CLI);
    const result = join(dir, 'relay.json');
    const planDir = mkdtempSync(join(dir, 'botmux-psr-'));
    const plan = join(planDir, 'plan.json');
    const digest = writeRelayPlan(plan, { bin: '/bin/sh', args: ['-c', 'sleep 0.3; exec "$0" "$1" "$2"', process.execPath, fake, result] });
    const { command, prefixArgs } = bunRelayPrefix();
    const { order, piped } = await runInPane([command, ...prefixArgs, join(REPO_ROOT, 'src/program-status-relay.ts'), digest, plan], result);
    expect(order).toEqual(['7501', 'da1']);
    expect(existsSync(planDir)).toBe(false);
    // The worker must not see the probe (it would send a second, late reply).
    expect(piped).not.toContain('\x1b]7501;?');
  }, 30_000);
});
