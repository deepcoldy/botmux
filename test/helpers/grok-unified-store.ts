import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from '../../src/services/sqlite-compat.js';

function encodeVarint(value: number | bigint): Buffer {
  let remaining = BigInt(value);
  const bytes: number[] = [];
  while (remaining >= 0x80n) {
    bytes.push(Number(remaining & 0x7fn) | 0x80);
    remaining >>= 7n;
  }
  bytes.push(Number(remaining));
  return Buffer.from(bytes);
}

export function pbBytes(field: number, value: Uint8Array | string): Buffer {
  const data = typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value);
  return Buffer.concat([encodeVarint(field * 8 + 2), encodeVarint(data.length), data]);
}

function pbVarint(field: number, value: number): Buffer {
  return Buffer.concat([encodeVarint(field * 8), encodeVarint(value)]);
}

function putBlob(blobs: Map<string, Buffer>, data: Buffer): string {
  const hex = createHash('sha256').update(data).digest('hex');
  blobs.set(hex, data);
  return hex;
}

function putRef(blobs: Map<string, Buffer>, data: Buffer): Buffer {
  return Buffer.from(putBlob(blobs, data), 'hex');
}

export interface UnifiedFixtureTurn {
  promptId: string;
  requestId?: string;
  userText: string;
  userParts?: Record<string, unknown>[];
  projectedUserText?: string;
  assistantText?: string;
  narrationText?: string;
  reasoningText?: string;
  toolCall?: {
    callId: string;
    toolName: string;
    args: Record<string, unknown>;
    resultText: string;
  };
  /** Null models a persisted but still-running projection. Default end_turn. */
  statusCode?: 1 | 2 | 3 | null;
  notification?: boolean;
}

export interface UnifiedFixtureOptions {
  cwd: string;
  sessionId: string;
  origin?: 'host-native' | 'migrated-from-renderer-cas';
  title?: string;
  createdAtMs?: number;
  updatedAtMs?: number;
}

/** A real two-table SQLite/WAL fixture. The writer stays open until close(), so
 *  readers must observe committed rows through the WAL rather than a close-time
 *  checkpoint into the main database. */
export class GrokUnifiedFixture {
  readonly sessionDir: string;
  readonly sqlitePath: string;
  readonly metaPath: string;
  readonly db: DatabaseSyncLike;
  private turns: UnifiedFixtureTurn[] = [];
  private updatedAt: number;
  private readonly createdAt: number;

  constructor(readonly home: string, private readonly options: UnifiedFixtureOptions) {
    this.sessionDir = join(home, 'agent-host', 'sessions', options.sessionId);
    this.sqlitePath = join(this.sessionDir, 'session.sqlite');
    this.metaPath = join(this.sessionDir, 'meta.json');
    mkdirSync(this.sessionDir, { recursive: true });
    this.createdAt = options.createdAtMs ?? 1_800_000_000_000;
    this.updatedAt = options.updatedAtMs ?? this.createdAt;
    this.db = openDatabaseSyncOrThrow(this.sqlitePath);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA busy_timeout=1000;');
    this.db.exec('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
    this.db.exec('CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
    this.setTurns([]);
  }

  setTurns(turns: UnifiedFixtureTurn[], updatedAtMs?: number): void {
    this.turns = turns;
    this.updatedAt = updatedAtMs ?? this.updatedAt + 1000;
    const blobs = new Map<string, Buffer>();
    let rootHex: string;
    if (turns.length === 0) {
      rootHex = putBlob(blobs, Buffer.alloc(0));
    } else {
      const rootParts: Buffer[] = [];
      turns.forEach((turn, index) => {
        const requestId = turn.requestId ?? `request-${index}-${turn.promptId}`;
        const content = turn.userParts ?? [{ type: 'text', text: `<user_query>\n${turn.userText}\n</user_query>` }];
        rootParts.push(pbBytes(1, putRef(blobs, Buffer.from(JSON.stringify({
          role: 'user', content, providerOptions: { cursor: { requestId } },
        })))));
        if (turn.toolCall) {
          const intermediate: Record<string, unknown>[] = [];
          if (turn.reasoningText) intermediate.push({ type: 'reasoning', text: turn.reasoningText });
          if (turn.narrationText) intermediate.push({ type: 'text', text: turn.narrationText });
          intermediate.push({
            type: 'tool-call', toolCallId: turn.toolCall.callId,
            toolName: turn.toolCall.toolName, args: turn.toolCall.args,
          });
          rootParts.push(pbBytes(1, putRef(blobs, Buffer.from(JSON.stringify({
            role: 'assistant', content: intermediate,
          })))));
          rootParts.push(pbBytes(1, putRef(blobs, Buffer.from(JSON.stringify({
            role: 'tool', id: turn.toolCall.callId,
            content: [{
              type: 'tool-result', toolCallId: turn.toolCall.callId,
              toolName: turn.toolCall.toolName, result: turn.toolCall.resultText,
            }],
          })))));
        }
        if (turn.assistantText !== undefined || (turn.reasoningText && !turn.toolCall)) {
          const parts: Record<string, unknown>[] = [];
          if (turn.reasoningText && !turn.toolCall) parts.push({ type: 'reasoning', text: turn.reasoningText });
          if (turn.assistantText !== undefined) parts.push({ type: 'text', text: turn.assistantText });
          rootParts.push(pbBytes(1, putRef(blobs, Buffer.from(JSON.stringify({ role: 'assistant', content: parts })))));
        }
        const userBlob = Buffer.concat([
          pbBytes(1, turn.projectedUserText ?? turn.userText),
          pbBytes(2, turn.promptId),
          ...(turn.notification ? [pbBytes(15, 'background')] : []),
        ]);
        const status = turn.statusCode === undefined ? 1 : turn.statusCode;
        const turnMeta = status === null
          ? pbBytes(1, turn.promptId)
          : Buffer.concat([pbBytes(1, turn.promptId), pbBytes(5, Buffer.concat([
            pbBytes(1, requestId), pbVarint(2, status),
          ]))]);
        const turnMessage = Buffer.concat([
          pbBytes(1, putRef(blobs, userBlob)), pbBytes(3, requestId),
          pbBytes(10, turn.promptId), pbBytes(1000, turnMeta),
        ]);
        rootParts.push(pbBytes(8, putRef(blobs, pbBytes(1, turnMessage))));
      });
      rootParts.push(pbBytes(9, `file://${resolve(this.options.cwd)}`));
      rootHex = putBlob(blobs, Buffer.concat(rootParts));
    }

    this.db.exec('BEGIN');
    try {
      this.db.prepare('INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)').run(
        'agentHost:sessionManifest', JSON.stringify({
          sessionId: this.options.sessionId, origin: this.options.origin ?? 'host-native',
          createdAtMs: this.createdAt, migratedBlobCount: 0, manifestVersion: 1,
          latestRootBlobIdHex: rootHex,
        }),
      );
      const insert = this.db.prepare('INSERT OR REPLACE INTO cursorDiskKV (key, value) VALUES (?, ?)');
      for (const [hex, data] of blobs) insert.run(`agentKv:blob:${hex}`, data);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    writeFileSync(this.metaPath, JSON.stringify({
      schemaVersion: 1,
      sessionId: this.options.sessionId,
      origin: this.options.origin ?? 'host-native',
      createdAtMs: this.createdAt,
      updatedAtMs: this.updatedAt,
      ...(this.options.title !== undefined ? { title: this.options.title } : {}),
      isArchived: false,
      workspacePaths: [resolve(this.options.cwd)],
      latestRootBlobIdHex: rootHex,
    }));
  }

  writeUsage(turns: Record<string, unknown>[]): void {
    writeFileSync(join(this.sessionDir, 'usage.json'), JSON.stringify({ turns }));
  }

  writeLease(daemonPid: number, clientPid = daemonPid): string {
    const dir = join(this.home, 'agent-host', 'session-leases');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${this.options.sessionId}.lock`);
    writeFileSync(path, `${daemonPid}\n/tmp/agent-host.sock\n${clientPid}\n${this.updatedAt}000\n`);
    return path;
  }

  close(): void {
    this.db.close();
  }
}
