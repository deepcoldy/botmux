import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { config } from '../../config.js';
import { atomicWriteFileSync } from '../../utils/atomic-write.js';
import { isPathWithin } from './package.js';
import type { SessionSkillManifest } from './types.js';

const MAX_SESSION_ID_LENGTH = 256;

/** Check that a sessionId is a safe single path segment (no separators, NUL /
 *  control chars, dot segments, leading/trailing whitespace, or over-long ids). */
export function isSafeSessionId(sessionId: string): boolean {
  if (typeof sessionId !== 'string') return false;
  if (sessionId.length === 0 || sessionId.length > MAX_SESSION_ID_LENGTH) return false;
  if (sessionId.trim() !== sessionId) return false;
  if (/[\x00-\x1f\x7f/\\]/.test(sessionId)) return false;
  if (sessionId === '.' || sessionId === '..') return false;
  return true;
}

/** Validate `sessionId` as a safe single path segment or throw fail-closed. */
export function assertSafeSessionId(sessionId: string): string {
  if (!isSafeSessionId(sessionId)) {
    throw new Error('invalid sessionId: must be a single safe path segment');
  }
  return sessionId;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Manifest file exists but could not be READ (permission denied, I/O error).
 *  Distinct from "absent" so callers can diagnose a sandbox/policy misconfig
 *  instead of reporting a misleading "not found". */
export class SkillManifestReadError extends Error {
  constructor(public readonly path: string, public readonly cause: any) {
    super(`skill manifest unreadable (${cause?.code ?? 'read error'}): ${path}`);
    this.name = 'SkillManifestReadError';
  }
}

/** Manifest file was read but is not valid JSON. */
export class SkillManifestParseError extends Error {
  constructor(public readonly path: string, public readonly cause: any) {
    super(`skill manifest is corrupt (invalid JSON): ${path}`);
    this.name = 'SkillManifestParseError';
  }
}

function manifestDir(dataDir: string = config.session.dataDir): string {
  return join(dataDir, 'skill-manifests');
}

/** The ONE place that names a session's skill-manifest file. The store writes
 *  and reads it here, and the worker's file-sandbox carve-out exposes exactly
 *  this file read-only — sharing the helper keeps the two from drifting (a
 *  renamed dir/extension would otherwise silently re-break `botmux skill show`
 *  under sandbox=true). */
export function sessionSkillManifestPath(sessionId: string, dataDir: string = config.session.dataDir): string {
  const safeId = assertSafeSessionId(sessionId);
  const dir = manifestDir(dataDir);
  const resolved = join(dir, `${safeId}.json`);
  const absDir = resolve(dir);
  const absTarget = resolve(resolved);
  if (absTarget === absDir || !isPathWithin(absDir, absTarget)) {
    throw new Error('invalid sessionId: resolved manifest path escapes manifest directory');
  }
  return resolved;
}

function manifestPath(sessionId: string): string {
  return sessionSkillManifestPath(sessionId);
}

const readManifestFileFromDisk = (file: string): string => readFileSync(file, 'utf-8');
let readManifestFile = readManifestFileFromDisk;

/** Test seam: inject the errno a sandbox / permission fault produces (EPERM
 *  from a Seatbelt deny, EACCES) without touching host permissions — mode bits
 *  can't produce it portably because root (the daemon's uid) bypasses them.
 *  Production callers always read from disk. */
export function __testOnly_setManifestFileReader(reader: ((file: string) => string) | undefined): void {
  readManifestFile = reader ?? readManifestFileFromDisk;
}

export function writeSessionSkillManifest(manifest: SessionSkillManifest): void {
  const file = manifestPath(manifest.sessionId);
  mkdirSync(manifestDir(), { recursive: true });
  atomicWriteFileSync(file, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
}

export function readSessionSkillManifest(sessionId: string): SessionSkillManifest | null {
  const file = manifestPath(sessionId);
  let raw: string;
  try {
    raw = readManifestFile(file);
  } catch (err: any) {
    // ENOENT is the only "genuinely absent" case → null (callers report
    // not-found). Any other read failure is a real fault: surface it so
    // `skill show` can tell "no manifest" apart from "manifest unreadable".
    // Scope of this diagnosis: macOS Seatbelt denies an unexposed path with
    // EPERM and a real permission/IO problem gives EACCES/EISDIR/…, so those
    // are caught here. Linux bwrap does NOT mount an unexposed path at all —
    // the read is a plain ENOENT, indistinguishable from "absent" — which is
    // why the worker must expose this exact file (sessionSkillManifestPath)
    // rather than rely on this classification.
    if (err?.code === 'ENOENT') return null;
    throw new SkillManifestReadError(file, err);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err: any) {
    // File is present and readable but corrupt — a distinct, diagnosable fault.
    throw new SkillManifestParseError(file, err);
  }
  if (!isPlainObject(parsed)) {
    throw new SkillManifestParseError(file, new Error('skill manifest must be a JSON object'));
  }
  if (Object.prototype.hasOwnProperty.call(parsed, 'sessionId') && parsed.sessionId !== sessionId) {
    throw new SkillManifestParseError(file, new Error('skill manifest sessionId mismatch'));
  }
  return parsed as unknown as SessionSkillManifest;
}

export function removeSessionSkillManifest(sessionId: string): void {
  rmSync(manifestPath(sessionId), { force: true });
}
