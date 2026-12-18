/**
 * Worker-side fold of the daemon's latest launch settings into lastInitConfig
 * before an in-worker respawn (restart IPC, or a message to a crash-parked worker).
 */
import { describe, expect, it } from 'vitest';
import { applyRespawnConfigPatch, respawnConfigPatchFromMessage, type RespawnPatchTarget } from '../src/core/respawn-config-patch.js';

type Cfg = RespawnPatchTarget & { nativeSessionTitle?: string; reasoningEffort?: string; cliId: string };

function forkSnapshot(): Cfg {
  return {
    cliId: 'claude-code',
    workingDir: '/repo',
    startupCommands: ['/effort max', '/effort ultracode'],
    launchShell: 'zsh',
    model: 'opus',
    env: { A: '1' },
    larkToolBinding: true,
    reasoningEffort: 'high',
    nativeSessionTitle: '用户手动改的名字',
  };
}

describe('applyRespawnConfigPatch', () => {
  it('applies, clears, and preserves a carried context variant before restart', () => {
    const cfg: Cfg = { ...forkSnapshot(), cliId: 'traex', modelBackendVariant: 'max' };
    applyRespawnConfigPatch(cfg, { modelBackendVariant: 'standard' });
    expect(cfg.modelBackendVariant).toBe('standard');
    applyRespawnConfigPatch(cfg, {});
    expect(cfg.modelBackendVariant).toBe('standard');
    applyRespawnConfigPatch(cfg, { modelBackendVariant: null });
    expect(cfg.modelBackendVariant).toBeUndefined();
  });

  it('carries context variants only when an ordinary message will respawn a parked worker', () => {
    const cfg: Cfg = { ...forkSnapshot(), cliId: 'traex', modelBackendVariant: 'max' };
    applyRespawnConfigPatch(cfg, respawnConfigPatchFromMessage({ modelBackendVariant: 'standard' }, false));
    expect(cfg.modelBackendVariant).toBe('max');
    applyRespawnConfigPatch(cfg, respawnConfigPatchFromMessage({ modelBackendVariant: 'standard' }, true));
    expect(cfg.modelBackendVariant).toBe('standard');
  });

  it('updates both CLI identity switches on an in-worker respawn', () => {
    const cfg = forkSnapshot();
    cfg.triggerUserAuth = { enabled: true, tools: ['lark-cli', 'bytedcli'] };
    applyRespawnConfigPatch(cfg, { larkToolBinding: false, triggerUserAuth: { enabled: false, tools: [] } });
    expect(cfg.larkToolBinding).toBe(false);
    expect(cfg.triggerUserAuth?.enabled).toBe(false);
    applyRespawnConfigPatch(cfg, { triggerUserAuth: null });
    expect(cfg.triggerUserAuth).toBeUndefined();
    applyRespawnConfigPatch(cfg, { triggerUserAuth: { enabled: true, tools: ['bytedcli'] } });
    applyRespawnConfigPatch(cfg, {});
    expect(cfg.triggerUserAuth?.tools).toEqual(['bytedcli']);
  });

  it('replaces the fork-time startup commands with the carried ones', () => {
    const cfg = forkSnapshot();
    const result = applyRespawnConfigPatch(cfg, { startupCommands: ['/effort xhigh'] });
    expect(cfg.startupCommands).toEqual(['/effort xhigh']);
    expect(result.startupCommandsChanged).toBe(true);
  });

  it('null clears them, an empty list clears them, undefined keeps the snapshot', () => {
    const cleared = forkSnapshot();
    applyRespawnConfigPatch(cleared, { startupCommands: null, launchShell: null });
    expect(cleared.startupCommands).toBeUndefined();
    expect(cleared.launchShell).toBeUndefined();

    const empty = forkSnapshot();
    applyRespawnConfigPatch(empty, { startupCommands: [] });
    expect(empty.startupCommands).toBeUndefined();

    const kept = forkSnapshot();
    const result = applyRespawnConfigPatch(kept, {});
    expect(kept).toEqual(forkSnapshot());
    expect(result).toEqual({ traexReconfigure: false, startupCommandsChanged: false });
  });

  it('reports no change when the carried commands equal the snapshot', () => {
    const cfg = forkSnapshot();
    expect(applyRespawnConfigPatch(cfg, { startupCommands: ['/effort max', '/effort ultracode'] }).startupCommandsChanged).toBe(false);
  });

  it('does not alias the carried array', () => {
    const cfg = forkSnapshot();
    const carried = ['/effort xhigh'];
    applyRespawnConfigPatch(cfg, { startupCommands: carried });
    carried.push('/model sonnet');
    expect(cfg.startupCommands).toEqual(['/effort xhigh']);
  });

  it('every carried field follows the tri-state contract', () => {
    // (That /rename is never replayed is guarded end-to-end in
    // worker-restart-startup-commands.integration.test.ts.)
    const cfg = forkSnapshot();
    applyRespawnConfigPatch(cfg, {
      startupCommands: ['/effort xhigh'], launchShell: 'bash', model: 'sonnet', env: null,
      envUnset: ['X'], envFingerprint: 'fp', larkToolBinding: null, workingDir: '/repo2', codexRpcInput: false,
    });
    expect(cfg).toMatchObject({
      startupCommands: ['/effort xhigh'], launchShell: 'bash', model: 'sonnet', env: undefined,
      envUnset: ['X'], envFingerprint: 'fp', larkToolBinding: false, workingDir: '/repo2', codexRpcInput: false,
    });
  });

  it('a carried replyDelivery replaces the fork-time one; an absent one keeps it', () => {
    const cfg: Cfg = { ...forkSnapshot(), replyDelivery: 'transcript' };
    applyRespawnConfigPatch(cfg, {});
    expect(cfg.replyDelivery).toBe('transcript');
    applyRespawnConfigPatch(cfg, { replyDelivery: 'send' });
    expect(cfg.replyDelivery).toBe('send');
    applyRespawnConfigPatch(cfg, { replyDelivery: 'transcript' });
    expect(cfg.replyDelivery).toBe('transcript');
  });

  it('qoderPermissionMode follows the tri-state contract so /restart picks up the latest mode', () => {
    // Fork-time snapshot carried the old yolo; a /botconfig change to acceptEdits
    // must ride the restart patch and replace it.
    const cfg: Cfg = { ...forkSnapshot(), cliId: 'qodercli', qoderPermissionMode: 'yolo' };
    applyRespawnConfigPatch(cfg, { qoderPermissionMode: 'acceptEdits' });
    expect(cfg.qoderPermissionMode).toBe('acceptEdits');
    // null explicitly clears the snapshot back to legacy resolution.
    applyRespawnConfigPatch(cfg, { qoderPermissionMode: null });
    expect(cfg.qoderPermissionMode).toBeUndefined();
    // undefined (older daemon / lookup failure) keeps the existing snapshot.
    cfg.qoderPermissionMode = 'auto';
    applyRespawnConfigPatch(cfg, {});
    expect(cfg.qoderPermissionMode).toBe('auto');
  });

  it('refreshes disableCliBypass and composes with a cleared qoder mode (both directions)', () => {
    // Fork snapshot: bypass false + yolo. Clearing the mode must not re-emit yolo
    // against a stale false bypass; the restart patch carries fresh bypass=true.
    const secured: Cfg = { ...forkSnapshot(), cliId: 'qodercli', qoderPermissionMode: 'yolo', disableCliBypass: false };
    applyRespawnConfigPatch(secured, { qoderPermissionMode: null, disableCliBypass: true });
    expect(secured.qoderPermissionMode).toBeUndefined();
    expect(secured.disableCliBypass).toBe(true);

    // Reverse switch: stale true must not block a newly selected yolo.
    const opened: Cfg = { ...forkSnapshot(), cliId: 'qodercli', qoderPermissionMode: 'default', disableCliBypass: true };
    applyRespawnConfigPatch(opened, { qoderPermissionMode: 'yolo', disableCliBypass: false });
    expect(opened.qoderPermissionMode).toBe('yolo');
    expect(opened.disableCliBypass).toBe(false);

    // undefined keeps the snapshot.
    const untouched: Cfg = { ...forkSnapshot(), disableCliBypass: true };
    applyRespawnConfigPatch(untouched, {});
    expect(untouched.disableCliBypass).toBe(true);
  });

  it('an empty workingDir is ignored; traex reconfigure follows traexAutoModel or codexRpcInput', () => {
    const cfg = forkSnapshot();
    expect(applyRespawnConfigPatch(cfg, { workingDir: '' }).traexReconfigure).toBe(false);
    expect(cfg.workingDir).toBe('/repo');
    expect(applyRespawnConfigPatch(cfg, { codexRpcInput: true }).traexReconfigure).toBe(true);
    expect(applyRespawnConfigPatch(cfg, { traexAutoModel: null }).traexReconfigure).toBe(true);
  });
});

describe('respawnConfigPatchFromMessage', () => {
  it('crash-park 恢复消息携带并应用新 replyDelivery 与启动配置', () => {
    const cfg: Cfg = { ...forkSnapshot(), replyDelivery: 'send' };
    const patch = respawnConfigPatchFromMessage({
      model: 'sonnet', startupCommands: ['/effort low'], launchShell: 'bash', replyDelivery: 'transcript',
    }, true);
    applyRespawnConfigPatch(cfg, patch);
    expect(cfg).toMatchObject({
      model: 'sonnet', startupCommands: ['/effort low'], launchShell: 'bash', replyDelivery: 'transcript',
    });
  });

  it('crash-park 消息转发最新 Qoder 模式与 bypass；普通消息不转发这两个启动字段', () => {
    const parked = respawnConfigPatchFromMessage({
      qoderPermissionMode: 'acceptEdits', disableCliBypass: true,
    }, true);
    expect(parked.qoderPermissionMode).toBe('acceptEdits');
    expect(parked.disableCliBypass).toBe(true);
    const cfg: Cfg = { ...forkSnapshot(), cliId: 'qodercli', qoderPermissionMode: 'yolo', disableCliBypass: false };
    applyRespawnConfigPatch(cfg, parked);
    expect(cfg.qoderPermissionMode).toBe('acceptEdits');
    expect(cfg.disableCliBypass).toBe(true);

    const normal = respawnConfigPatchFromMessage({
      qoderPermissionMode: 'acceptEdits', disableCliBypass: true,
    }, false);
    expect(normal.qoderPermissionMode).toBeUndefined();
    expect(normal.disableCliBypass).toBeUndefined();
  });

  it('普通消息不得改变在跑 pane 的投递门控或启动配置', () => {
    const cfg: Cfg = { ...forkSnapshot(), replyDelivery: 'transcript' };
    const patch = respawnConfigPatchFromMessage({
      model: 'sonnet', startupCommands: ['/effort low'], launchShell: 'bash', replyDelivery: 'send',
    }, false);
    applyRespawnConfigPatch(cfg, patch);
    expect(cfg.model).toBe('sonnet');
    expect(cfg.replyDelivery).toBe('transcript');
    expect(cfg.startupCommands).toEqual(forkSnapshot().startupCommands);
    expect(cfg.launchShell).toBe(forkSnapshot().launchShell);
  });

  it('triggerUserAuth 与 model/binding 一样不受 parked 门控，并保留 null 清空语义', () => {
    const next = { enabled: false, tools: [] as string[] };
    for (const parked of [false, true]) {
      const cfg: Cfg = { ...forkSnapshot(), triggerUserAuth: { enabled: true, tools: ['bytedcli'] } };
      const patch = respawnConfigPatchFromMessage({ triggerUserAuth: next }, parked);
      expect(patch.triggerUserAuth).toBe(next);
      applyRespawnConfigPatch(cfg, patch);
      expect(cfg.triggerUserAuth).toEqual(next);
    }
    const cfg: Cfg = { ...forkSnapshot(), triggerUserAuth: { enabled: true, tools: ['bytedcli'] } };
    applyRespawnConfigPatch(cfg, respawnConfigPatchFromMessage({ triggerUserAuth: null }, false));
    expect(cfg.triggerUserAuth).toBeUndefined();
  });
});
