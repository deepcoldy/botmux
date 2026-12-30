import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { codexRouteArgs } from '../src/services/codex-route-args.js';
import { describe, it, expect, vi, beforeEach, onTestFinished } from 'vitest';

// The fresh-launch validation hook must run on the authoritative fresh branch
// (including a predicted-reattach downgrade) and abort before pty.spawn.
const spawnMock = vi.fn(() => ({
  on: vi.fn(), once: vi.fn(), kill: vi.fn(), pid: 1234,
}));
vi.mock('../src/utils/pty.js', () => ({
  spawn: (...a: unknown[]) => spawnMock(...a),
}));

import { ZellijBackend } from '../src/adapters/backend/zellij-backend.js';

describe('ZellijBackend validateFreshLaunch hook', () => {
  beforeEach(() => {
    spawnMock.mockClear();
    vi.restoreAllMocks();
    vi.spyOn(ZellijBackend, 'hasSession').mockReturnValue(false);
    vi.spyOn(ZellijBackend, 'probeSession').mockReturnValue('missing' as never);
  });

  it('invokes the hook on a fresh spawn and aborts before pty.spawn when it throws', () => {
    const backend = new ZellijBackend('bmx-hook-test', { ownsSession: true, isReattach: false });
    const hook = vi.fn(() => { throw new Error('Unsupported --extension path(s): /tmp/evil.js'); });
    expect(() => backend.spawn('/usr/bin/pi', ['--extension', '/tmp/evil.js'], {
      cwd: '/tmp', cols: 80, rows: 24, env: {}, validateFreshLaunch: hook,
    })).toThrow(/Unsupported --extension/);
    expect(hook).toHaveBeenCalledTimes(1);
    expect(hook.mock.calls[0]![0].args).toEqual(['--extension', '/tmp/evil.js']);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('passes the alternate Codex URL, credential reference and catalog to a fresh downgrade', () => {
    const home = mkdtempSync(join(tmpdir(), 'zellij-route-'));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    writeFileSync(join(home, 'config.toml'), 'model_provider="main"\n[model_providers.main]\nwire_api="responses"\nauth={command="cat",args=["default.key"]}\n');
    writeFileSync(join(home, 'botmux-route.key'), 'fixture');
    writeFileSync(join(home, 'botmux-route-models.json'), '{}');
    const route = { model: 'extra/model', provider: 'main', port: 9123 };
    const backend = new ZellijBackend('bmx-codex-flip', {
      ownsSession: true, isReattach: true, reattachDecision: 'frozen',
    });
    const hook = vi.fn();
    backend.spawn('codex', [...codexRouteArgs(route, home), '--model', route.model], {
      cwd: home, cols: 80, rows: 24, env: {}, validateFreshLaunch: hook,
    });
    expect(hook.mock.calls[0][0].args).toEqual(expect.arrayContaining([
      'model_providers.main.base_url="http://127.0.0.1:9123/v1"',
      'model_providers.main.auth.args=' + JSON.stringify([join(home, 'botmux-route.key')]),
      'model_catalog_json=' + JSON.stringify(join(home, 'botmux-route-models.json')), route.model,
    ]));
  });

  it('runs the hook for a predicted-reattach that authoritatively downgrades to fresh', () => {
    // Predicted reattach=true, but the frozen probe reports the session missing
    // -> Zellij downgrades to a fresh --new-session-with-layout spawn. The hook
    // must still fire on that fresh branch.
    const backend = new ZellijBackend('bmx-hook-flip', {
      ownsSession: true, isReattach: true, reattachDecision: 'frozen',
    });
    const hook = vi.fn();
    backend.spawn('/usr/bin/pi', ['--version'], {
      cwd: '/tmp', cols: 80, rows: 24, env: {}, validateFreshLaunch: hook,
    });
    expect(hook).toHaveBeenCalledTimes(1);
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });
});
