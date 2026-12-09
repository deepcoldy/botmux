import { sanitizePerBotEnv, sessionEnvLock } from '../core/per-bot-env.js';
import { computeInputHash } from '../utils/canonical-input-hash.js';

/** Validate the full map so the caller never unknowingly loses an override. */
export function validTriggerEnv(raw: unknown): raw is Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const entries = Object.entries(raw);
  if (entries.length === 0 || entries.length > 64) return false;
  const sanitized = sanitizePerBotEnv(raw);
  let bytes = 0;
  for (const [key, value] of entries) {
    if (!Object.hasOwn(sanitized, key) || sessionEnvLock(key, { identityShell: true, identityGit: true })
      || /^(?:LD_|DYLD_|NODE_OPTIONS$|GIT_CONFIG_(?:KEY_|VALUE_))/.test(key)
      || typeof value !== 'string' || value.includes('\0')) return false;
    bytes += Buffer.byteLength(key) + Buffer.byteLength(value) + 2;
  }
  return bytes <= 32 * 1024;
}

export function triggerEnvDigest(env: Record<string, string>): string {
  return computeInputHash({ triggerEnv: env });
}
