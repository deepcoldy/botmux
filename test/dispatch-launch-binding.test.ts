import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  dispatchLaunchBindingsPath,
  evaluateDispatchLaunchBindingApplication as applyBinding,
  registerDispatchLaunchBinding,
} from '../src/core/dispatch-launch-binding.js';
import type { Session } from '../src/types.js';
import { config } from '../src/config.js';
import * as store from '../src/services/session-store.js';

const evaluateDispatchLaunchBindingApplication = applyBinding.bind(undefined, () => true);

const selection = {
  requested: { model: 'gpt-6-astra', reasoningEffort: 'high' as const },
  effective: { model: 'gpt-6-astra', reasoningEffort: 'high' as const },
};

function binding() {
  return {
    version: 1 as const,
    targetLarkAppId: 'cli_target',
    chatId: 'oc_chat',
    rootMessageId: 'om_root',
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    ...selection,
  };
}

function session(id = 'session-1'): Session {
  return {
    sessionId: id, chatId: 'oc_chat', rootMessageId: 'om_root', title: 'task',
    status: 'active', createdAt: '2026-09-21T00:00:00.000Z', larkAppId: 'cli_target',
  };
}

describe('dispatch launch binding', () => {
  it('is idempotent for the same exact chat/root/app/spec tuple', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-launch-'));
    const first = registerDispatchLaunchBinding(dir, binding());
    const second = registerDispatchLaunchBinding(dir, { ...binding(), createdAt: 'later' });
    expect(second).toEqual(first);
    expect(Object.keys(JSON.parse(readFileSync(dispatchLaunchBindingsPath(dir), 'utf8')).bindings)).toHaveLength(1);
  });

  it('rejects a changed spec and never lets a different app/root/session consume it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-launch-'));
    registerDispatchLaunchBinding(dir, binding());
    expect(() => registerDispatchLaunchBinding(dir, {
      ...binding(), effective: { model: 'gpt-5.6-sol', reasoningEffort: 'high' },
    })).toThrow(/conflicts/);
    expect(evaluateDispatchLaunchBindingApplication(dir, session(), 'cli_other').status).toBe('none');
    const claimed = session();
    expect(evaluateDispatchLaunchBindingApplication(dir, claimed, 'cli_target')).toMatchObject({
      status: 'applied',
      binding: selection,
    });
    expect(claimed.dispatchLaunchSpec).toMatchObject(selection);
    expect(claimed.reasoningEffort).toBe('high');
    const competing = session('session-2');
    expect(evaluateDispatchLaunchBindingApplication(dir, competing, 'cli_target')).toMatchObject({
      status: 'rejected', errorCode: 'ROOT_CONFLICT',
    });
    expect(competing.dispatchLaunchSpec).toBeUndefined();
  });

  it('does not let a stale dispatch message claim a new session', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-launch-'));
    registerDispatchLaunchBinding(dir, { ...binding(), expiresAt: '2020-01-01T00:00:00.000Z' });
    expect(evaluateDispatchLaunchBindingApplication(dir, session(), 'cli_target').status).toBe('none');
  });
});

describe('dispatch binding persistence', () => {
  it('leaves a failed session write unclaimed and restores the in-memory effort', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-binding-error-'));
    try {
      registerDispatchLaunchBinding(dir, binding());
      const current = session();
      current.reasoningEffort = 'low';
      const file = dispatchLaunchBindingsPath(dir);
      const unclaimed = readFileSync(file, 'utf8');
      expect(applyBinding(() => { throw new Error('write failed'); }, dir, current, 'cli_target'))
        .toMatchObject({ status: 'rejected', reason: 'session_write_failed' });
      expect(current.dispatchLaunchSpec).toBeUndefined();
      expect(current.reasoningEffort).toBe('low');
      expect(readFileSync(file, 'utf8')).toBe(unclaimed);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not reopen a session closed between creation and consumption', () => {
    const prev = config.session.dataDir;
    const dir = mkdtempSync(join(tmpdir(), 'botmux-closed-binding-'));
    const spec = binding();
    try {
      config.session.dataDir = dir;
      store.init(spec.targetLarkAppId);
      registerDispatchLaunchBinding(dir, spec);
      const file = dispatchLaunchBindingsPath(dir);
      const unclaimed = readFileSync(file, 'utf8');
      const created = store.createSession(spec.chatId, spec.rootMessageId, 'task');
      const stale = store.getSessionFresh(created.sessionId)!;
      store.closeSession(created.sessionId);
      expect(applyBinding(store.persistDispatchLaunchBinding, dir, stale, spec.targetLarkAppId))
        .toMatchObject({ status: 'rejected', errorCode: 'ROOT_CONFLICT' });
      expect(store.getSessionFresh(created.sessionId)?.status).toBe('closed');
      expect(readFileSync(file, 'utf8')).toBe(unclaimed);
    } finally {
      store.init(spec.targetLarkAppId);
      config.session.dataDir = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('makes the spec durable before the claim and refuses a second owner after interruption', () => {
    const prev = config.session.dataDir;
    const dir = mkdtempSync(join(tmpdir(), 'botmux-binding-store-'));
    const spec = binding();
    const app = spec.targetLarkAppId;
    const create = () => store.createSession(spec.chatId, spec.rootMessageId, 'task');
    try {
      config.session.dataDir = dir;
      store.init(app);
      registerDispatchLaunchBinding(dir, spec);
      const file = dispatchLaunchBindingsPath(dir);
      const unclaimed = readFileSync(file, 'utf8');
      const first = create();
      const stale = store.getSessionFresh(first.sessionId)!;
      first.creatorOpenId = 'creator';
      const applied = applyBinding(candidate => {
        expect(readFileSync(file, 'utf8')).toBe(unclaimed);
        return store.persistDispatchLaunchBinding(candidate);
      }, dir, first, app);
      expect(applied.status).toBe('applied');
      expect(store.getSessionFresh(first.sessionId)?.creatorOpenId).toBe('creator');
      stale.chatDisplayName = 'late metadata';
      store.updateSession(stale);
      expect(store.getSessionFresh(first.sessionId)).toMatchObject({
        chatDisplayName: 'late metadata',
        dispatchLaunchSpec: selection, reasoningEffort: 'high',
      });

      // Crash between the SQLite commit and the binding file rename.
      writeFileSync(file, unclaimed);
      store.init(app);
      const other = create();
      expect(applyBinding(store.persistDispatchLaunchBinding, dir, other, app)).toMatchObject({
        status: 'rejected', errorCode: 'ROOT_CONFLICT',
      });
      expect(other.dispatchLaunchSpec).toBeUndefined();
      expect(store.getSessionFresh(other.sessionId)?.dispatchLaunchSpec).toBeUndefined();
      expect(readFileSync(file, 'utf8')).toBe(unclaimed);

      const recovered = store.getSessionFresh(first.sessionId)!;
      const runtime = { workerGeneration: 3, model: 'gpt-6-astra', observedAt: spec.createdAt };
      recovered.dispatchLaunchSpec!.effectiveRuntime = runtime;
      store.updateSession(recovered);
      expect(applyBinding(store.persistDispatchLaunchBinding, dir, recovered, app)).toMatchObject({
        status: 'applied', binding: { sessionId: first.sessionId },
      });
      expect(store.getSessionFresh(first.sessionId)?.dispatchLaunchSpec?.effectiveRuntime).toEqual(runtime);

      // Closing the owner during recovery does not release a one-shot dispatch.
      writeFileSync(file, unclaimed);
      store.closeSession(first.sessionId);
      expect(applyBinding(store.persistDispatchLaunchBinding, dir, create(), app)).toMatchObject({
        status: 'rejected', errorCode: 'ROOT_CONFLICT',
      });
      expect(readFileSync(file, 'utf8')).toBe(unclaimed);
    } finally {
      store.init(app);
      config.session.dataDir = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
