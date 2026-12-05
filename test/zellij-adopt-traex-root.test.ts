import { beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverAdoptableZellijSessions, resolveZellijAdoptTargetForRestore, validateZellijAdoptTarget } from '../src/core/zellij-adopt-discovery.js';

const tree = vi.hoisted(() => new Map<number, { comm?: string; argv?: string[]; children?: number[]; exeName?: string }>());
const zellijProbe = vi.hoisted(() => ({
  sessionState: 'exists' as 'exists' | 'missing' | 'unknown',
  serverPid: 100 as number | null,
  panes: [] as any[],
  failListPanes: false,
}));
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
  findServerPid: () => zellijProbe.serverPid,
  ZellijBackend: { probeSession: () => zellijProbe.sessionState },
}));
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  execFileSync: () => {
    if (zellijProbe.failListPanes) throw new Error('temporary zellij IPC failure');
    return JSON.stringify(zellijProbe.panes);
  },
}));

describe('Zellij TraeX adopt discovery', () => {
  beforeEach(() => {
    zellijProbe.sessionState = 'exists';
    zellijProbe.serverPid = 100;
    zellijProbe.panes = [{ id: 1, is_plugin: false, pane_columns: 120, pane_rows: 40 }];
    zellijProbe.failListPanes = false;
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

  it('refuses an ambiguous unknown-to-native chain instead of guessing launcher or root', () => {
    // The unknown ancestor can be a same-named launcher above the real root, or
    // the real root above a readable subagent. Neither deep nor shallow selection
    // is safe without positive wrapper/native evidence for that ancestor.
    tree.set(250, { comm: 'traex', children: [300] });
    tree.set(300, { comm: 'traex', exeName: 'traex' });
    tree.delete(301);
    expect(discoverAdoptableZellijSessions('traex')).toEqual([]);
    expect(validateZellijAdoptTarget('user-session', 'terminal_1', 300, 'traex')).toBe(false);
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
    // All loaded images are unavailable, so only the env prefix distinguishes
    // the wrapper from the unknown root/subagent chain below it.
    tree.set(250, {
      comm: 'traex',
      argv: ['/usr/bin/env', 'bash', '/opt/wrappers/traex'],
      children: [300],
    });
    tree.set(300, { comm: 'traex', children: [301] });
    tree.set(301, { comm: 'traex' });
    expect(discoverAdoptableZellijSessions('traex')).toMatchObject([{ cliPid: 300 }]);
    expect(validateZellijAdoptTarget('user-session', 'terminal_1', 250, 'traex')).toBe(false);
    expect(validateZellijAdoptTarget('user-session', 'terminal_1', 301, 'traex')).toBe(false);
  });

  it('refuses an unreadable real root above a readable subagent without reviving its launcher', () => {
    tree.set(300, { comm: 'traex', children: [301] });
    tree.set(301, { comm: 'traex', exeName: 'traex' });
    expect(discoverAdoptableZellijSessions('traex')).toEqual([]);
    expect(validateZellijAdoptTarget('user-session', 'terminal_1', 250, 'traex')).toBe(false);
    expect(validateZellijAdoptTarget('user-session', 'terminal_1', 300, 'traex')).toBe(false);
    expect(validateZellijAdoptTarget('user-session', 'terminal_1', 301, 'traex')).toBe(false);
  });

  it('keeps a verified sibling root while refusing an independent ambiguous branch', () => {
    tree.set(250, { comm: 'node', argv: ['node', '/bin/traex'], children: [275, 300] });
    tree.set(275, { comm: 'traex', children: [276] });
    tree.set(276, { comm: 'traex', exeName: 'traex' });
    expect(discoverAdoptableZellijSessions('traex')).toMatchObject([{ cliPid: 300 }]);
    expect(validateZellijAdoptTarget('user-session', 'terminal_1', 300, 'traex')).toBe(true);
    expect(validateZellijAdoptTarget('user-session', 'terminal_1', 275, 'traex')).toBe(false);
    expect(validateZellijAdoptTarget('user-session', 'terminal_1', 276, 'traex')).toBe(false);
  });

  it('migrates a live legacy subagent pid to the current root during restore', () => {
    expect(resolveZellijAdoptTargetForRestore('user-session', 'terminal_1', 300, 'traex')).toEqual({ status: 'alive' });
    expect(resolveZellijAdoptTargetForRestore('user-session', 'terminal_1', 301, 'traex')).toMatchObject({
      status: 'migrated',
      target: { cliPid: 300, cliId: 'traex', cwd: '/work/300', sessionId: 'sid-300' },
    });
  });

  it('keeps a live legacy pid inconclusive when its chain is still ambiguous', () => {
    tree.set(300, { comm: 'traex', children: [301] });
    tree.set(301, { comm: 'traex', exeName: 'traex' });
    expect(resolveZellijAdoptTargetForRestore('user-session', 'terminal_1', 301, 'traex')).toEqual({ status: 'unknown' });
  });

  it.each(['server', 'panes', 'comm'])('keeps restore inconclusive when the %s probe is unavailable', failure => {
    if (failure === 'server') zellijProbe.serverPid = null;
    if (failure === 'panes') zellijProbe.failListPanes = true;
    if (failure === 'comm') tree.set(301, { comm: undefined, exeName: 'traex' });
    expect(resolveZellijAdoptTargetForRestore('user-session', 'terminal_1', 301, 'traex')).toEqual({ status: 'unknown' });
  });

  it.each(['unknown', 'missing'] as const)('preserves the authoritative session probe state: %s', sessionState => {
    zellijProbe.sessionState = sessionState;
    expect(resolveZellijAdoptTargetForRestore('user-session', 'terminal_1', 301, 'traex')).toEqual({ status: sessionState });
  });

  it('never migrates a live pid from another pane, but still migrates within its own pane', () => {
    zellijProbe.panes = [
      { id: 1, is_plugin: false, pane_columns: 120, pane_rows: 40 },
      { id: 2, is_plugin: false, pane_columns: 100, pane_rows: 30 },
    ];
    tree.set(100, { comm: 'zellij', children: [200, 400] });
    tree.set(400, { comm: 'zsh', children: [500] });
    tree.set(500, { comm: 'traex', exeName: 'traex', children: [501] });
    tree.set(501, { comm: 'traex', exeName: 'traex' });
    expect(resolveZellijAdoptTargetForRestore('user-session', 'terminal_1', 501, 'traex')).toEqual({ status: 'unknown' });
    expect(resolveZellijAdoptTargetForRestore('user-session', 'terminal_1', 500, 'traex')).toEqual({ status: 'unknown' });
    expect(resolveZellijAdoptTargetForRestore('user-session', 'terminal_2', 501, 'traex')).toMatchObject({
      status: 'migrated', target: { cliPid: 500, zellijPaneId: 'terminal_2', paneCols: 100, paneRows: 30 },
    });
  });

  it('migrates within the matching sibling lineage when one pane has independent roots', () => {
    tree.set(200, { comm: 'zsh', children: [250, 650] });
    tree.set(650, { comm: 'node', argv: ['node', '/bin/traex'], children: [600] });
    tree.set(600, { comm: 'traex', exeName: 'traex', children: [601] });
    tree.set(601, { comm: 'traex', exeName: 'traex' });
    expect(resolveZellijAdoptTargetForRestore('user-session', 'terminal_1', 601, 'traex')).toMatchObject({
      status: 'migrated', target: { cliPid: 600, sessionId: 'sid-600' },
    });
  });

  it('reports an exited legacy pid as missing during restore', () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation((() => {
      const err: any = new Error('no such process');
      err.code = 'ESRCH';
      throw err;
    }) as any);
    try {
      expect(resolveZellijAdoptTargetForRestore('user-session', 'terminal_1', 999, 'traex')).toEqual({ status: 'missing' });
    } finally {
      kill.mockRestore();
    }
  });
});
