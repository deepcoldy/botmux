import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { BotConfig } from '../bot-registry.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { logger } from '../utils/logger.js';
import type { CodexReasoningEffort } from '../services/codex-reasoning-effort.js';
import type { Session } from '../types.js';
import {
  dispatchLaunchPolicyDigest,
  effectiveOverrideSchema,
  requestedOverrideSchema,
  type DispatchLaunchErrorCode,
  type DispatchLaunchPolicyV1,
} from './dispatch-launch-contract.js';
import { validateDispatchLaunchBindingTarget } from './dispatch-launch-identity.js';

export interface DispatchLaunchSelection {
  requested: { model?: string; reasoningEffort?: CodexReasoningEffort };
  effective: { model: string; reasoningEffort?: CodexReasoningEffort };
}

export interface DispatchLaunchBinding extends DispatchLaunchSelection {
  version: 1;
  targetLarkAppId: string;
  /** Source daemon/app that registered this Path B launch. */
  sourceLarkAppId?: string;
  chatId: string;
  rootMessageId: string;
  createdAt: string;
  expiresAt: string;
  sessionId?: string;
  /** Frozen digest of the target policy that authorised this binding. */
  policyDigest?: string;
  /** Frozen digest of the shared bots.json-derived target configuration. */
  bindingConfigDigest?: string;
}

type BindingFile = { version: 1; bindings: Record<string, DispatchLaunchBinding> };

export function dispatchLaunchBindingsPath(dataDir: string): string {
  return join(dataDir, 'dispatch-launch-bindings.json');
}

function key(input: Pick<DispatchLaunchBinding, 'targetLarkAppId' | 'chatId' | 'rootMessageId'>): string {
  return `${input.targetLarkAppId}\0${input.chatId}\0${input.rootMessageId}`;
}

function read(path: string): BindingFile {
  if (!existsSync(path)) return { version: 1, bindings: {} };
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<BindingFile>;
  if (parsed.version !== 1 || !parsed.bindings || typeof parsed.bindings !== 'object') {
    throw new Error('invalid dispatch launch binding store');
  }
  return parsed as BindingFile;
}

function write(path: string, value: BindingFile): void {
  mkdirSync(dirname(path), { recursive: true });
  atomicWriteFileSync(path, `${JSON.stringify(value, null, 2)}\n`, {
    mode: 0o600,
    durable: true,
    followTargetSymlink: false,
  });
}

/** Register once; an exact replay is a no-op and a changed tuple fails closed.
 *  The `requested` / `effective` fields are schema-parsed at the boundary so a
 *  malformed enum, extra key or missing model can never reach the on-disk store
 *  (nor, via evaluateDispatchLaunchBindingApplication, the codex argv). */
export function registerDispatchLaunchBinding(
  dataDir: string,
  binding: DispatchLaunchBinding,
): DispatchLaunchBinding {
  const validated: DispatchLaunchBinding = {
    ...binding,
    requested: requestedOverrideSchema.parse(binding.requested),
    effective: effectiveOverrideSchema.parse(binding.effective),
  };
  const path = dispatchLaunchBindingsPath(dataDir);
  return withFileLockSync(path, () => {
    const file = read(path);
    const bindingKey = key(validated);
    const existing = file.bindings[bindingKey];
    if (existing) {
      const same = JSON.stringify(existing.requested) === JSON.stringify(validated.requested)
        && JSON.stringify(existing.effective) === JSON.stringify(validated.effective)
        && existing.policyDigest === validated.policyDigest
        && existing.bindingConfigDigest === validated.bindingConfigDigest
        && existing.sourceLarkAppId === validated.sourceLarkAppId;
      if (!same) throw new Error('dispatch launch binding conflicts with an existing launch spec');
      return existing;
    }
    file.bindings[bindingKey] = validated;
    write(path, file);
    return validated;
  });
}

export type DispatchLaunchBindingApplyResult =
  | { status: 'none' }
  | { status: 'applied'; binding: DispatchLaunchBinding }
  | { status: 'rejected'; errorCode: DispatchLaunchErrorCode; reason: string; message: string };

function sessionConflict(): DispatchLaunchBindingApplyResult {
  return {
    status: 'rejected', errorCode: 'ROOT_CONFLICT', reason: 'session_conflict',
    message: 'dispatch launch cannot be claimed by this session',
  };
}

function isBotConfigTarget(value: BotConfig | DispatchLaunchPolicyV1 | undefined): value is BotConfig {
  return Boolean(value && typeof value === 'object' && 'cliId' in value && 'larkAppId' in value);
}

/**
 * Validate and apply a registered dispatch launch binding at target consume
 * time. When the full live `BotConfig` is supplied (production daemon call
 * sites), re-validates harness, existingAppServer, codexRpcInput, effective
 * override tuple, and policy digest before claiming the binding — returning an
 * explicit `rejected` outcome so callers refuse launch instead of silently
 * falling back to the target bot's default model.
 */
export function evaluateDispatchLaunchBindingApplication(
  persistSession: (session: Session) => boolean,
  dataDir: string,
  session: Session,
  targetLarkAppId: string,
  target?: BotConfig | DispatchLaunchPolicyV1,
  senderAppId?: string,
): DispatchLaunchBindingApplyResult {
  const path = dispatchLaunchBindingsPath(dataDir);
  return withFileLockSync(path, (): DispatchLaunchBindingApplyResult => {
    const file = read(path);
    const binding = file.bindings[key({
      targetLarkAppId,
      chatId: session.chatId,
      rootMessageId: session.rootMessageId,
    })];
    if (!binding) return { status: 'none' };
    if (!Number.isFinite(Date.parse(binding.expiresAt)) || Date.parse(binding.expiresAt) < Date.now()) {
      return { status: 'none' };
    }
    if (binding.sessionId && binding.sessionId !== session.sessionId) {
      return sessionConflict();
    }
    if (binding.sourceLarkAppId && senderAppId !== binding.sourceLarkAppId) {
      logger.warn(
        `[dispatch-launch] binding rejected target=${binding.targetLarkAppId} `
        + `chat=${binding.chatId} root=${binding.rootMessageId} session=${session.sessionId} `
        + `reason=source_app_mismatch expected=${binding.sourceLarkAppId} actual=${senderAppId ?? 'missing'}`,
      );
      return {
        status: 'rejected',
        errorCode: 'UNAUTHORIZED_SOURCE',
        reason: 'source_app_mismatch',
        message: 'binding was registered by another source app',
      };
    }

    if (isBotConfigTarget(target)) {
      const verdict = validateDispatchLaunchBindingTarget({
        targetBot: target,
        requested: binding.requested,
        effective: binding.effective,
        expectedPolicyDigest: binding.policyDigest,
        expectedBindingConfigDigest: binding.bindingConfigDigest,
      });
      if (!verdict.ok) {
        logger.warn(
          `[dispatch-launch] binding rejected target=${binding.targetLarkAppId} `
          + `chat=${binding.chatId} root=${binding.rootMessageId} session=${session.sessionId} `
          + `errorCode=${verdict.errorCode} reason=${verdict.reason} message=${verdict.message}`,
        );
        return {
          status: 'rejected',
          errorCode: verdict.errorCode,
          reason: verdict.reason,
          message: verdict.message,
        };
      }
    } else {
      // Policy-only path retained for backwards-compatible unit callers.
      const expected = binding.policyDigest;
      const current = target ? dispatchLaunchPolicyDigest(target) : undefined;
      if (expected !== undefined && expected !== current) {
        const reason = current === undefined ? 'policy_missing' : 'policy_digest_mismatch';
        logger.warn(
          `[dispatch-launch] binding policy mismatch target=${binding.targetLarkAppId} `
          + `chat=${binding.chatId} root=${binding.rootMessageId} session=${session.sessionId} `
          + `reason=${reason} expected=${expected} current=${current ?? 'missing'}`,
        );
        return {
          status: 'rejected',
          errorCode: current === undefined ? 'POLICY_DENIED' : 'POLICY_CHANGED',
          reason,
          message: current === undefined
            ? 'target has no dispatch launch policy'
            : 'target dispatch launch policy changed after registration',
        };
      }
    }

    const previousSpec = session.dispatchLaunchSpec;
    const previousEffort = session.reasoningEffort;
    session.dispatchLaunchSpec = {
      version: 1,
      targetLarkAppId: binding.targetLarkAppId,
      chatId: binding.chatId,
      rootMessageId: binding.rootMessageId,
      requested: binding.requested,
      effective: binding.effective,
      createdAt: binding.createdAt,
      expiresAt: binding.expiresAt,
    };
    session.reasoningEffort = binding.effective.reasoningEffort;
    // Still under the binding lock: never publish an owner whose launch
    // settings have only been applied to the daemon's in-memory copy.
    let saved = false;
    try {
      saved = persistSession(session);
      if (!saved) return sessionConflict();
    } catch {
      return {
        status: 'rejected', errorCode: 'INTERNAL_ERROR', reason: 'session_write_failed',
        message: 'could not save the dispatch launch settings',
      };
    } finally {
      if (!saved) {
        session.dispatchLaunchSpec = previousSpec;
        session.reasoningEffort = previousEffort;
      }
    }
    if (!binding.sessionId) {
      binding.sessionId = session.sessionId;
      write(path, file);
    }
    return { status: 'applied', binding };
  });
}
