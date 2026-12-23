/**
 * Secretary v2 bindings store (`<dataDir>/secretary-v2/bindings.json`).
 *
 * Keyspace rules (SPEC r6 §2.1):
 * - At most ONE bound owner per `secretaryAppId` (rejects conflicting owners; never silently overwrites).
 * - Each `(secretaryAppId, ownerUnionId)` gets its own isolated board directory:
 *   `<dataDir>/secretary-v2/<secretaryAppId>/<ownerUnionId>/`.
 * - Every `on`/`off` increments `revision` atomically under the bindings lock.
 */

import { join } from 'node:path';
import {
  assertSafePathSegment,
  formatBeijingIso,
  readJsonStrict,
  withDirLock,
  writeJsonAtomic,
} from './fs-atomic.js';
import {
  SECRETARY_V2_VERSION,
  SecretaryV2Error,
  type BindingsFile,
  type SecretaryBinding,
} from './types.js';

export function secretaryV2RootDir(dataDir: string): string {
  return join(dataDir, 'secretary-v2');
}

export function bindingsFilePath(dataDir: string): string {
  return join(secretaryV2RootDir(dataDir), 'bindings.json');
}

export function boardDirFor(dataDir: string, secretaryAppId: string, ownerUnionId: string): string {
  return join(
    secretaryV2RootDir(dataDir),
    assertSafePathSegment(secretaryAppId, 'secretaryAppId'),
    assertSafePathSegment(ownerUnionId, 'ownerUnionId'),
  );
}

function validateBindingsFile(raw: unknown): BindingsFile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SecretaryV2Error('secretary_state_corrupt', 'bindings.json must be an object');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== SECRETARY_V2_VERSION || !obj.bindings || typeof obj.bindings !== 'object' || Array.isArray(obj.bindings)) {
    throw new SecretaryV2Error('secretary_state_corrupt', 'bindings.json schema invalid');
  }
  const bindings: Record<string, SecretaryBinding> = {};
  for (const [appId, entry] of Object.entries(obj.bindings as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new SecretaryV2Error('secretary_state_corrupt', `invalid binding entry for ${appId}`);
    }
    const b = entry as Record<string, unknown>;
    if (
      b.secretaryAppId !== appId
      || typeof b.ownerUnionId !== 'string' || !b.ownerUnionId
      || typeof b.ownerOpenId !== 'string' || !b.ownerOpenId
      || typeof b.dmChatId !== 'string' || !b.dmChatId
      || (b.status !== 'on' && b.status !== 'off')
      || typeof b.revision !== 'number' || !Number.isInteger(b.revision) || b.revision < 1
      || typeof b.enabledAt !== 'string'
      || typeof b.updatedAt !== 'string'
    ) {
      throw new SecretaryV2Error('secretary_state_corrupt', `corrupt binding fields for ${appId}`);
    }
    bindings[appId] = {
      secretaryAppId: appId,
      ownerUnionId: b.ownerUnionId,
      ownerOpenId: b.ownerOpenId,
      dmChatId: b.dmChatId,
      status: b.status,
      revision: b.revision,
      enabledAt: b.enabledAt,
      updatedAt: b.updatedAt,
    };
  }
  return { version: SECRETARY_V2_VERSION, bindings };
}

export function loadBindingsFile(dataDir: string): BindingsFile {
  const raw = readJsonStrict<unknown>(bindingsFilePath(dataDir));
  if (raw === null) {
    return { version: SECRETARY_V2_VERSION, bindings: {} };
  }
  return validateBindingsFile(raw);
}

export function getBinding(dataDir: string, secretaryAppId: string): SecretaryBinding | null {
  const file = loadBindingsFile(dataDir);
  return file.bindings[secretaryAppId] ?? null;
}

export function listBindings(dataDir: string): SecretaryBinding[] {
  return Object.values(loadBindingsFile(dataDir).bindings);
}

export function enableBinding(
  dataDir: string,
  input: {
    secretaryAppId: string;
    ownerUnionId: string;
    ownerOpenId: string;
    dmChatId: string;
    now?: Date | number | string;
  },
): SecretaryBinding {
  assertSafePathSegment(input.secretaryAppId, 'secretaryAppId');
  assertSafePathSegment(input.ownerUnionId, 'ownerUnionId');
  const nowIso = formatBeijingIso(input.now ?? new Date());
  const rootDir = secretaryV2RootDir(dataDir);

  return withDirLock(rootDir, () => {
    const file = loadBindingsFile(dataDir);
    const existing = file.bindings[input.secretaryAppId];

    if (existing) {
      if (existing.ownerUnionId !== input.ownerUnionId) {
        throw new SecretaryV2Error(
          'secretary_already_bound_to_other_owner',
          `bot ${input.secretaryAppId} is already bound to another owner`,
        );
      }
      if (existing.dmChatId !== input.dmChatId) {
        throw new SecretaryV2Error(
          'secretary_dm_chat_mismatch',
          `dmChatId mismatch for ${input.secretaryAppId}`,
        );
      }
      const next: SecretaryBinding = {
        ...existing,
        ownerOpenId: input.ownerOpenId,
        status: 'on',
        revision: existing.revision + 1,
        updatedAt: nowIso,
      };
      // 改已有绑定（含 revision）须与看板写入互斥：固定顺序「根锁 → 看板锁」，看板侧从不拿根锁。
      withDirLock(boardDirFor(dataDir, input.secretaryAppId, existing.ownerUnionId), () => {
        file.bindings[input.secretaryAppId] = next;
        writeJsonAtomic(bindingsFilePath(dataDir), file, { mode: 0o600, fsyncParentDir: true });
      });
      return next;
    }

    const created: SecretaryBinding = {
      secretaryAppId: input.secretaryAppId,
      ownerUnionId: input.ownerUnionId,
      ownerOpenId: input.ownerOpenId,
      dmChatId: input.dmChatId,
      status: 'on',
      revision: 1,
      enabledAt: nowIso,
      updatedAt: nowIso,
    };
    file.bindings[input.secretaryAppId] = created;
    writeJsonAtomic(bindingsFilePath(dataDir), file, { mode: 0o600, fsyncParentDir: true });
    return created;
  });
}

export function disableBinding(
  dataDir: string,
  input: {
    secretaryAppId: string;
    ownerUnionId: string;
    now?: Date | number | string;
  },
): SecretaryBinding {
  const nowIso = formatBeijingIso(input.now ?? new Date());
  const rootDir = secretaryV2RootDir(dataDir);

  return withDirLock(rootDir, () => {
    const file = loadBindingsFile(dataDir);
    const existing = file.bindings[input.secretaryAppId];
    if (!existing) {
      throw new SecretaryV2Error('secretary_binding_off', `no binding for ${input.secretaryAppId}`);
    }
    if (existing.ownerUnionId !== input.ownerUnionId) {
      throw new SecretaryV2Error(
        'secretary_unauthorized',
        `only bound owner may disable ${input.secretaryAppId}`,
      );
    }
    const next: SecretaryBinding = {
      ...existing,
      status: 'off',
      revision: existing.revision + 1,
      updatedAt: nowIso,
    };
    // SPEC §2.1：在同一把看板锁内置 off 并递增 revision，锁外未开始的提交与出站随即失效。
    withDirLock(boardDirFor(dataDir, input.secretaryAppId, existing.ownerUnionId), () => {
      file.bindings[input.secretaryAppId] = next;
      writeJsonAtomic(bindingsFilePath(dataDir), file, { mode: 0o600, fsyncParentDir: true });
    });
    return next;
  });
}

/** Verify binding is currently ON and matches owner + expected revision. */
export function assertBindingActive(
  dataDir: string,
  secretaryAppId: string,
  ownerUnionId: string,
  expectedRevision?: number,
): SecretaryBinding {
  const binding = getBinding(dataDir, secretaryAppId);
  if (!binding || binding.status !== 'on') {
    throw new SecretaryV2Error('secretary_binding_off', `binding is off for ${secretaryAppId}`);
  }
  if (binding.ownerUnionId !== ownerUnionId) {
    throw new SecretaryV2Error('secretary_unauthorized', 'binding owner mismatch');
  }
  if (expectedRevision !== undefined && binding.revision !== expectedRevision) {
    throw new SecretaryV2Error(
      'secretary_binding_revision_changed',
      `binding revision changed: expected ${expectedRevision}, got ${binding.revision}`,
    );
  }
  return binding;
}
