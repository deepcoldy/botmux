import { closeSync, existsSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { openDatabaseSyncNow } from './sqlite-compat.js';
import type { SessionContextUsage, SessionTokenUsage } from '../core/cost-calculator.js';
import type { ModelTokenUsage } from './model-token-usage.js';

interface ProtoField {
  wireType: number;
  val: number | Buffer;
}

/** Decode protobuf wire format fields into a map of field_number -> ProtoField[] */
export function decodeProtoBuffer(buf: Buffer): Map<number, ProtoField[]> {
  const fields = new Map<number, ProtoField[]>();
  let i = 0;
  const len = buf.length;

  while (i < len) {
    let key = 0;
    let shift = 0;
    while (i < len) {
      const b = buf[i++];
      key |= (b & 0x7f) << shift;
      shift += 7;
      if (!(b & 0x80)) break;
    }
    const fieldNum = key >> 3;
    const wireType = key & 0x07;

    if (wireType === 0) {
      // Varint
      let val = 0;
      shift = 0;
      while (i < len) {
        const b = buf[i++];
        val += (b & 0x7f) * Math.pow(2, shift);
        shift += 7;
        if (!(b & 0x80)) break;
      }
      let list = fields.get(fieldNum);
      if (!list) { list = []; fields.set(fieldNum, list); }
      list.push({ wireType, val });
    } else if (wireType === 2) {
      // Length-delimited (bytes, string, embedded message)
      let length = 0;
      shift = 0;
      while (i < len) {
        const b = buf[i++];
        length += (b & 0x7f) * Math.pow(2, shift);
        shift += 7;
        if (!(b & 0x80)) break;
      }
      if (i + length > len) break; // Truncated buffer
      const val = buf.subarray(i, i + length);
      i += length;
      let list = fields.get(fieldNum);
      if (!list) { list = []; fields.set(fieldNum, list); }
      list.push({ wireType, val });
    } else if (wireType === 1) {
      // 64-bit fixed
      i += 8;
    } else if (wireType === 5) {
      // 32-bit fixed
      i += 4;
    } else {
      // Unknown or unsupported wire type
      break;
    }
  }

  return fields;
}

export interface AntigravityStepUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  reasoningTokens: number;
  model: string;
  /** Native user-facing model name, distinct from internal execution IDs. */
  modelDisplayName?: string;
}

export function parseGenMetadataRow(raw: Buffer | Uint8Array): AntigravityStepUsage | null {
  if (!raw || raw.length === 0) return null;
  const data = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  const top = decodeProtoBuffer(data);
  const f1List = top.get(1);
  if (!f1List || f1List.length === 0) return null;
  const f1Raw = f1List[0].val;
  if (!f1Raw || (typeof f1Raw !== 'object')) return null;
  const f1Buf = Buffer.isBuffer(f1Raw) ? f1Raw : Buffer.from(f1Raw as Uint8Array);

  const f1 = decodeProtoBuffer(f1Buf);
  const displayName = f1.get(21)?.[0]?.val;
  const modelDisplayName = displayName instanceof Uint8Array ? Buffer.from(displayName).toString('utf8').trim() : undefined;
  let model = '';
  const modelList = f1.get(19);
  if (modelList && modelList.length > 0 && typeof modelList[0].val === 'object') {
    const mBuf = Buffer.isBuffer(modelList[0].val) ? modelList[0].val : Buffer.from(modelList[0].val as Uint8Array);
    model = mBuf.toString('utf8').trim();
  }

  const f4List = f1.get(4);
  if (!f4List || f4List.length === 0 || typeof f4List[0].val !== 'object') {
    return model || modelDisplayName ? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0, model,
      ...(modelDisplayName ? { modelDisplayName } : {}) } : null;
  }

  const f4Buf = Buffer.isBuffer(f4List[0].val) ? f4List[0].val : Buffer.from(f4List[0].val as Uint8Array);
  const f4 = decodeProtoBuffer(f4Buf);
  const inputTokens = typeof f4.get(2)?.[0]?.val === 'number' ? (f4.get(2)![0].val as number) : 0;
  const outputTokens = typeof f4.get(3)?.[0]?.val === 'number' ? (f4.get(3)![0].val as number) : 0;
  const cacheReadTokens = typeof f4.get(5)?.[0]?.val === 'number' ? (f4.get(5)![0].val as number) : 0;
  const reasoningTokens = typeof f4.get(9)?.[0]?.val === 'number' ? (f4.get(9)![0].val as number) : 0;

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    reasoningTokens,
    model,
    ...(modelDisplayName ? { modelDisplayName } : {}),
  };
}

export function getAntigravityModelContextWindow(model: string): number {
  const m = model.toLowerCase();
  if (m.includes('claude')) {
    if (m.includes('1m')) return 1_000_000;
    return 200_000;
  }
  if (m.includes('gemini')) {
    return 1_000_000;
  }
  return 1_000_000;
}

export interface AntigravityUsageReadResult {
  agg: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreateTokens: number;
    model: string;
    turns: number;
    latestCodexUsage: SessionTokenUsage | null;
    latestContextUsage: SessionContextUsage | null;
    latestCodexUsageSource: null;
    latestContextUsageSource: null;
    modelSource: null;
    turnInputTokens: number;
    turnOutputTokens: number;
    reasoningEffort: string;
  };
  result: SessionTokenUsage | null;
}

/** Read recent native generation metadata, including the newest row identity so
 * callers can distinguish a genuinely new generation from a DB/WAL-only write. */
export function readLatestAntigravityRuntimeObservation(
  cliSessionId: string,
  opts?: { conversationsDir?: string },
): { model?: string; latestRowIdx?: number } {
  const dbPath = antigravityRuntimeDbPath(cliSessionId, opts);
  if (!dbPath || !existsSync(dbPath)) return {};
  const db = openDatabaseSyncNow(dbPath, { readOnly: true });
  if (!db) return {};
  try {
    // Most recent row normally carries the model. Keep a small backward window
    // for partial metadata without rereading all historical token counts.
    const rows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx DESC LIMIT 16').all() as Array<{ idx: unknown; data: unknown }>;
    const rawIdx = rows[0]?.idx;
    const latestRowIdx = typeof rawIdx === 'number' && Number.isSafeInteger(rawIdx)
      ? rawIdx
      : typeof rawIdx === 'bigint' && rawIdx >= 0 && rawIdx <= BigInt(Number.MAX_SAFE_INTEGER)
        ? Number(rawIdx)
        : undefined;
    for (const row of rows) {
      if (!(row.data instanceof Uint8Array)) continue;
      const parsed = parseGenMetadataRow(row.data);
      // f19 is the execution/routing ID; orchestrator calls may end on an
      // internal worker. f21 is the native display identity for that call.
      const model = (parsed?.modelDisplayName
        || (parsed?.model.endsWith('-worker-agy') ? undefined : parsed?.model))?.trim();
      if (model) return { model, ...(latestRowIdx !== undefined ? { latestRowIdx } : {}) };
    }
    return latestRowIdx !== undefined ? { latestRowIdx } : {};
  } catch { /* unavailable/old schema: keep identity unknown */ }
  finally { try { db.close(); } catch { /* best-effort */ } }
  return {};
}

/** Read only recent native generation metadata for the session's model.
 * Independent of usage display and transcript growth; WAL commits may precede
 * the next transcript record. Missing evidence never invents a default model. */
export function readLatestAntigravityRuntime(
  cliSessionId: string,
  opts?: { conversationsDir?: string },
): { model?: string } {
  const { model } = readLatestAntigravityRuntimeObservation(cliSessionId, opts);
  return model ? { model } : {};
}

function antigravityRuntimeDbPath(cliSessionId: string, opts?: { conversationsDir?: string }): string | undefined {
  if (!cliSessionId || !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(cliSessionId)) return;
  return join(opts?.conversationsDir ?? join(homedir(), '.gemini', 'antigravity-cli', 'conversations'), `${cliSessionId}.db`);
}

/** SQLite database header magic (16 bytes, NUL-terminated). */
const SQLITE_HEADER_MAGIC = Buffer.from('SQLite format 3\0', 'latin1');

/**
 * Read the SQLite file change counter from the database header (big-endian
 * uint32 at byte offset 24). In rollback-journal mode it is incremented on
 * every transaction that commits a change to the main database file and is
 * untouched by read-only opens/queries, so it is a monotonic commit token for
 * that journal mode.
 *
 * This closes a real detection hole in the stat-only signature below: a tiny
 * model-row commit can stay inside the same 4 KiB page (size unchanged) and be
 * timestamped inside the same filesystem time slice (mtimeNs unchanged, as
 * observed on loaded self-hosted runners and under VM clock coalescing), so
 * dev/ino/size/mtimeNs alone collide and the poller skips the reopen and loses
 * the model switch. Reading 100 header bytes is far cheaper than opening
 * SQLite and does not count as a database open. Returns undefined for a
 * non-SQLite / unreadable / truncated file (callers then rely on stat only).
 *
 * WAL mode does not bump this main-file counter until checkpoint; WAL commits
 * are covered by {@link readSqliteWalToken} plus the `-wal` size stat.
 */
function readSqliteChangeCounter(dbPath: string): number | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(dbPath, 'r');
    const header = Buffer.alloc(100);
    const bytesRead = readSync(fd, header, 0, header.length, 0);
    if (bytesRead < header.length || !header.subarray(0, 16).equals(SQLITE_HEADER_MAGIC)) return undefined;
    return header.readUInt32BE(24);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* best-effort */ } }
  }
}

/** SQLite WAL header magic values; the low bit selects checksum byte order. */
const SQLITE_WAL_MAGICS = new Set([0x377f0682, 0x377f0683]);

/**
 * Token that changes on every committed WAL transaction, not just every
 * generation reset. It pairs the two WAL header salts (constant within a
 * generation, rewritten on each reset) with the index of the highest commit
 * frame belonging to that generation.
 *
 * Why the frame index is needed: a WAL reset does not truncate the physical
 * file. After a reset the new generation reuses slots inside the old high-water
 * mark, so for the first several commits the -wal size stays constant, the
 * header salt stays constant within the generation, and the main-database
 * change counter does not move until checkpoint. With mtime in the same time
 * slice the salt-only signature repeats for consecutive commits and the model
 * switch is missed. Within a generation every commit appends at least one frame
 * and the commit frame (frame header bytes 4..7, post-commit db size in pages,
 * nonzero only on the commit frame) index advances, so salt + commit index is a
 * per-commit token.
 *
 * Frame layout: 32-byte header, then frames of 24-byte header + one page. In
 * the steady state the tail carries the current generation, so scan back to the
 * latest commit frame; right after a reset the tail is stale and the current
 * frames are the prefix, so scan forward to the first stale-salt frame.
 * Returns 'absent' without a WAL and 'short:<n>' for a truncated header.
 */
function readSqliteWalToken(walPath: string): string {
  let fd: number | undefined;
  try {
    const handle = openSync(walPath, 'r');
    fd = handle;
    const header = Buffer.alloc(32);
    const headerBytes = readSync(handle, header, 0, header.length, 0);
    if (headerBytes < 24) return `short:${headerBytes}`;
    const salt1 = header.readUInt32BE(16);
    const salt2 = header.readUInt32BE(20);
    const salt = `${salt1.toString(16)}-${salt2.toString(16)}`;
    if (!SQLITE_WAL_MAGICS.has(header.readUInt32BE(0))) return 'bad';
    const pageSize = header.readUInt32BE(8);
    if (!Number.isInteger(pageSize) || pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0) {
      return salt;
    }
    const size = fstatSync(handle).size;
    const frameSize = 24 + pageSize;
    const totalFrames = Math.max(0, Math.floor((size - 32) / frameSize));
    const frameHeader = Buffer.alloc(24);
    const readFrame = (index: number): boolean => {
      const offset = 32 + index * frameSize;
      return readSync(handle, frameHeader, 0, frameHeader.length, offset) >= 24;
    };
    const hasCurrentSalt = () => frameHeader.readUInt32BE(8) === salt1 && frameHeader.readUInt32BE(12) === salt2;
    const isCommitFrame = () => frameHeader.readUInt32BE(4) !== 0;
    let lastCommitFrame = -1;
    if (totalFrames > 0 && readFrame(totalFrames - 1) && hasCurrentSalt()) {
      // Tail belongs to the current generation (the common steady state): scan
      // back to the latest commit frame, usually the last frame itself.
      for (let i = totalFrames - 1; i >= 0; i -= 1) {
        if (!readFrame(i) || !hasCurrentSalt()) break;
        if (isCommitFrame()) { lastCommitFrame = i; break; }
      }
    } else {
      // A reset restarted frame numbering at 0 while the physical tail still
      // holds the previous generation's frames: current-generation frames are
      // the prefix, so scan forward until the first stale-salt frame.
      for (let i = 0; i < totalFrames; i += 1) {
        if (!readFrame(i) || !hasCurrentSalt()) break;
        if (isCommitFrame()) lastCommitFrame = i;
      }
    }
    return `${salt}#${lastCommitFrame}`;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unread';
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* best-effort */ } }
  }
}

/** WAL commits need not change the main database. Sample before reading so a
 * concurrent commit cannot be cached as though that newer snapshot was read.
 * Exclude ctime: opening a WAL read-only may change that metadata without any
 * new database content, which would invalidate every successful cache read.
 *
 * Three content tokens make the signature collision-proof across journal
 * modes and WAL generation resets, where stat fields alone can coincide:
 *   - `cc`: main-database change counter (monotonic per rollback commit);
 *   - `ws`: WAL salts plus the latest commit-frame index (changes on every WAL
 *     generation reset and every committed WAL transaction, including commits
 *     that overwrite slots inside the old high-water mark);
 *   - the `-wal` size/mtime stat as a coarse extra signal. */
export function antigravityRuntimeSignature(cliSessionId: string, opts?: { conversationsDir?: string }): string | undefined {
  const dbPath = antigravityRuntimeDbPath(cliSessionId, opts);
  if (!dbPath) return;
  const signature = (path: string, optional = false): string => {
    try {
      const st = statSync(path, { bigint: true });
      if (!st.isFile()) throw new Error('Not a native database file');
      return [st.dev, st.ino, st.size, st.mtimeNs].join(':');
    } catch (error) {
      if (optional && (error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent';
      throw error;
    }
  };
  try {
    const dbSignature = signature(dbPath);
    const walPath = `${dbPath}-wal`;
    const walSignature = signature(walPath, true);
    const changeCounter = readSqliteChangeCounter(dbPath);
    const walToken = readSqliteWalToken(walPath);
    return `${dbSignature}|${walSignature}|cc=${changeCounter ?? 'na'}|ws=${walToken}`;
  } catch { return; }
}

export function readAntigravityTokenUsage(
  cliSessionId: string,
  opts?: { conversationsDir?: string; dbPath?: string },
): AntigravityUsageReadResult | null {
  if (!cliSessionId || !/^[a-zA-Z0-9._-]+$/.test(cliSessionId)) return null;

  const dbPath = opts?.dbPath
    ?? join(opts?.conversationsDir ?? join(homedir(), '.gemini', 'antigravity-cli', 'conversations'), `${cliSessionId}.db`);
  if (!existsSync(dbPath)) return null;

  const db = openDatabaseSyncNow(dbPath, { readOnly: true });
  if (!db) return null;

  try {
    const rows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all() as Array<{ idx: unknown; data: unknown }>;
    if (!rows || rows.length === 0) return null;

    let totalInput = 0;
    let totalOutput = 0;
    let totalCacheRead = 0;
    let turns = 0;
    let latestModel = '';
    const models = new Map<string, ModelTokenUsage>();
    let lastStepInput = 0;
    let lastStepCache = 0;

    for (const row of rows) {
      const data = Buffer.isBuffer(row.data)
        ? row.data
        : (row.data instanceof Uint8Array ? Buffer.from(row.data) : null);
      if (!data) continue;
      const parsed = parseGenMetadataRow(data);
      if (!parsed) continue;

      if (parsed.model) latestModel = parsed.model;
      const usage = models.get(parsed.model) ?? { model: parsed.model, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 };
      usage.inputTokens += parsed.inputTokens;
      usage.outputTokens += parsed.outputTokens;
      usage.cacheReadTokens += parsed.cacheReadTokens;
      models.set(parsed.model, usage);
      totalInput += parsed.inputTokens;
      totalOutput += parsed.outputTokens;
      totalCacheRead += parsed.cacheReadTokens;
      if (parsed.outputTokens > 0) turns++;

      lastStepInput = parsed.inputTokens;
      lastStepCache = parsed.cacheReadTokens;
    }

    const usedTokens = lastStepInput + lastStepCache;
    const windowTokens = getAntigravityModelContextWindow(latestModel);
    const percentUsed = windowTokens > 0
      ? Math.max(0, Math.min(100, Math.round((usedTokens / windowTokens) * 100)))
      : undefined;

    const latestContextUsage: SessionContextUsage = {
      usedTokens,
      windowTokens,
      ...(percentUsed !== undefined ? { percentUsed } : {}),
    };

    const rawInput = totalInput + totalCacheRead;
    const result: SessionTokenUsage = {
      in: rawInput,
      out: totalOutput,
      inputTokens: totalInput,
      outputTokens: totalOutput,
      cacheReadTokens: totalCacheRead,
      cacheCreateTokens: 0,
      // A mixed aggregate has no single execution model. Preserve each model
      // for accounting; card identity is read independently above.
      model: models.size === 1 ? latestModel : '',
      models: [...models.values()].sort((a, b) => a.model.localeCompare(b.model)),
      turns,
    };

    const agg = {
      inputTokens: totalInput,
      outputTokens: totalOutput,
      cacheReadTokens: totalCacheRead,
      cacheCreateTokens: 0,
      model: latestModel,
      turns,
      latestCodexUsage: null,
      latestContextUsage: usedTokens > 0 ? latestContextUsage : null,
      latestCodexUsageSource: null,
      latestContextUsageSource: null,
      modelSource: null,
      turnInputTokens: 0,
      turnOutputTokens: 0,
      reasoningEffort: '',
    };

    return { agg, result };
  } catch {
    return null;
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}
