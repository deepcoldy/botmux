import { beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverAdoptableZellijSessions, validateZellijAdoptTarget } from '../src/core/zellij-adopt-discovery.js';

const tree = vi.hoisted(() => new Map<number, { comm: string; argv?: string[]; children?: number[]; exeName?: string }>());
vi.mock('../src/core/session-discovery.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/session-discovery.js')>(),
  readComm: (pid: number) => tree.get(pid)?.comm,
  readCmdline: (pid: number) => tree.get(pid)?.argv ?? [],
  readCwd: (pid: number) => '/work/' + pid,
  getChildPids: (pid: number) => tree.get(pid)?.children ?? [],
  readProcessStartTime: () => undefined,
  traexLiveTitle: () => undefined,
  readLoadedExecutableBasename: (pid: number) => tree.get(pid)?.exeName,
}));
vi.mock('../src/services/traex-transcript.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/traex-transcript.js')>(),
  findTraexRolloutByPid: (pid: number) => ({ cliSessionId: 'sid-' + pid }),
}));
vi.mock('../src/core/zellij-session-discovery.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/zellij-session-discovery.js')>(),
  listLiveSessions: () => ['user-session'],
}));
vi.mock('../src/adapters/backend/zellij-backend.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/adapters/backend/zellij-backend.js')>(),
  findServerPid: () => 100,
}));
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  execFileSync: () => JSON.stringify([{ id: 1, is_plugin: false, pane_columns: 120, pane_rows: 40 }]),
}));

describe('Zellij TraeX adopt discovery', () => {
  beforeEach(() => {
    tree.clear();
    tree.set(100, { comm: 'zellij', children: [200] });
    tree.set(200, { comm: 'zsh', children: [250] });
    tree.set(250, { comm: 'node', argv: ['node', '/bin/traex'], children: [300] });
    tree.set(300, { comm: 'traex', exeName: 'traex', children: [301] });
    tree.set(301, { comm: 'traex', exeName: 'traex' });
  });

  it('collapses the launcher onto the native interactive root, even with a nested agent', () => {
    expect(discoverAdoptableZellijSessions('traex')).toMatchObject([
      { cliPid: 300, cwd: '/work/300', sessionId: 'sid-300', zellijPaneId: 'terminal_1' },
    ]);
    expect(discoverAdoptableZellijSessions()).toMatchObject([{ cliPid: 300, cliId: 'traex' }]);
    expect(validateZellijAdoptTarget('user-session', 'terminal_1', 300, 'traex')).toBe(true);
    expect(validateZellijAdoptTarget('user-session', 'terminal_1', 301, 'traex')).toBe(false);
  });

  it('refuses an ambiguous traecli title instead of adopting its nested agent', () => {
    tree.set(300, { comm: 'traecli', children: [301] });
    expect(discoverAdoptableZellijSessions('traex')).toEqual([]);
    expect(discoverAdoptableZellijSessions()).toMatchObject([{ cliPid: 300, cliId: 'coco' }]);
    expect(validateZellijAdoptTarget('user-session', 'terminal_1', 301, 'traex')).toBe(false);
  });
  it('keeps a verified native parent when its child has an unresolved title', () => {
    tree.set(301, { comm: 'traecli' });
    expect(discoverAdoptableZellijSessions('traex')).toMatchObject([{ cliPid: 300 }]);
    expect(validateZellijAdoptTarget('user-session', 'terminal_1', 300, 'traex')).toBe(true);
  });

  it('keeps independently classified descendants and native roots on a sibling branch', () => {
    tree.set(301, { comm: 'pi' });
    tree.set(250, { comm: 'node', argv: ['node', '/bin/traex'], children: [275, 300] });
    tree.set(275, { comm: 'traecli' });
    expect(discoverAdoptableZellijSessions('pi')).toMatchObject([{ cliPid: 301 }]);
    expect(discoverAdoptableZellijSessions('traex')).toMatchObject([{ cliPid: 300 }]);
  });

  it('does not mistake a same-named shell launcher for the native interactive root', () => {
    // A wrapper script whose FILE is named `traex` reports comm=traex on Linux
    // (the shebang process is named after the script basename), but its loaded
    // image is the interpreter; the real native child also reports comm=traex.
    tree.set(250, {
      comm: 'traex',
      argv: ['/bin/sh', '/opt/wrappers/traex'],
      exeName: 'dash',
      children: [300],
    });
    tree.set(300, { comm: 'traex', argv: ['/opt/traex/current/traex'], exeName: 'traex' });
    tree.delete(301);
    expect(discoverAdoptableZellijSessions('traex')).toMatchObject([
      { cliPid: 300, cwd: '/work/300', sessionId: 'sid-300', zellijPaneId: 'terminal_1' },
    ]);
    expect(discoverAdoptableZellijSessions()).toMatchObject([{ cliPid: 300, cliId: 'traex' }]);
    expect(validateZellijAdoptTarget('user-session', 'terminal_1', 300, 'traex')).toBe(true);
    expect(validateZellijAdoptTarget('user-session', 'terminal_1', 250, 'traex')).toBe(false);
  });

  it('keeps the native root in a three-layer same-comm chain: script launcher, root, subagent', () => {
    tree.set(250, {
      comm: 'traex',
      argv: ['/bin/bash', '/opt/wrappers/traex'],
      exeName: 'bash',
      children: [300],
    });
    tree.set(300, { comm: 'traex', exeName: 'traex', children: [301] });
    tree.set(301, { comm: 'traex', exeName: 'traex' });
    expect(discoverAdoptableZellijSessions('traex')).toMatchObject([{ cliPid: 300 }]);
    expect(validateZellijAdoptTarget('user-session', 'terminal_1', 300, 'traex')).toBe(true);
    expect(validateZellijAdoptTarget('user-session', 'terminal_1', 250, 'traex')).toBe(false);
    expect(validateZellijAdoptTarget('user-session', 'terminal_1', 301, 'traex')).toBe(false);
  });

  it('falls back to comm trust when the loaded executable identity is unreadable', () => {
    // Inspection unavailable (process exited mid-scan / denied / no fallback):
    // preserve the root-vs-subagent behavior instead of disabling the fix.
    tree.set(300, { comm: 'traex', children: [301] });
    tree.set(301, { comm: 'traex' });
    expect(discoverAdoptableZellijSessions('traex')).toMatchObject([{ cliPid: 300 }]);
  });

  it('refuses a same-named shell launcher when the loaded image is unreadable but argv proves the wrapper', () => {
    // Review R2 blocker (review 6180263135): exe inspection fails for the
    // launcher, but its cmdline starts with the interpreter. The verified
    // native child must be selected; the launcher must not be discoverable or
    // validatable as the adopt target.
    tree.set(250, {
      comm: 'traex',
      argv: ['/bin/sh', '/opt/wrappers/traex'],
      children: [300],
    });
    tree.set(300, { comm: 'traex', argv: ['/opt/traex/current/traex'], exeName: 'traex' });
    tree.delete(301);
    expect(discoverAdoptableZellijSessions('traex')).toMatchObject([
      { cliPid: 300, cwd: '/work/300', sessionId: 'sid-300', zellijPaneId: 'terminal_1' },
    ]);
    expect(discoverAdoptableZellijSessions()).toMatchObject([{ cliPid: 300, cliId: 'traex' }]);
    expect(validateZellijAdoptTarget('user-session', 'terminal_1', 300, 'traex')).toBe(true);
    expect(validateZellijAdoptTarget('user-session', 'terminal_1', 250, 'traex')).toBe(false);
  });

  it('prefers a verified-native descendant over an unverified same-comm ancestor without wrapper argv', () => {
    // Residual chain ambiguity: the top same-comm node has neither a readable
    // image nor interpreter argv (unknown tier), while its child is a verified
    // native TRAE. The verified child is the root; the unknown ancestor is
    // folded as a launcher by the final ancestor collapse.
    tree.set(250, { comm: 'traex', children: [300] });
    tree.set(300, { comm: 'traex', exeName: 'traex' });
    tree.delete(301);
    expect(discoverAdoptableZellijSessions('traex')).toMatchObject([{ cliPid: 300 }]);
    expect(validateZellijAdoptTarget('user-session', 'terminal_1', 300, 'traex')).toBe(true);
    expect(validateZellijAdoptTarget('user-session', 'terminal_1', 250, 'traex')).toBe(false);
  });

  it('folds an argv-proven interpreter launcher onto the deeper candidate when images are unreadable', () => {
    // Both loaded images are unreadable; the top node's argv proves an
    // interpreter wrapper. It must not be promoted to root; the deeper
    // comm-TRAE chain keeps its shallowest candidate (root over subagent).
    tree.set(250, {
      comm: 'traex',
      argv: ['/bin/sh', '/opt/wrappers/traex'],
      children: [300],
    });
    tree.set(300, { comm: 'traex', children: [301] });
    tree.set(301, { comm: 'traex' });
    expect(discoverAdoptableZellijSessions('traex')).toMatchObject([{ cliPid: 300 }]);
    expect(validateZellijAdoptTarget('user-session', 'terminal_1', 300, 'traex')).toBe(true);
    expect(validateZellijAdoptTarget('user-session', 'terminal_1', 250, 'traex')).toBe(false);
  });

  it('recognises the interpreter through an /usr/bin/env argv prefix', () => {
    // `#!/usr/bin/env bash` wrapper: cmdline is ['/usr/bin/env', 'bash', script].
    tree.set(250, {
      comm: 'traex',
      argv: ['/usr/bin/env', 'bash', '/opt/wrappers/traex'],
      children: [300],
    });
    tree.set(300, { comm: 'traex', exeName: 'traex' });
    tree.delete(301);
    expect(discoverAdoptableZellijSessions('traex')).toMatchObject([{ cliPid: 300 }]);
    expect(validateZellijAdoptTarget('user-session', 'terminal_1', 250, 'traex')).toBe(false);
  });
});
