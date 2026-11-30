import { beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverAdoptableZellijSessions, validateZellijAdoptTarget } from '../src/core/zellij-adopt-discovery.js';

const tree = vi.hoisted(() => new Map<number, { comm: string; argv?: string[]; children?: number[] }>());
vi.mock('../src/core/session-discovery.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/session-discovery.js')>(),
  readComm: (pid: number) => tree.get(pid)?.comm,
  readCmdline: (pid: number) => tree.get(pid)?.argv ?? [],
  readCwd: (pid: number) => '/work/' + pid,
  getChildPids: (pid: number) => tree.get(pid)?.children ?? [],
  readProcessStartTime: () => undefined,
  traexLiveTitle: () => undefined,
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
    tree.set(300, { comm: 'traex', children: [301] });
    tree.set(301, { comm: 'traex' });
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
});
