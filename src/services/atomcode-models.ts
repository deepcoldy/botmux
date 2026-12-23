import { constants, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import type { DebugModelCapabilities } from '../adapters/cli/model-catalog-json.js';
import { ATOMCODE_REASONING_EFFORTS, type CodexReasoningEffort } from './codex-reasoning-effort.js';

const ATOMCODE_CONFIG_MAX_BYTES = 2 * 1024 * 1024;

function resolveHome(env: NodeJS.ProcessEnv): string {
  // Preserve significant literal whitespace in non-blank HOME (matching native
  // atomcode and os.homedir()) while treating blank/whitespace-only HOME as unset.
  return env.HOME?.trim() ? env.HOME : homedir();
}

// Treat blank ATOMCODE_HOME as unset (mirrors atomcode-config distribution.rs so empty env never resolves to cwd).
export function atomcodeDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.ATOMCODE_HOME?.trim();
  if (configured) {
    if (configured === '~') return resolveHome(env);
    return configured.startsWith('~/')
      ? join(resolveHome(env), configured.slice(2))
      : resolve(configured);
  }
  return join(resolveHome(env), '.atomcode');
}

export function atomcodeConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(atomcodeDataDir(env), 'config.toml');
}

/** Fingerprint of the effective AtomCode config.toml for model-catalog caching.
 *  Uses nanosecond mtime/ctime resolution so rapid edits invalidate immediately. */
export function atomcodeConfigIdentity(env: NodeJS.ProcessEnv = process.env): string {
  const configPath = atomcodeConfigPath(env);
  try {
    const stat = statSync(configPath, { bigint: true });
    return stat.isFile()
      ? `${configPath}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
      : `${configPath}:nonfile`;
  } catch {
    return `${configPath}:absent`;
  }
}

export function atomcodeMcpConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(atomcodeDataDir(env), 'mcp.json');
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function normalizeAtomcodeDefaultEffort(raw: unknown): CodexReasoningEffort | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = raw.trim().toLowerCase();
  return ATOMCODE_REASONING_EFFORTS.includes(normalized as CodexReasoningEffort)
    ? (normalized as CodexReasoningEffort)
    : undefined;
}

/** Mirror AtomCode's Config::logical_models(): merge legacy [providers.*] and
 *  new-schema [models.*] entries (new schema wins on duplicate keys) into sorted
 *  model capability descriptors.
 *
 *  Note: AtomCode ACP (verified on 5.2.9) advertises and accepts only
 *  `off | high | max` for `reasoning_effort` across every logical model, even
 *  when `config.toml` carries TUI-level `reasoning_effort_levels` such as
 *  `low`/`medium`/`xhigh` (ACP rejects those with -32602). Advertise the exact
 *  ACP-accepted BotMux subset (`ATOMCODE_REASONING_EFFORTS`) so Dashboard and
 *  save validation never offer an unsupported level. */
export function parseAtomcodeConfigModelCapabilities(rawToml: string): DebugModelCapabilities[] {
  let parsed: unknown;
  try {
    // Allow 64-bit TOML integers (> Number.MAX_SAFE_INTEGER) to parse as BigInt
    // instead of throwing and discarding the entire catalog; per-field checks
    // below ignore non-safe-integer values cleanly.
    parsed = parseToml(rawToml, { integersAsBigInt: 'asNeeded' });
  } catch {
    return [];
  }
  if (!isRecord(parsed)) return [];
  const entries = new Map<string, Record<string, unknown>>();
  for (const section of [parsed.providers, parsed.models]) {
    if (!isRecord(section)) continue;
    for (const [id, entry] of Object.entries(section)) {
      if (id.trim() && isRecord(entry)) entries.set(id, entry);
    }
  }
  return [...entries.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([slug, entry]): DebugModelCapabilities => {
      const contextWindow = typeof entry.context_window === 'number'
        && Number.isSafeInteger(entry.context_window)
        && entry.context_window > 0
        ? entry.context_window
        : undefined;
      const defaultReasoningEffort = normalizeAtomcodeDefaultEffort(entry.reasoning_effort);
      return {
        slug,
        serviceTiers: [],
        reasoningEfforts: [...ATOMCODE_REASONING_EFFORTS],
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(defaultReasoningEffort !== undefined ? { defaultReasoningEffort } : {}),
      };
    });
}

/** Mirror AtomCode's Config::logical_models(): merge legacy [providers.*] and
 *  new-schema [models.*] keys into the sorted model-id catalog ACP exposes. */
export function parseAtomcodeConfigModels(rawToml: string): string[] {
  return parseAtomcodeConfigModelCapabilities(rawToml).map(entry => entry.slug);
}

const ATOMCODE_CONFIG_READ_CHUNK_BYTES = 64 * 1024;

async function readRegularFileBoundedUtf8(
  handle: Awaited<ReturnType<typeof open>>,
  maxBytes: number,
): Promise<string | null> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  const scratch = Buffer.allocUnsafe(Math.min(ATOMCODE_CONFIG_READ_CHUNK_BYTES, maxBytes + 1));
  while (true) {
    const remaining = maxBytes + 1 - totalBytes;
    const toRead = Math.min(scratch.length, remaining);
    const { bytesRead } = await handle.read(scratch, 0, toRead, null);
    if (bytesRead === 0) break;
    totalBytes += bytesRead;
    if (totalBytes > maxBytes) return null;
    chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
  }
  return Buffer.concat(chunks, totalBytes).toString('utf8');
}

export async function detectAtomcodeModelCapabilities(
  options?: { env?: NodeJS.ProcessEnv },
): Promise<readonly DebugModelCapabilities[] | null> {
  const env = options?.env ?? process.env;
  const configPath = atomcodeConfigPath(env);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(configPath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > ATOMCODE_CONFIG_MAX_BYTES) return null;
    const raw = await readRegularFileBoundedUtf8(handle, ATOMCODE_CONFIG_MAX_BYTES);
    if (raw === null) return null;
    const capabilities = parseAtomcodeConfigModelCapabilities(raw);
    return capabilities.length > 0 ? capabilities : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export async function detectAtomcodeModels(
  options?: { env?: NodeJS.ProcessEnv },
): Promise<readonly string[] | null> {
  const capabilities = await detectAtomcodeModelCapabilities(options);
  return capabilities ? capabilities.map(entry => entry.slug) : null;
}
