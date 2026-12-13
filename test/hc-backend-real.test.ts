/**
 * HcBackend against the real binary, inside the hc test fence: a private core
 * started by the backend itself, a shell-script CLI launched through the pane
 * wrapper, and a program that echoes every input read as hex.
 *
 * Run:  BOTMUX_HC_TEST_BIN=<herdr-core> npx vitest run --project unit test/hc-backend-real.test.ts
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HcClient } from '../src/adapters/backend/hc/client.js';
import { hcTerminalName, type HcTarget } from '../src/adapters/backend/hc/cli-ops.js';
import { hcControlEnv, hcCoreAddress, hcCorePaths, type HcCoreAddress } from '../src/adapters/backend/hc/core.js';
import { HcBackend, runHcTerminalSync } from '../src/adapters/backend/hc-backend.js';
import { resetHcAvailabilityCache } from '../src/setup/ensure-hc.js';

const realHc = process.env.BOTMUX_HC_TEST_BIN;

const HEXECHO = `
const out = s => process.stdout.write(s);
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdout.on('resize', () => out('SIZE:' + process.stdout.columns + 'x' + process.stdout.rows + '\\n'));
out('READY\\n');
process.stdin.on('data', b => {
  out('HEX:' + b.toString('hex') + '\\n');
  const text = b.toString('latin1');
  if (text === 'EXIT7') process.exit(7);
  if (text === 'MODES') out('\\x1b[?1h\\x1b[?2004h');
  if (text === 'PROBE') out('\\x1b]7501;?\\x1b\\\\\\x1b[c');
  if (text === 'STATUS') out('\\x1b]7501;state=working\\x1b\\\\');
  if (text === 'CELLS') out('\\x1b[2mdim hint\\x1b[0m \\x1b[7mINV\\x1b[0m end\\n');
});
`;

const CLI = `#!/bin/sh
printf 'ENV XDG_CONFIG_HOME=%s XDG_STATE_HOME=%s HC_TERMINAL_ID=%s HC_SESSION=%s INJECTED=%s\\n' \\
  "\${XDG_CONFIG_HOME-unset}" "\${XDG_STATE_HOME-unset}" "\${HC_TERMINAL_ID-unset}" "\${HC_SESSION-unset}" "\${INJECTED-unset}" > "$HOME/cli-env"
i=1
while [ $i -le 300 ]; do printf 'history line %d\\n' $i; i=$((i+1)); done
exec "$1" "$2"
`;

const BASHRC = `printf 'RC XDG_CONFIG_HOME=%s XDG_STATE_HOME=%s\\n' "\${XDG_CONFIG_HOME-unset}" "\${XDG_STATE_HOME-unset}" >> "$HOME/rc-seen"
`;

class Session {
  readonly data: string[] = [];
  readonly exits: Array<[number | null, string | null]> = [];
  readonly resyncs: string[] = [];
  readonly sizes: Array<{ cols: number; rows: number }> = [];

  constructor(readonly backend: HcBackend) {
    backend.onData(chunk => this.data.push(chunk));
    backend.onExit((code, signal) => this.exits.push([code, signal]));
    backend.onScreenResync(snapshot => this.resyncs.push(snapshot));
    backend.onPaneSizeChange(size => this.sizes.push(size));
  }

  output(): string {
    return this.data.join('');
  }

  echoed(): string {
    return [...this.output().matchAll(/HEX:([0-9a-f]+)\r*\n/g)].map(m => m[1]).join('');
  }
}

const FIRST_HISTORY_LINE = /history line 1(?!\d)/;

function hex(text: string): string {
  return Buffer.from(text, 'latin1').toString('hex');
}

/** Every input the program echoed in `text` (a capture), in order. */
function echoedIn(text: string): string {
  return [...text.matchAll(/HEX:([0-9a-f]+)/g)].map(m => m[1]).join('');
}

/** Blocks (no timer runs meanwhile) until `pid` has exited. */
function waitGoneSync(pid: number, timeoutMs = 10_000): void {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let state: string | undefined;
    try {
      state = readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /s, '')[0];
    } catch {
      return;
    }
    if (state === 'Z') return;
    if (Date.now() > deadline) throw new Error(`pid ${pid} did not exit`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
}

async function until(check: () => void, timeout = 15_000): Promise<void> {
  await vi.waitFor(check, { timeout, interval: 50 });
}

describe.skipIf(!realHc)('HcBackend against the real binary', () => {
  let root: string;
  let env: NodeJS.ProcessEnv;
  let core: HcCoreAddress;
  let cli: string;
  let hexecho: string;
  let workerConfig: string;
  const opened: Array<{ backend: HcBackend }> = [];

  beforeAll(() => {
    if (!process.env.BOTMUX_HC_BIN) throw new Error('the hc test fence did not set BOTMUX_HC_BIN');
    root = mkdtempSync(join(tmpdir(), 'bm-hcb-'));
    resetHcAvailabilityCache();
    const home = join(root, 'home');
    mkdirSync(home);
    writeFileSync(join(home, '.bashrc'), BASHRC);
    env = { ...process.env, SESSION_DATA_DIR: join(root, 'botmux', 'data'), HOME: home, SHELL: '/bin/bash' };
    core = hcCoreAddress(hcCorePaths(env));
    cli = join(root, 'cli.sh');
    writeFileSync(cli, CLI);
    chmodSync(cli, 0o755);
    hexecho = join(root, 'hexecho.cjs');
    writeFileSync(hexecho, HEXECHO);
    workerConfig = join(root, 'worker-config');
  });

  afterEach(() => {
    for (const { backend } of opened.splice(0)) backend.destroySession();
  });

  afterAll(() => {
    if (env?.BOTMUX_HC_BIN) hc(['server', 'stop']);
    resetHcAvailabilityCache();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  function hc(args: string[]): { status: number | null; stdout: string; stderr: string } {
    const result = spawnSync(process.env.BOTMUX_HC_BIN!, args, {
      env: hcControlEnv(env, hcCorePaths(env, { core })),
      cwd: root,
      encoding: 'utf8',
      timeout: 20_000,
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  }

  function coreStatus(): { pid: number; core: { id: string } } {
    const status = hc(['--json', 'server', 'status']);
    expect(status.status, status.stderr).toBe(0);
    return JSON.parse(status.stdout);
  }

  /** The connections backends open from here on, as they open them. */
  function recordConnections(): { connections: HcClient[]; restore: () => void } {
    const connect = HcClient.connect.bind(HcClient);
    const connections: HcClient[] = [];
    const spy = vi.spyOn(HcClient, 'connect').mockImplementation(async (...args) => {
      const client = await connect(...args);
      connections.push(client);
      return client;
    });
    return { connections, restore: () => spy.mockRestore() };
  }

  function getTerminal(name: string): Record<string, unknown> | null {
    const result = hc(['--json', 'get', name]);
    return result.status === 0 ? JSON.parse(result.stdout) : null;
  }

  function newTarget(): { sid: string; target: HcTarget } {
    const sid = randomUUID();
    return { sid, target: { backendType: 'hc', sessionName: hcTerminalName(sid), hcSession: core.hcSession, socket: core.socket } };
  }

  function open(sid: string, target: HcTarget, isReattach = false): Session {
    const backend = new HcBackend(target, { sessionId: sid, env, isReattach });
    opened.push({ backend });
    const session = new Session(backend);
    backend.spawn(cli, [process.execPath, hexecho], {
      cwd: root,
      cols: 100,
      rows: 30,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: env.HOME!, XDG_CONFIG_HOME: workerConfig },
      injectEnv: { INJECTED: 'inj-value' },
      launchShell: '/bin/bash',
      paneLaunchDir: join(root, 'launch', sid),
    });
    return session;
  }

  async function started(): Promise<{ sid: string; target: HcTarget; session: Session }> {
    const { sid, target } = newTarget();
    const session = open(sid, target);
    await until(() => expect(session.output()).toContain('READY'));
    return { sid, target, session };
  }

  async function typed(session: Session, expected: string, send: () => boolean): Promise<void> {
    const before = session.echoed();
    expect(send()).toBe(true);
    await until(() => expect(session.echoed()).toBe(before + expected));
  }

  it('runs the CLI through the pane launcher with the worker XDG dirs, no hc client vars and its labels', async () => {
    const { sid, target, session } = await started();
    expect(readFileSync(join(env.HOME!, 'cli-env'), 'utf8')).toBe(
      `ENV XDG_CONFIG_HOME=${workerConfig} XDG_STATE_HOME=unset HC_TERMINAL_ID=unset HC_SESSION=unset INJECTED=inj-value\n`,
    );
    expect(session.output()).toMatch(FIRST_HISTORY_LINE);
    expect(readFileSync(join(env.HOME!, 'rc-seen'), 'utf8')).toContain(`RC XDG_CONFIG_HOME=${workerConfig} XDG_STATE_HOME=unset`);
    expect(session.output()).not.toContain('\x1b[!p');
    const record = getTerminal(target.sessionName)!;
    expect(record).toMatchObject({ state: 'live', cwd: root, keep: false, parent: null, labels: { botmux: '1', botmux_sid: sid } });
    expect(JSON.stringify(record.argv)).not.toContain('inj-value');
    expect(session.backend.getChildPid()).toBe(record.pid);
  }, 60_000);

  it('delivers input byte-exact, encoded for the modes the program set', async () => {
    const { session } = await started();
    const { backend } = session;
    await typed(session, hex('ab'), () => backend.write('ab'));
    await typed(session, hex('\r\x03\x1b[A'), () => backend.sendSpecialKeys('Enter', 'C-c', 'Up'));
    await typed(session, hex('p\rr'), () => backend.pasteText('p\nr'));
    await typed(session, hex('MODES'), () => backend.sendText('MODES'));
    await until(() => expect(backend.capturePaneInputModes()).toContain('\x1b[?1h'));
    await typed(session, hex('\x1bOA'), () => backend.sendSpecialKeys('Up'));
    await typed(session, hex('\x1b[200~p\rr\x1b[201~'), () => backend.pasteText('p\nr'));
    await typed(session, hex('\x1b[200~hi\x1b[201~\r'), () => backend.submitBracketedPaste('hi'));
    await typed(session, hex('l1\x1b\rl2'), () => backend.sendLines(['l1', 'l2'], 'M-Enter'));
  }, 60_000);

  it('leaves the status probe and DA1 to hc, in order, and passes status reports through raw', async () => {
    const { session } = await started();
    expect(session.backend.sendText('PROBE')).toBe(true);
    await until(() => expect(Buffer.from(session.echoed(), 'hex').toString('latin1'))
      .toMatch(/^PROBE\x1b\]7501;\?[^\x1b]*\x1b\\\x1b\[\?[\d;]*c$/));
    expect(session.output()).not.toContain('\x1b]7501;?');
    expect(session.backend.sendText('STATUS')).toBe(true);
    await until(() => expect(session.output()).toContain('\x1b]7501;state=working\x1b\\'));
  }, 60_000);

  it("answers captures in tmux's shapes, history included", async () => {
    const { session } = await started();
    const { backend } = session;
    const screen = backend.captureCurrentScreen();
    expect(screen).toMatch(FIRST_HISTORY_LINE);
    expect(screen).toContain('READY');
    const viewport = backend.captureViewport();
    expect(viewport).toContain('READY');
    expect(viewport).not.toMatch(FIRST_HISTORY_LINE);
    expect(await backend.captureViewportAsync()).toContain('READY');
    const state = backend.captureInputState()!;
    expect(state.cursor.y).toBeGreaterThan(0);
    expect(state.cursor.y).toBeLessThan(30);
    expect(backend.getPaneSize()).toEqual({ cols: 100, rows: 30 });
  }, 60_000);

  it('reads the viewport as cells, dim and inverse kept, at the size another viewer gives the pane', async () => {
    const { target, session } = await started();
    const { backend } = session;
    expect(backend.sendText('CELLS')).toBe(true);
    const styledRow = () => backend.captureViewportCells()?.find(row => row.map(cell => cell.ch).join('') === 'dim hint INV end');
    await until(() => expect(styledRow()).toBeDefined());
    expect(styledRow()!.map(cell => [cell.ch, cell.dim, cell.inverse])).toEqual(
      [...'dim hint INV end'].map((ch, i) => [ch, i < 8, i >= 9 && i < 12]),
    );
    expect(backend.captureViewportCells()).toHaveLength(30);

    const viewer = await HcClient.connect(core.socket);
    try {
      const stream = await viewer.attach({ terminal: target.sessionName, cols: 90, rows: 25 });
      stream.onData(() => {});
      await until(() => expect(backend.captureViewportCells()).toHaveLength(25));
      expect(backend.captureViewportCells()!.every(row => row.length <= 90)).toBe(true);
      stream.close();
      await until(() => expect(backend.captureViewportCells()).toHaveLength(30));
    } finally {
      viewer.close();
    }
  }, 60_000);

  it('hands the worker what a CLI printed before it exited, ahead of the first attach', async () => {
    const { sid, target } = newTarget();
    const failing = join(root, `failing-${sid}.sh`);
    writeFileSync(failing, "#!/bin/sh\nprintf 'fatal: unknown flag --frobnicate\\nsee cli --help\\n' >&2\nexit 3\n");
    chmodSync(failing, 0o755);
    const backend = new HcBackend(target, { sessionId: sid, env });
    opened.push({ backend });
    const session = new Session(backend);
    backend.spawn(failing, [], {
      cwd: root, cols: 100, rows: 30,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: env.HOME! },
      launchShell: '/bin/bash', paneLaunchDir: join(root, 'launch', sid),
    });
    // Hold the event loop until the program has ended: the backend's attach
    // (asynchronous) cannot have started before it.
    const deadline = Date.now() + 15_000;
    while (getTerminal(target.sessionName)?.state !== 'finished') {
      if (Date.now() > deadline) throw new Error('the CLI did not exit');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
    await until(() => expect(session.exits).toEqual([[3, null]]));
    expect(session.output()).toContain('fatal: unknown flag --frobnicate\r\nsee cli --help');
    await until(() => expect(getTerminal(target.sessionName)).toBeNull());
  }, 60_000);

  it('leads the size, follows another viewer that takes it, and leads again once it leaves', async () => {
    const { target, session } = await started();
    session.backend.resize(120, 40);
    await until(() => expect(session.output()).toContain('SIZE:120x40'));
    expect(getTerminal(target.sessionName)).toMatchObject({ cols: 120, rows: 40 });

    const viewer = await HcClient.connect(core.socket);
    try {
      const stream = await viewer.attach({ terminal: target.sessionName, cols: 90, rows: 25 });
      stream.onData(() => {});
      await until(() => expect(session.sizes).toContainEqual({ cols: 90, rows: 25 }));
      expect(session.backend.getPaneSize()).toEqual({ cols: 90, rows: 25 });
      stream.close();
      await until(() => expect(session.sizes.at(-1)).toEqual({ cols: 120, rows: 40 }));
    } finally {
      viewer.close();
    }
  }, 60_000);

  it('reports the exit code and removes the record', async () => {
    const { target, session } = await started();
    session.backend.sendText('EXIT7');
    await until(() => expect(session.exits).toEqual([[7, null]]));
    expect(session.backend.exitedBecauseServerReplaced()).toBe(false);
    expect(session.backend.getChildPid()).toBeNull();
    await until(() => expect(getTerminal(target.sessionName)).toBeNull());
  }, 60_000);

  it('reports a signal death without a code', async () => {
    const { session } = await started();
    process.kill(session.backend.getChildPid()!, 'SIGTERM');
    await until(() => expect(session.exits).toEqual([[null, '15']]));
    expect(session.backend.exitedBecauseServerReplaced()).toBe(false);
  }, 60_000);

  it('reattaches from a new instance after kill(): history comes back through the resync', async () => {
    const { sid, target, session } = await started();
    await typed(session, hex('ab'), () => session.backend.write('ab'));
    session.backend.kill();
    expect(session.exits).toEqual([]);
    expect(getTerminal(target.sessionName)).toMatchObject({ state: 'live' });

    const again = open(sid, target, true);
    expect(again.backend.isReattach).toBe(true);
    expect(again.backend.captureCurrentScreen()).toBe('');
    await until(() => expect(again.resyncs).toHaveLength(1));
    expect(again.resyncs[0]).toMatch(FIRST_HISTORY_LINE);
    expect(again.resyncs[0]).toContain(`HEX:${hex('ab')}`);
    expect(again.backend.captureCurrentScreen()).toContain('READY');
    await typed(again, hex('cd'), () => again.backend.write('cd'));
  }, 60_000);

  it('hands the program the Enter of a submitted paste, and the keys queued behind it, when the worker detaches meanwhile', async () => {
    // Repeated: destroying the connection right after writing them lost the
    // Enter or the C-c in about one detach in six (#3709).
    for (let round = 0; round < 30; round++) {
      const { sid, target, session } = await started();
      expect(session.backend.submitBracketedPaste('hello')).toBe(true);
      expect(session.backend.sendSpecialKeys('C-c')).toBe(true);
      // A detach while the Enter waits for its round trip; this process keeps
      // running after it, as a worker does after retiring its runtime.
      await Promise.resolve();
      session.backend.kill();
      expect(session.exits).toEqual([]);
      const again = open(sid, target, true);
      await until(() => expect(echoedIn(again.backend.captureCurrentScreen())).toBe(hex('\x1b[200~hello\x1b[201~\r\x03')));
      // Release this round's CLI, terminal and reattach connection now: keeping
      // all 30 alive until afterEach piles up node processes and sockets on a
      // resource-constrained runner. destroySession is idempotent, but drop the
      // entries so afterEach does not repeat the hc get/kill/rm calls.
      for (const backend of [again.backend, session.backend]) {
        backend.destroySession();
        const index = opened.findIndex(entry => entry.backend === backend);
        if (index >= 0) opened.splice(index, 1);
      }
    }
  }, 120_000);

  it("refuses to reattach to a terminal of another session, leaving it running", async () => {
    const { sid, target } = newTarget();
    const run = hc([
      '--json', 'run', '--bg', '--name', target.sessionName,
      '--label', 'botmux=1', '--label', `botmux_sid=${randomUUID()}`,
      '--no-parent', '--no-notify', '--', '/bin/sh', '-c', 'sleep 300',
    ]);
    expect(run.status, run.stderr).toBe(0);
    const address = JSON.parse(run.stdout).address as string;
    try {
      const backend = new HcBackend(target, { sessionId: sid, env, isReattach: true });
      expect(() => backend.spawn(cli, [], { cwd: root, cols: 80, rows: 24, env: {} })).toThrow(/拒绝重新连接/);
      expect(getTerminal(address)).toMatchObject({ state: 'live' });
      backend.destroySession();
      expect(getTerminal(address)).toMatchObject({ state: 'live' });
    } finally {
      hc(['--json', 'kill', address]);
      hc(['--json', 'rm', address]);
    }
  }, 60_000);

  it('destroySession() ends and removes the terminal', async () => {
    const { target, session } = await started();
    session.backend.destroySession();
    expect(getTerminal(target.sessionName)).toBeNull();
    expect(session.backend.isPaneAlive()).toBe(false);
  }, 60_000);

  it('rides out a core restart: the program keeps running and the screen resyncs', async () => {
    const { session } = await started();
    const { backend } = session;
    await typed(session, hex('ab'), () => backend.write('ab'));
    const pid = backend.getChildPid()!;
    const restarted = hc(['server', 'restart']);
    expect(restarted.status, restarted.stderr).toBe(0);
    await until(() => expect(session.resyncs).toHaveLength(1), 30_000);
    expect(session.resyncs[0]).toContain(`HEX:${hex('ab')}`);
    expect(() => process.kill(pid, 0)).not.toThrow();
    expect(backend.getChildPid()).toBe(pid);
    await typed(session, hex('cd'), () => backend.write('cd'));
    expect(session.exits).toEqual([]);
  }, 60_000);

  it('does not hand the worker a status report again after a core restart', async () => {
    const { session } = await started();
    expect(session.backend.sendText('STATUS')).toBe(true);
    await until(() => expect(session.output()).toContain('\x1b]7501;state=working\x1b\\'));
    const restarted = hc(['server', 'restart']);
    expect(restarted.status, restarted.stderr).toBe(0);
    await until(() => expect(session.resyncs).toHaveLength(1), 30_000);
    await typed(session, hex('ab'), () => session.backend.write('ab'));
    expect(session.output().match(/\x1b\]7501;/g)).toHaveLength(1);
  }, 60_000);

  it('ends as an ordinary exit when someone removes the terminal while the backend reconnects to the same core', async () => {
    const { connections, restore } = recordConnections();
    try {
      const { target, session } = await started();
      const before = coreStatus();
      // The backend's connection drops (as its event-stream watchdog drops a
      // stalled one) while the core runs on; the reconnect is a timer, so it
      // waits for these synchronous calls.
      connections[0]!.close();
      expect(hc(['--json', 'kill', target.sessionName]).status).toBe(0);
      expect(hc(['--json', 'rm', target.sessionName]).status).toBe(0);
      await until(() => expect(session.exits).toEqual([[1, null]]));
      expect(coreStatus()).toMatchObject({ pid: before.pid, core: { id: before.core.id } });
      expect(session.backend.exitedBecauseServerLost()).toBeUndefined();
      expect(session.backend.exitedBecauseServerReplaced()).toBe(false);
    } finally {
      restore();
    }
  }, 60_000);

  it('counts a core that came back without the terminal, its state wiped, as having replaced it', async () => {
    const { session } = await started();
    const before = coreStatus();
    const state = join(hcCorePaths(env, { core }).stateHome, 'herdr-core', core.hcSession);
    expect(existsSync(join(state, 'core.json'))).toBe(true);
    // Synchronously, so the backend's reconnect cannot start the next core first.
    process.kill(before.pid, 'SIGKILL');
    waitGoneSync(before.pid);
    rmSync(state, { recursive: true, force: true });
    await until(() => expect(session.exits).toEqual([[1, null]]), 30_000);
    const after = coreStatus();
    expect(after.pid).not.toBe(before.pid);
    expect(after.core.id).not.toBe(before.core.id);
    expect(session.backend.exitedBecauseServerLost()).toEqual({ backend: 'hc', kind: 'replaced', socketName: core.socket });
  }, 60_000);

  it('adopts the terminal a run without a reply created, starting its program once', () => {
    expect(hc(['--json', 'server', 'start']).status).toBe(0);
    const { sid, target } = newTarget();
    const realBin = process.env.BOTMUX_HC_BIN!;
    const withholding = join(root, 'hc-withholding');
    writeFileSync(withholding, `#!/bin/sh
if [ "$1" = connect ] && mkdir '${join(root, 'withheld')}' 2>/dev/null; then
  '${realBin}' "$@" > /dev/null
  exec sleep 30
fi
exec '${realBin}' "$@"
`);
    chmodSync(withholding, 0o755);
    const syncCore = { bin: withholding, env: hcControlEnv(env, hcCorePaths(env, { core })), socket: core.socket };
    const ran = runHcTerminalSync(syncCore, {
      argv: ['/bin/sh', '-c', 'sleep 300'],
      name: target.sessionName,
      cwd: root,
      labels: { botmux: '1', botmux_sid: sid },
      no_parent: true,
      no_notify: true,
    }, 3_000);
    const named = (): string[] => (JSON.parse(hc(['--json', 'ls', '--all']).stdout).terminals as Array<{ name: string; address: string }>)
      .filter(t => t.name === target.sessionName)
      .map(t => t.address);
    try {
      expect(ran.ok).toBe(true);
      expect(named()).toEqual([ran.ok ? ran.value.address : '']);
    } finally {
      for (const address of named()) {
        hc(['--json', 'kill', address]);
        hc(['--json', 'rm', address]);
      }
    }
  }, 60_000);

  it('counts a core stop as the server going away', async () => {
    const { session } = await started();
    const stopped = hc(['server', 'stop']);
    expect(stopped.status, stopped.stderr).toBe(0);
    await until(() => expect(session.exits).toHaveLength(1));
    expect(session.backend.exitedBecauseServerReplaced()).toBe(true);
  }, 60_000);
});
