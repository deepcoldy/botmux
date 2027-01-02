import { describe, expect, it } from 'vitest';
import { processDisplayName, processLockReason, type ProcessFacts, type ProtectionContext } from '../src/core/overload-process-guard.js';

const ctx: ProtectionContext = {
  selfPid: 500,
  selfUid: 0,
  ancestors: new Set([400, 300]),
  fleetPids: new Set([600, 601]),
  pluginPids: new Set([700, 701]),
};
const vitest: ProcessFacts = {
  pid: 9000, uid: 0, comm: 'node', executable: '/usr/local/bin/node',
  argv: ['/usr/local/bin/node', '/repo/node_modules/vitest/dist/workers/forks.js'],
};
const lock = (p: Partial<ProcessFacts>, c: Partial<ProtectionContext> = {}, platform: NodeJS.Platform = 'linux') =>
  processLockReason({ ...vitest, ...p }, { ...ctx, ...c }, platform);

describe('processes that may never be ended from the card', () => {
  it('allows an ordinary build or test process', () => {
    expect(lock({})).toBeUndefined();
    expect(lock({ comm: 'python3', executable: '/usr/bin/python3.11', argv: ['python3', 'train.py'] })).toBeUndefined();
  });

  it.each<[string, Partial<ProcessFacts>]>([
    ['pid 1', { pid: 1 }],
    ['pid 0', { pid: 0 }],
    ['a negative pid (a process group to kill(2))', { pid: -9000 }],
    ['a kernel thread', { kernelThread: true }],
    ['this daemon', { pid: 500 }],
    ['an ancestor of this daemon', { pid: 300 }],
    ['a registered fleet process', { pid: 601 }],
    ['a plugin service', { pid: 701 }],
    ['systemd', { comm: 'systemd-journal', executable: '/usr/lib/systemd/systemd-journald' }],
    ['sshd session', { comm: 'sshd-session', executable: '/usr/libexec/openssh/sshd-session' }],
    ['dockerd', { comm: 'dockerd', executable: '/usr/bin/dockerd' }],
    ['containerd shim', { comm: 'containerd-shim', executable: '/usr/bin/containerd-shim-runc-v2' }],
    ['anything under /usr/sbin', { comm: 'whatever', executable: '/usr/sbin/whatever' }],
    ['the tmux server', { comm: 'tmux: server', executable: '/usr/bin/tmux' }],
    ['a renamed comm over a protected binary', { comm: 'x', executable: '/opt/bin/dockerd' }],
    ['a replaced binary', { comm: 'x', executable: '/opt/bin/containerd (deleted)' }],
    ['the init of a container', { comm: 'tini', executable: '/usr/bin/tini', argv: ['tini', '--', 'node'] }],
    ['the PM2 daemon', { comm: 'PM2 v5.3.0: God', argv: ['PM2 v5.3.0: God Daemon (/root/.pm2)'] }],
  ])('locks %s', (_name, p) => {
    expect(lock(p)).toBeTruthy();
  });

  it.each([
    ['supervisor', ['node', '/app/dist/index-supervisor.js']],
    ['daemon', ['node', '--max-old-space-size=4096', '/app/dist/index-daemon.js']],
    ['daemon from a source checkout', ['bun', 'src/index-daemon.ts']],
    ['dashboard', ['node', '/app/dist/index-dashboard.js']],
    ['topic indexer', ['/opt/botmux', '__topic-indexer']],
    ['compiled daemon', ['/opt/botmux', '__daemon']],
    ['plugin supervisor', ['/opt/botmux', '__plugin-supervisor']],
    ['session worker', ['node', '--import', 'file:///app/dist/worker-ipc-preload.js', '/app/dist/worker.js']],
    ['compiled session worker', ['/opt/botmux', '__worker']],
  ])('recognises a Botmux %s that no registry lists', (_name, argv) => {
    expect(lock({ comm: 'node', argv })).toMatch(/Botmux/);
  });

  it('locks macOS system processes by name and path', () => {
    expect(lock({ comm: 'WindowServer', executable: '/System/Library/WindowServer' }, {}, 'darwin')).toBeTruthy();
    expect(lock({ comm: 'launchd', executable: '/sbin/launchd' }, {}, 'darwin')).toBeTruthy();
    expect(lock({ comm: 'mds', executable: '/System/Library/mds' }, {}, 'darwin')).toBeTruthy();
    expect(lock({ comm: 'Google Chrome', executable: '/Applications/Google Chrome', argv: ['chrome'] }, {}, 'darwin')).toBeUndefined();
  });

  it('fails closed when a fact could not be read', () => {
    expect(lock({ argv: undefined })).toBeTruthy();
    expect(lock({ argv: [] })).toBeTruthy();
    // No executable ⇒ the system paths were never checked (a container without CAP_SYS_PTRACE).
    expect(lock({ executable: undefined, argv: ['/usr/sbin/acpid'] })).toBeTruthy();
    expect(lock({ uid: undefined }, { selfUid: 1000 })).toBeTruthy();
  });

  it('restricts a non-root daemon to its own processes', () => {
    expect(lock({ uid: 1000 }, { selfUid: 1000 })).toBeUndefined();
    expect(lock({ uid: 1001 }, { selfUid: 1000 })).toBeTruthy();
    expect(lock({ uid: 1001 }, { selfUid: 0 })).toBeUndefined();
  });
});

describe('process names shown on the card', () => {
  const name = (argv: string[] | undefined, comm = 'node') => processDisplayName({ comm, executable: `/usr/bin/${comm}`, argv });

  it.each([
    [['node', '/repo/node_modules/vitest/vitest.mjs', 'run'], 'vitest'],
    [['node', '/repo/node_modules/vitest/node_modules/tinypool/dist/process.js'], 'vitest'],
    [['node', '/repo/node_modules/typescript/lib/tsc.js', '-p', '.'], 'tsc'],
    [['node', '--import', '/repo/node_modules/tsx/dist/loader.mjs', '/repo/node_modules/.bin/eslint'], 'eslint'],
  ])('names the tool a runtime is running (%j)', (argv, expected) => {
    expect(name(argv)).toBe(expected);
  });

  it('names python modules and bun test, and falls back to the runtime', () => {
    expect(name(['python3', '-m', 'pytest', '-q'], 'python3')).toBe('pytest');
    expect(name(['bun', 'test', 'a.test.ts'], 'bun')).toBe('bun test');
    expect(name(['python3', 'train.py'], 'python3')).toBe('python3');
    expect(name(undefined)).toBe('node');
    expect(processDisplayName({ comm: 'MainThread', executable: '/usr/bin/node', argv: undefined })).toBe('node');
  });

  it('does not trust a rewritten comm that differs from the executable', () => {
    const secretTitle = 'deploy token abc123';
    expect(processDisplayName({ comm: secretTitle, executable: '/usr/bin/node', argv: ['node', 'server.js'] })).toBe('node');
    expect(processDisplayName({ comm: secretTitle, executable: '/opt/acme/server', argv: ['server'] })).toBe('server');
    expect(processDisplayName({ comm: secretTitle, argv: undefined })).toBe('未知进程');
    // A fixed tool name and a comm that agrees with the executable remain useful.
    expect(processDisplayName({ comm: 'vitest', executable: '/usr/bin/node', argv: undefined })).toBe('vitest');
    expect(processDisplayName({ comm: 'customd', executable: '/opt/customd', argv: ['customd'] })).toBe('customd');
  });

  it('never copies command-line text', () => {
    const secret = 'sk-live-0123456789abcdef';
    for (const argv of [
      ['node', `/home/alice/${secret}/server.js`],
      ['node', '-e', `fetch("https://x/?token=${secret}")`],
      ['node', 'server.js', '--token', secret],
      ['node', `--token=${secret}`],
      ['python3', '-c', secret],
      ['python3', '-m', secret],
      ['bash', '-lc', `PASSWORD=${secret} make`],
      [`node ${secret}`],
    ]) {
      const shown = name(argv, argv[0].split(' ')[0]);
      expect(shown).toMatch(/^(node|python3|bash)$/);
    }
  });
});
