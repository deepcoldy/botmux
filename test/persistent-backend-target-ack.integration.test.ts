import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as store from '../src/services/session-store.js';
import { config } from '../src/config.js';
import { nativeStatusRelayWitnessMatchesTarget } from '../src/core/native-status-relay-witness.js';
import { persistentBackendTargetForSession } from '../src/core/persistent-backend.js';
import { loadWorkerPoolMessageHandlers } from './helpers/worker-pool-message-harness.js';

describe('persistent backend target durability', () => {
  it.each([
    { name: 'restores the original backend and target', initBackend: 'tmux' as const, concurrent: false },
    { name: 'deletes the new value when initConfig backend was originally absent', initBackend: undefined, concurrent: false },
    { name: 'uses a concurrent durable target committed before the failed write', initBackend: 'tmux' as const, concurrent: true },
  ])('$name', ({ initBackend, concurrent }) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-target-write-failure-'));
    const previousDir = config.session.dataDir;
    const appId = 'target_write_failure';
    try {
      config.session.dataDir = root;
      store.init(appId);
      const session = store.createSession('oc_target', 'om_target', 'fixture', 'group', 'thread');
      const originalName = `bmx-${session.sessionId.slice(0, 8)}`;
      Object.assign(session, {
        larkAppId: appId,
        backendType: 'tmux',
        cliId: 'cursor',
        workerGeneration: 5,
        persistentBackendTarget: { backendType: 'tmux', sessionName: originalName },
      });
      store.updateSession(session);
      const sent: unknown[] = [];
      const worker = { send(message: unknown) { sent.push(message); } };
      const ds: any = {
        worker, workerGeneration: 5, session, larkAppId: appId,
        initConfig: initBackend === undefined ? {} : { backendType: initBackend },
      };
      const handle = loadWorkerPoolMessageHandlers(['persistent_backend_target'], {
        ds, worker, workerGeneration: 5, effectiveCliId: 'cursor',
        ownsLifecycleMutation: () => true,
        nativeStatusRelayWitnessMatchesTarget,
        nativeStatusRelayProcessRetired: () => false,
        sessionStore: store,
        logger: { info: () => {}, warn: () => {} },
        scheduleActiveRuntimePatch: () => {}, t: 'target-write-failure',
      });
      store.__testOnly_setBeforeRowPersist(() => {
        if (concurrent) {
          store.__testOnly_setBeforeRowPersist(undefined);
          store.updateSession({
            ...session,
            title: 'concurrent-durable-write',
            backendType: 'tmux',
            persistentBackendTarget: { backendType: 'tmux', sessionName: 'bmx-concurrent' },
          });
        }
        throw new Error('INJECTED_BEFORE_SQLITE_WRITE');
      });
      expect(() => handle({
        type: 'persistent_backend_target', persistId: 'persist-fixture-1',
        target: { backendType: 'hc', sessionName: 'bmx-fallback', hcSession: 'botmux', socket: join(root, 'private-hc.sock') },
      })).toThrow('INJECTED_BEFORE_SQLITE_WRITE');
      store.__testOnly_setBeforeRowPersist(undefined);

      const expectedName = concurrent ? 'bmx-concurrent' : originalName;
      expect(sent).toEqual([]);
      expect(store.getSessionFresh(session.sessionId)).toMatchObject({
        backendType: 'tmux', persistentBackendTarget: { backendType: 'tmux', sessionName: expectedName },
      });
      expect(session.backendType).toBe('tmux');
      expect(session.persistentBackendTarget).toMatchObject({ backendType: 'tmux', sessionName: expectedName });
      if (initBackend === undefined) {
        expect(Object.prototype.hasOwnProperty.call(ds.initConfig, 'backendType')).toBe(false);
      } else {
        expect(ds.initConfig.backendType).toBe('tmux');
      }
      expect(persistentBackendTargetForSession(ds)).toMatchObject({
        backendType: 'tmux', sessionName: expectedName,
      });
    } finally {
      store.__testOnly_setBeforeRowPersist(undefined);
      config.session.dataDir = previousDir;
      store.init(appId);
      rmSync(root, { recursive: true, force: true });
    }
  });
});
