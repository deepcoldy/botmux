/**
 * On-disk layout of a Meego device-flow challenge. Shared by the login engine
 * and legacy-store migration so both agree on path names and the lifetime fence.
 */
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** Under bytedcli's 30-minute lifetime: the provider may expire a token sooner,
 * in which case login starts over rather than keeping an unusable challenge. */
export const MEEGO_CHALLENGE_TTL_MS = 25 * 60_000;
export const MEEGO_CHALLENGE_FILE = '.botmux-meego-challenge';

export function meegoChallengePath(home: string, tenant?: string): string {
  return join(home, tenant ? `${MEEGO_CHALLENGE_FILE}-${tenant}` : MEEGO_CHALLENGE_FILE);
}

export interface LiveChallengeFile {
  /** Exact JSON document, including delivery/consent fences unknown to migration. */
  raw: string;
  token: string;
  createdAt: number;
  /** Document write time, used to retain later requester confirmations for one token. */
  mtimeMs: number;
}

/** Read a well-formed, currently live challenge without interpreting its auth fields. */
export function readLiveMeegoChallenge(path: string, now: number): LiveChallengeFile | null {
  try {
    const raw = readFileSync(path, 'utf8');
    const value = JSON.parse(raw) as { token?: unknown; authUrl?: unknown; createdAt?: unknown };
    if (typeof value.token !== 'string' || !value.token
      || typeof value.authUrl !== 'string' || !value.authUrl
      || typeof value.createdAt !== 'number' || !Number.isFinite(value.createdAt)
      || value.createdAt > now || now - value.createdAt > MEEGO_CHALLENGE_TTL_MS) return null;
    return { raw, token: value.token, createdAt: value.createdAt, mtimeMs: statSync(path).mtimeMs };
  } catch { return null; }
}
