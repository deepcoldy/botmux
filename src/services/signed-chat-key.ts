import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { readSecureHostFileSync, withSecureHostParentSync } from '../platform/secure-host-file.js';

const KEY_FILE = 'signed-chat-defaults-key.json';
const MAX_KEY_FILE_BYTES = 1024;

export function signedChatSigningKeyPath(dataDir: string, appId: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(appId) || /^\.+$/.test(appId)) throw new Error('Invalid app id for signing key');
  return join(dirname(dataDir), 'bots', appId, KEY_FILE);
}

function parseKey(raw: string | null): Buffer | null {
  if (raw === null) return null;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error('Hosted signing key is malformed'); }
  const encoded = (value as { key?: unknown })?.key;
  if ((value as { version?: unknown })?.version !== 1 || typeof encoded !== 'string') {
    throw new Error('Hosted signing key is malformed');
  }
  const key = Buffer.from(encoded, 'base64url');
  if (key.byteLength !== 32 || key.toString('base64url') !== encoded) {
    throw new Error('Hosted signing key is malformed');
  }
  return key;
}

/** Serialized get-or-create: concurrent workers never overwrite each other's key. */
export function hostedChatSigningKey(dataDir: string, appId: string): Buffer {
  return loadOrCreateSigningKey(signedChatSigningKeyPath(dataDir, appId));
}

export function readSigningKey(path: string): Buffer | null {
  return parseKey(readSecureHostFileSync(path, MAX_KEY_FILE_BYTES));
}

export function loadOrCreateSigningKey(path: string): Buffer {
  return withSecureHostParentSync(path, parent => parent.withLeafLock(() => {
    const existing = parseKey(parent.readLeaf(MAX_KEY_FILE_BYTES));
    if (existing) return existing;
    const key = randomBytes(32);
    parent.writeLeaf(`${JSON.stringify({ version: 1, key: key.toString('base64url') })}\n`, MAX_KEY_FILE_BYTES);
    return key;
  }));
}
