import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import {
  acquireFileLock,
  appendLineDurable,
  atomicWriteFile,
  canonicalJson,
  ensureSafeSubdir,
  FORBIDDEN_OBJECT_KEYS,
  IDENTITY_NAME_KEYS,
  isPathInsideRoot,
  isPlainRecord,
  isProtectedTraceRecord,
  PERSON_CONTAINER_KEYS,
  pseudonymizeImId,
  RAW_IM_ID_EXACT_RE,
  RAW_IM_ID_RE,
  readBoundedFileNoFollow,
  SAFE_CODE_IM_IDENTIFIERS,
  safeJsonParse,
  sanitizeSingleLine,
  scrubText,
  scrubValue,
  SecurityError,
  sha256Hex,
  timingSafeTokenEqual,
  tryLstat,
  validateSafeFilenameId,
  writeFileExclusiveAtomic,
  type ScrubOptions,
} from './security.js';
import type { TraceCursorMap } from './storage.js';
import type {
  ExportedTraceRecord,
  TraceBundleV1,
  TraceListItem,
  TraceMode,
} from './types.js';

export { isProtectedTraceRecord };

const MAX_META_BYTES = 512 * 1024;
const MAX_REPORT_BYTES = 256 * 1024;
const MAX_EVENTS_BYTES = 4 * 1024 * 1024;
const MAX_HUB_RECORD_BYTES = 8 * 1024 * 1024;
const MAX_EVENTS_KEPT = 200;
const EVENTS_SCAN_CHUNK_BYTES = 64 * 1024;
const MAX_SCAN_JSON_DEPTH = 128;
const MAX_SCAN_CANDIDATE_BYTES = 16;
const TYPE_KEY_BYTES = new Uint8Array([0x74, 0x79, 0x70, 0x65]); // "type"
const KIND_KEY_BYTES = new Uint8Array([0x6b, 0x69, 0x6e, 0x64]); // "kind"
const FORBIDDEN_KEY_BYTES_LIST: readonly Uint8Array[] = [...FORBIDDEN_OBJECT_KEYS].map(
  (k) => Uint8Array.from(Buffer.from(k, 'utf8')),
);
const TURN_REDACTED_VALUE_BYTES = new Uint8Array([
  0x74, 0x75, 0x72, 0x6e, 0x5f, 0x72, 0x65, 0x64, 0x61, 0x63, 0x74, 0x65, 0x64,
]); // "turn_redacted"
const TRUE_LITERAL_BYTES = new Uint8Array([0x74, 0x72, 0x75, 0x65]);
const FALSE_LITERAL_BYTES = new Uint8Array([0x66, 0x61, 0x6c, 0x73, 0x65]);
const NULL_LITERAL_BYTES = new Uint8Array([0x6e, 0x75, 0x6c, 0x6c]);
const STRICT_ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const MAX_VALID_EPOCH_MS = 253_402_300_799_999; // 9999-12-31T23:59:59.999Z
const DATE_DIR_RE = /^\d{4}-\d{2}-\d{2}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function readOptionalJson(filePath: string, maxBytes: number): unknown {
  const st = tryLstat(filePath);
  if (!st || st.isSymbolicLink() || !st.isFile()) return undefined;
  try {
    return safeJsonParse(readBoundedFileNoFollow(filePath, maxBytes).toString('utf8'));
  } catch {
    return undefined;
  }
}

export function normalizeIsoTimestamp(raw: unknown): string | undefined {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0 || raw > MAX_VALID_EPOCH_MS) return undefined;
    try {
      return new Date(raw).toISOString();
    } catch {
      return undefined;
    }
  }
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64 || !STRICT_ISO_TIMESTAMP_RE.test(trimmed)) return undefined;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms < 0 || ms > MAX_VALID_EPOCH_MS) return undefined;
  // Reject rolled-over calendar dates such as 2026-02-31.
  const year = Number(trimmed.slice(0, 4));
  const month = Number(trimmed.slice(5, 7));
  const day = Number(trimmed.slice(8, 10));
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    return undefined;
  }
  try {
    return new Date(ms).toISOString();
  } catch {
    return undefined;
  }
}

const CONTAINER_OBJ = 1;
const CONTAINER_ARR = 2;

const EXPECT_LINE_START = 0;
const EXPECT_VALUE = 1;
const EXPECT_OBJ_KEY_OR_END = 2;
const EXPECT_OBJ_KEY = 3;
const EXPECT_OBJ_COLON = 4;
const EXPECT_OBJ_COMMA_OR_END = 5;
const EXPECT_ARR_VAL_OR_END = 6;
const EXPECT_ARR_COMMA_OR_END = 7;
const EXPECT_LINE_END = 8;

const MODE_STRUCT = 0;
const MODE_STRING = 1;
const MODE_LITERAL = 2;
const MODE_NUMBER = 3;

const STR_NORMAL = 0;
const STR_ESCAPE = 1;
const STR_UNICODE = 2;

const CAPTURE_NONE = 0;
const CAPTURE_KEY = 1;
const CAPTURE_VALUE = 2;

const NUM_SIGN = 0;
const NUM_ZERO = 1;
const NUM_INT = 2;
const NUM_DOT = 3;
const NUM_FRAC = 4;
const NUM_EXP_SIGN = 5;
const NUM_EXP_FIRST = 6;
const NUM_EXP = 7;

function parseHexDigit(b: number): number {
  if (b >= 0x30 && b <= 0x39) return b - 0x30;
  if (b >= 0x41 && b <= 0x46) return b - 0x41 + 10;
  if (b >= 0x61 && b <= 0x66) return b - 0x61 + 10;
  return -1;
}

function isJsonWhitespace(b: number): boolean {
  return b === 0x20 || b === 0x09 || b === 0x0d || b === 0x0a;
}

function bytesEqualSlice(buf: Uint8Array, len: number, target: Uint8Array): boolean {
  if (len !== target.length) return false;
  for (let i = 0; i < len; i += 1) {
    if (buf[i] !== target[i]) return false;
  }
  return true;
}

export interface JsonlProtectedScanResult {
  hasProtectedMarker: boolean;
  malformed: boolean;
}

/**
 * O(n)-time, O(1)-memory, cross-chunk finite-state JSONL scanner that detects object properties
 * whose decoded key is `"type"` or `"kind"` and whose decoded string value is `"turn_redacted"`.
 * Handles arbitrary RFC 8259 whitespace, JSON escapes (including split `\uXXXX` and surrogate pairs),
 * multi-byte UTF-8, and nested objects/arrays up to MAX_SCAN_JSON_DEPTH (128).
 * Never matches pseudo-markers embedded inside string values, and reports malformed/over-deep input
 * so callers can fail closed.
 */
export class TurnRedactedJsonlScanner {
  hasProtectedMarker = false;
  malformed = false;

  private readonly stack = new Uint8Array(MAX_SCAN_JSON_DEPTH);
  private depth = 0;
  private expect = EXPECT_LINE_START;
  private mode = MODE_STRUCT;

  private strMode = STR_NORMAL;
  private strCapture = CAPTURE_NONE;
  private utf8Remaining = 0;
  private utf8Min = 0x80;
  private utf8Max = 0xbf;
  private unicodeDigits = 0;
  private unicodeValue = 0;
  private pendingHighSurrogate = 0;
  private readonly candBuf = new Uint8Array(MAX_SCAN_CANDIDATE_BYTES);
  private candLen = 0;
  private candOverflow = false;
  private keyMatchedTarget = false;

  private litTarget: Uint8Array = NULL_LITERAL_BYTES;
  private litPos = 0;
  private numState = NUM_INT;

  private afterValue(): void {
    if (this.depth === 0) {
      this.expect = EXPECT_LINE_END;
    } else if (this.stack[this.depth - 1] === CONTAINER_OBJ) {
      this.expect = EXPECT_OBJ_COMMA_OR_END;
    } else {
      this.expect = EXPECT_ARR_COMMA_OR_END;
    }
  }

  private startString(capture: number): void {
    this.mode = MODE_STRING;
    this.strMode = STR_NORMAL;
    this.strCapture = capture;
    this.utf8Remaining = 0;
    this.utf8Min = 0x80;
    this.utf8Max = 0xbf;
    this.unicodeDigits = 0;
    this.unicodeValue = 0;
    this.pendingHighSurrogate = 0;
    this.candLen = 0;
    this.candOverflow = false;
  }

  private consumeUtf8Byte(b: number): boolean {
    if (this.utf8Remaining > 0) {
      if (b < this.utf8Min || b > this.utf8Max) {
        this.malformed = true;
        return false;
      }
      this.utf8Remaining -= 1;
      this.utf8Min = 0x80;
      this.utf8Max = 0xbf;
      return true;
    }
    if (b >= 0xc2 && b <= 0xdf) {
      this.utf8Remaining = 1;
      this.utf8Min = 0x80;
      this.utf8Max = 0xbf;
      return true;
    }
    if (b === 0xe0) {
      this.utf8Remaining = 2;
      this.utf8Min = 0xa0;
      this.utf8Max = 0xbf;
      return true;
    }
    if ((b >= 0xe1 && b <= 0xec) || b === 0xee || b === 0xef) {
      this.utf8Remaining = 2;
      this.utf8Min = 0x80;
      this.utf8Max = 0xbf;
      return true;
    }
    if (b === 0xed) {
      this.utf8Remaining = 2;
      this.utf8Min = 0x80;
      this.utf8Max = 0x9f;
      return true;
    }
    if (b === 0xf0) {
      this.utf8Remaining = 3;
      this.utf8Min = 0x90;
      this.utf8Max = 0xbf;
      return true;
    }
    if (b >= 0xf1 && b <= 0xf3) {
      this.utf8Remaining = 3;
      this.utf8Min = 0x80;
      this.utf8Max = 0xbf;
      return true;
    }
    if (b === 0xf4) {
      this.utf8Remaining = 3;
      this.utf8Min = 0x80;
      this.utf8Max = 0x8f;
      return true;
    }
    this.malformed = true;
    return false;
  }

  private startLiteral(target: Uint8Array): void {
    this.mode = MODE_LITERAL;
    this.litTarget = target;
    this.litPos = 1;
  }

  private startNumber(firstByte: number): void {
    this.mode = MODE_NUMBER;
    if (firstByte === 0x2d) {
      this.numState = NUM_SIGN;
    } else if (firstByte === 0x30) {
      this.numState = NUM_ZERO;
    } else {
      this.numState = NUM_INT;
    }
  }

  private pushCandidateCodePoint(codePoint: number): void {
    if (this.strCapture === CAPTURE_NONE || this.candOverflow) return;
    if (codePoint < 0 || codePoint >= 0x80 || this.candLen >= MAX_SCAN_CANDIDATE_BYTES) {
      this.candOverflow = true;
      return;
    }
    this.candBuf[this.candLen] = codePoint;
    this.candLen += 1;
  }

  private flushPendingSurrogate(): void {
    if (this.pendingHighSurrogate !== 0) {
      this.pendingHighSurrogate = 0;
      this.pushCandidateCodePoint(0xfffd);
    }
  }

  feed(chunk: Uint8Array): void {
    const len = chunk.length;
    for (let i = 0; i < len; i += 1) {
      if (this.hasProtectedMarker || this.malformed) return;
      const b = chunk[i]!;

      if (this.mode === MODE_STRING) {
        if (this.strMode === STR_NORMAL) {
          if (this.utf8Remaining > 0) {
            if (!this.consumeUtf8Byte(b)) return;
            continue;
          }
          if (this.strCapture === CAPTURE_NONE && this.pendingHighSurrogate === 0) {
            // Fast path for non-candidate strings (e.g., multi-megabyte log payloads).
            while (i < len) {
              const c = chunk[i]!;
              if (c >= 0x80) {
                if (!this.consumeUtf8Byte(c)) return;
                i += 1;
                while (this.utf8Remaining > 0 && i < len) {
                  if (!this.consumeUtf8Byte(chunk[i]!)) return;
                  i += 1;
                }
                continue;
              }
              if (c === 0x22) {
                this.mode = MODE_STRUCT;
                this.afterValue();
                break;
              }
              if (c === 0x5c) {
                this.strMode = STR_ESCAPE;
                break;
              }
              if (c < 0x20) {
                this.malformed = true;
                return;
              }
              i += 1;
            }
            continue;
          }
          if (b === 0x22) {
            this.flushPendingSurrogate();
            const capture = this.strCapture;
            this.mode = MODE_STRUCT;
            if (capture === CAPTURE_KEY) {
              if (!this.candOverflow) {
                for (let k = 0; k < FORBIDDEN_KEY_BYTES_LIST.length; k += 1) {
                  if (bytesEqualSlice(this.candBuf, this.candLen, FORBIDDEN_KEY_BYTES_LIST[k]!)) {
                    this.malformed = true;
                    return;
                  }
                }
              }
              this.keyMatchedTarget = !this.candOverflow && (
                bytesEqualSlice(this.candBuf, this.candLen, TYPE_KEY_BYTES)
                || bytesEqualSlice(this.candBuf, this.candLen, KIND_KEY_BYTES)
              );
              this.expect = EXPECT_OBJ_COLON;
            } else if (capture === CAPTURE_VALUE) {
              if (!this.candOverflow && bytesEqualSlice(this.candBuf, this.candLen, TURN_REDACTED_VALUE_BYTES)) {
                this.hasProtectedMarker = true;
                return;
              }
              this.afterValue();
            } else {
              this.afterValue();
            }
          } else if (b === 0x5c) {
            this.strMode = STR_ESCAPE;
          } else if (b < 0x20) {
            this.malformed = true;
            return;
          } else if (b >= 0x80) {
            this.flushPendingSurrogate();
            this.candOverflow = true;
            if (!this.consumeUtf8Byte(b)) return;
          } else {
            this.flushPendingSurrogate();
            if (!this.candOverflow) {
              if (this.candLen < MAX_SCAN_CANDIDATE_BYTES) {
                this.candBuf[this.candLen] = b;
                this.candLen += 1;
              } else {
                this.candOverflow = true;
              }
            }
          }
        } else if (this.strMode === STR_ESCAPE) {
          if (b === 0x75) {
            this.strMode = STR_UNICODE;
            this.unicodeDigits = 0;
            this.unicodeValue = 0;
          } else {
            this.flushPendingSurrogate();
            let decoded = -1;
            switch (b) {
              case 0x22: decoded = 0x22; break;
              case 0x5c: decoded = 0x5c; break;
              case 0x2f: decoded = 0x2f; break;
              case 0x62: decoded = 0x08; break;
              case 0x66: decoded = 0x0c; break;
              case 0x6e: decoded = 0x0a; break;
              case 0x72: decoded = 0x0d; break;
              case 0x74: decoded = 0x09; break;
              default:
                this.malformed = true;
                return;
            }
            this.strMode = STR_NORMAL;
            this.pushCandidateCodePoint(decoded);
          }
        } else {
          // STR_UNICODE
          const digit = parseHexDigit(b);
          if (digit < 0) {
            this.malformed = true;
            return;
          }
          this.unicodeValue = (this.unicodeValue << 4) | digit;
          this.unicodeDigits += 1;
          if (this.unicodeDigits === 4) {
            const code = this.unicodeValue;
            this.strMode = STR_NORMAL;
            if (this.pendingHighSurrogate !== 0) {
              if (code >= 0xdc00 && code <= 0xdfff) {
                const combined = 0x10000 + ((this.pendingHighSurrogate - 0xd800) << 10) + (code - 0xdc00);
                this.pendingHighSurrogate = 0;
                this.pushCandidateCodePoint(combined);
              } else {
                this.pendingHighSurrogate = 0;
                this.pushCandidateCodePoint(0xfffd);
                if (code >= 0xd800 && code <= 0xdbff) {
                  this.pendingHighSurrogate = code;
                } else {
                  this.pushCandidateCodePoint(code);
                }
              }
            } else if (code >= 0xd800 && code <= 0xdbff) {
              this.pendingHighSurrogate = code;
            } else {
              this.pushCandidateCodePoint(code);
            }
          }
        }
        continue;
      }

      if (this.mode === MODE_LITERAL) {
        if (b !== this.litTarget[this.litPos]) {
          this.malformed = true;
          return;
        }
        this.litPos += 1;
        if (this.litPos === this.litTarget.length) {
          this.mode = MODE_STRUCT;
          this.afterValue();
        }
        continue;
      }

      if (this.mode === MODE_NUMBER) {
        let terminated = false;
        switch (this.numState) {
          case NUM_SIGN:
            if (b === 0x30) this.numState = NUM_ZERO;
            else if (b >= 0x31 && b <= 0x39) this.numState = NUM_INT;
            else { this.malformed = true; return; }
            break;
          case NUM_ZERO:
            if (b === 0x2e) this.numState = NUM_DOT;
            else if (b === 0x65 || b === 0x45) this.numState = NUM_EXP_SIGN;
            else if (b >= 0x30 && b <= 0x39) { this.malformed = true; return; }
            else terminated = true;
            break;
          case NUM_INT:
            if (b >= 0x30 && b <= 0x39) { /* stay */ }
            else if (b === 0x2e) this.numState = NUM_DOT;
            else if (b === 0x65 || b === 0x45) this.numState = NUM_EXP_SIGN;
            else terminated = true;
            break;
          case NUM_DOT:
            if (b >= 0x30 && b <= 0x39) this.numState = NUM_FRAC;
            else { this.malformed = true; return; }
            break;
          case NUM_FRAC:
            if (b >= 0x30 && b <= 0x39) { /* stay */ }
            else if (b === 0x65 || b === 0x45) this.numState = NUM_EXP_SIGN;
            else terminated = true;
            break;
          case NUM_EXP_SIGN:
            if (b === 0x2b || b === 0x2d) this.numState = NUM_EXP_FIRST;
            else if (b >= 0x30 && b <= 0x39) this.numState = NUM_EXP;
            else { this.malformed = true; return; }
            break;
          case NUM_EXP_FIRST:
            if (b >= 0x30 && b <= 0x39) this.numState = NUM_EXP;
            else { this.malformed = true; return; }
            break;
          case NUM_EXP:
            if (b >= 0x30 && b <= 0x39) { /* stay */ }
            else terminated = true;
            break;
          default:
            this.malformed = true;
            return;
        }
        if (terminated) {
          this.mode = MODE_STRUCT;
          this.afterValue();
          i -= 1;
        }
        continue;
      }

      // MODE_STRUCT
      if (this.expect === EXPECT_LINE_END) {
        if (b === 0x0a) {
          this.expect = EXPECT_LINE_START;
          continue;
        }
        if (b === 0x20 || b === 0x09 || b === 0x0d) {
          continue;
        }
        this.malformed = true;
        return;
      }
      if (isJsonWhitespace(b)) continue;

      switch (this.expect) {
        case EXPECT_OBJ_KEY_OR_END:
          if (b === 0x7d) {
            this.depth -= 1;
            this.afterValue();
          } else if (b === 0x22) {
            this.startString(CAPTURE_KEY);
          } else {
            this.malformed = true;
            return;
          }
          break;
        case EXPECT_OBJ_KEY:
          if (b === 0x22) {
            this.startString(CAPTURE_KEY);
          } else {
            this.malformed = true;
            return;
          }
          break;
        case EXPECT_OBJ_COLON:
          if (b === 0x3a) {
            this.expect = EXPECT_VALUE;
          } else {
            this.malformed = true;
            return;
          }
          break;
        case EXPECT_OBJ_COMMA_OR_END:
          if (b === 0x2c) {
            this.expect = EXPECT_OBJ_KEY;
          } else if (b === 0x7d) {
            this.depth -= 1;
            this.afterValue();
          } else {
            this.malformed = true;
            return;
          }
          break;
        case EXPECT_ARR_COMMA_OR_END:
          if (b === 0x2c) {
            this.expect = EXPECT_VALUE;
          } else if (b === 0x5d) {
            this.depth -= 1;
            this.afterValue();
          } else {
            this.malformed = true;
            return;
          }
          break;
        case EXPECT_ARR_VAL_OR_END:
        case EXPECT_LINE_START:
        case EXPECT_VALUE: {
          if (this.expect === EXPECT_ARR_VAL_OR_END && b === 0x5d) {
            this.depth -= 1;
            this.afterValue();
            break;
          }
          const wantTargetValue = this.keyMatchedTarget;
          this.keyMatchedTarget = false;
          if (b === 0x7b) {
            if (this.depth >= MAX_SCAN_JSON_DEPTH) {
              this.malformed = true;
              return;
            }
            this.stack[this.depth] = CONTAINER_OBJ;
            this.depth += 1;
            this.expect = EXPECT_OBJ_KEY_OR_END;
          } else if (b === 0x5b) {
            if (this.depth >= MAX_SCAN_JSON_DEPTH) {
              this.malformed = true;
              return;
            }
            this.stack[this.depth] = CONTAINER_ARR;
            this.depth += 1;
            this.expect = EXPECT_ARR_VAL_OR_END;
          } else if (b === 0x22) {
            this.startString(wantTargetValue ? CAPTURE_VALUE : CAPTURE_NONE);
          } else if (b === 0x74) {
            this.startLiteral(TRUE_LITERAL_BYTES);
          } else if (b === 0x66) {
            this.startLiteral(FALSE_LITERAL_BYTES);
          } else if (b === 0x6e) {
            this.startLiteral(NULL_LITERAL_BYTES);
          } else if (b === 0x2d || (b >= 0x30 && b <= 0x39)) {
            this.startNumber(b);
          } else {
            this.malformed = true;
            return;
          }
          break;
        }
        default:
          this.malformed = true;
          return;
      }
    }
  }

  finish(): JsonlProtectedScanResult {
    if (!this.hasProtectedMarker && !this.malformed) {
      if (this.utf8Remaining !== 0) {
        this.malformed = true;
      } else if (this.mode === MODE_NUMBER) {
        if (
          this.numState === NUM_ZERO
          || this.numState === NUM_INT
          || this.numState === NUM_FRAC
          || this.numState === NUM_EXP
        ) {
          this.mode = MODE_STRUCT;
          this.afterValue();
        } else {
          this.malformed = true;
        }
      } else if (this.mode !== MODE_STRUCT) {
        this.malformed = true;
      }
      if (!this.malformed && (this.depth !== 0 || (this.expect !== EXPECT_LINE_START && this.expect !== EXPECT_LINE_END))) {
        this.malformed = true;
      }
    }
    return { hasProtectedMarker: this.hasProtectedMarker, malformed: this.malformed };
  }
}

/**
 * Convenience wrapper around `TurnRedactedJsonlScanner` returning whether the provided JSONL buffer
 * contains a `"type"` or `"kind"` property whose decoded string value equals `"turn_redacted"`.
 */
export function hasTurnRedactedTypeMarker(buf: Buffer): boolean {
  const scanner = new TurnRedactedJsonlScanner();
  scanner.feed(buf);
  return scanner.finish().hasProtectedMarker;
}

function readOptionalEvents(filePath: string): {
  events: Array<Record<string, unknown>>;
  hasProtectedMarker: boolean;
  unreadable: boolean;
} {
  const flags =
    constants.O_RDONLY
    | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW)
    | (constants.O_NONBLOCK ?? 0);
  let fd: number | undefined;
  try {
    fd = openSync(filePath, flags);
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return { events: [], hasProtectedMarker: false, unreadable: true };
    }
    const events: Array<Record<string, unknown>> = [];
    let hasProtectedMarker = false;
    let unreadable = false;
    let collecting = true;
    let pendingChunks: Buffer[] = [];
    let pendingBytes = 0;
    let displayBytesProcessed = 0;
    const scanner = new TurnRedactedJsonlScanner();
    const scratch = Buffer.allocUnsafe(EVENTS_SCAN_CHUNK_BYTES);

    const stopCollecting = (): void => {
      collecting = false;
      pendingChunks = [];
      pendingBytes = 0;
    };

    const processDisplayLine = (lineBuf: Buffer): void => {
      const trimmed = lineBuf.toString('utf8').trim();
      if (!trimmed) return;
      try {
        const parsed = safeJsonParse(trimmed);
        if (isPlainRecord(parsed)) {
          if (parsed.type === 'turn_redacted' || parsed.kind === 'turn_redacted') {
            hasProtectedMarker = true;
          }
          events.push(parsed);
        }
      } catch (err) {
        if (err instanceof SecurityError && err.code === 'forbidden_json_key') {
          unreadable = true;
        }
        // Structural invalidity is tracked authoritatively by `scanner` across the full stream
        // (including lines > 64 depth up to 128 and multi-line objects with RFC 8259 whitespace).
      }
    };

    while (true) {
      const n = readSync(fd, scratch, 0, EVENTS_SCAN_CHUNK_BYTES, null);
      if (n === 0) break;
      const chunk = scratch.subarray(0, n);
      // Stream every byte through the cross-chunk finite-state scanner from byte 0 so lines
      // exceeding display limits, duplicate keys, split \uXXXX escapes, and malformed JSONL are never missed.
      scanner.feed(chunk);
      if (scanner.hasProtectedMarker) {
        hasProtectedMarker = true;
        stopCollecting();
        break;
      }
      if (scanner.malformed) {
        unreadable = true;
        stopCollecting();
        break;
      }
      if (!collecting) continue;

      let pos = 0;
      while (pos < chunk.length && collecting) {
        const nlIdx = chunk.indexOf(0x0a, pos);
        if (nlIdx === -1) {
          const tail = chunk.subarray(pos);
          if (displayBytesProcessed + pendingBytes + tail.length > MAX_EVENTS_BYTES) {
            stopCollecting();
            break;
          }
          pendingChunks.push(Buffer.from(tail));
          pendingBytes += tail.length;
          pos = chunk.length;
        } else {
          const part = chunk.subarray(pos, nlIdx);
          const lineTotalLen = pendingBytes + part.length;
          if (displayBytesProcessed + lineTotalLen > MAX_EVENTS_BYTES) {
            stopCollecting();
            break;
          }
          const lineBuf = pendingChunks.length === 0
            ? part
            : Buffer.concat([...pendingChunks, part], lineTotalLen);
          pendingChunks = [];
          pendingBytes = 0;
          displayBytesProcessed += lineTotalLen + 1;
          pos = nlIdx + 1;
          processDisplayLine(lineBuf);
          if (hasProtectedMarker || unreadable) {
            stopCollecting();
            break;
          }
          if (events.length >= MAX_EVENTS_KEPT || displayBytesProcessed >= MAX_EVENTS_BYTES) {
            stopCollecting();
            break;
          }
        }
      }
      if (hasProtectedMarker || unreadable) break;
    }

    if (collecting && !hasProtectedMarker && !unreadable && pendingChunks.length > 0 && events.length < MAX_EVENTS_KEPT) {
      const lineBuf = pendingChunks.length === 1
        ? pendingChunks[0]!
        : Buffer.concat(pendingChunks, pendingBytes);
      processDisplayLine(lineBuf);
    }

    const scanResult = scanner.finish();
    if (scanResult.hasProtectedMarker) hasProtectedMarker = true;
    if (scanResult.malformed) unreadable = true;

    return { events, hasProtectedMarker, unreadable };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { events: [], hasProtectedMarker: false, unreadable: false };
    }
    return { events: [], hasProtectedMarker: false, unreadable: true };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function unwrapTraceEnvelope(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object') return null;
  if (Array.isArray(raw)) return { signals: raw };
  const rec = raw as Record<string, unknown>;
  if (rec.schemaVersion === 1 && 'value' in rec && rec.value !== undefined) {
    if (Array.isArray(rec.value)) return { signals: rec.value, at: rec.at };
    if (isPlainRecord(rec.value)) return { ...rec.value };
  }
  return { ...rec };
}

function deriveScope(raw: unknown): 'chat' | 'thread' | 'p2p' {
  if (raw === 'thread' || raw === 'topic') return 'thread';
  if (raw === 'p2p' || raw === 'private' || raw === 'dm') return 'p2p';
  return 'chat';
}

function deriveMode(meta: Record<string, unknown>): TraceMode {
  if (meta.mode === 'general' || meta.traceMode === 'general') return 'general';
  if (meta.mode === 'oncall' || meta.traceMode === 'oncall') return 'oncall';
  return 'unknown';
}

function extractLoadedSkills(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const names: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    let name = '';
    if (typeof item === 'string') name = item.trim();
    else if (isPlainRecord(item) && typeof item.name === 'string') name = item.name.trim();
    if (name && !seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  }
  return names;
}

function computeTraceMetrics(
  meta: Record<string, unknown>,
  events: readonly Record<string, unknown>[],
): ExportedTraceRecord['metrics'] {
  let toolCallCount = 0;
  let errorCount = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let hasTokens = false;

  for (const ev of events) {
    const type = String(ev.type ?? ev.kind ?? '').toLowerCase();
    const status = String(ev.status ?? ev.outcome ?? '').toLowerCase();
    if (type.includes('tool') || ev.toolName || ev.tool || ev.tool_name) {
      toolCallCount += 1;
    }
    if (Array.isArray(ev.toolCalls)) {
      toolCallCount += ev.toolCalls.length;
    }
    if (typeof ev.toolCallCount === 'number' && Number.isFinite(ev.toolCallCount)) {
      toolCallCount += Math.max(0, Math.floor(ev.toolCallCount));
    }
    if (
      status === 'failed'
      || status === 'error'
      || type.includes('error')
      || ev.isError === true
      || (typeof ev.error === 'string' && ev.error.length > 0)
    ) {
      errorCount += 1;
    }
    const usage = isPlainRecord(ev.usage) ? ev.usage : ev;
    if (typeof usage.inputTokens === 'number' && Number.isFinite(usage.inputTokens)) {
      inputTokens += Math.max(0, Math.floor(usage.inputTokens));
      hasTokens = true;
    }
    if (typeof usage.outputTokens === 'number' && Number.isFinite(usage.outputTokens)) {
      outputTokens += Math.max(0, Math.floor(usage.outputTokens));
      hasTokens = true;
    }
  }

  let durationMs: number | undefined;
  const created = typeof meta.createdAt === 'string' ? Date.parse(meta.createdAt) : NaN;
  const endStr = typeof meta.closedAt === 'string' ? meta.closedAt : typeof meta.updatedAt === 'string' ? meta.updatedAt : '';
  const ended = Date.parse(endStr);
  if (Number.isFinite(created) && Number.isFinite(ended) && ended >= created) {
    durationMs = ended - created;
  }

  return {
    toolCallCount,
    errorCount,
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(hasTokens ? { inputTokens, outputTokens } : {}),
  };
}

function makeSafeTraceId(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]/g, '_').replace(/\.+/g, '.').replace(/^\.+/, '');
  if (cleaned.length >= 1 && cleaned.length <= 120 && !cleaned.includes('..')) {
    return cleaned;
  }
  return `tr-${sha256Hex(raw).slice(0, 16)}`;
}

function readRawTraceDirectory(dirAbs: string): {
  record: ExportedTraceRecord;
  mtimeMs: number;
  size: number;
  rawHostPaths: string[];
} | null {
  const metaPath = join(dirAbs, 'meta.json');
  const metaStat = tryLstat(metaPath);
  if (!metaStat || metaStat.isSymbolicLink() || !metaStat.isFile()) return null;

  const rawMeta = readOptionalJson(metaPath, MAX_META_BYTES);
  if (!isPlainRecord(rawMeta)) return null;

  const originPath = join(dirAbs, 'origin.json');
  const summaryPath = join(dirAbs, 'summary.json');
  const eventsPath = join(dirAbs, 'events.jsonl');

  const origin = unwrapTraceEnvelope(readOptionalJson(originPath, MAX_REPORT_BYTES));
  const summary = unwrapTraceEnvelope(readOptionalJson(summaryPath, MAX_REPORT_BYTES));
  const eventsResult = readOptionalEvents(eventsPath);
  const events = eventsResult.events;
  const metaCopy: Record<string, unknown> = { ...rawMeta };
  if (eventsResult.hasProtectedMarker) {
    metaCopy.protected = true;
    if (!metaCopy.protectedGap) metaCopy.protectedGap = 'turn_redacted_detected';
  }
  if (eventsResult.unreadable) {
    metaCopy.protected = true;
    metaCopy.unverifiable = true;
    metaCopy.eventsUnverifiable = true;
  }

  const sessionId = typeof rawMeta.sessionId === 'string' && rawMeta.sessionId.trim()
    ? rawMeta.sessionId.trim()
    : basename(dirAbs);
  const traceId = makeSafeTraceId(sessionId);
  const fallbackIso = new Date(metaStat.mtimeMs).toISOString();
  const createdAt = normalizeIsoTimestamp(rawMeta.createdAt) ?? fallbackIso;
  const updatedAt = normalizeIsoTimestamp(rawMeta.updatedAt) ?? createdAt;
  const closedAt = rawMeta.closedAt === null || rawMeta.closedAt === undefined
    ? null
    : (normalizeIsoTimestamp(rawMeta.closedAt) ?? null);

  let maxMtime = metaStat.mtimeMs;
  let totalSize = metaStat.size;
  for (const p of [originPath, summaryPath, eventsPath]) {
    const st = tryLstat(p);
    if (st && st.isFile() && !st.isSymbolicLink()) {
      if (st.mtimeMs > maxMtime) maxMtime = st.mtimeMs;
      totalSize += st.size;
    }
  }

  const rawHostPaths: string[] = [dirAbs];
  if (typeof rawMeta.workingDir === 'string' && rawMeta.workingDir) rawHostPaths.push(rawMeta.workingDir);
  if (typeof rawMeta.transcriptPath === 'string' && rawMeta.transcriptPath) rawHostPaths.push(rawMeta.transcriptPath);

  const record: ExportedTraceRecord = {
    traceId,
    sessionId,
    mode: deriveMode(rawMeta),
    scope: deriveScope(rawMeta.scope),
    status: typeof rawMeta.status === 'string' ? rawMeta.status : 'unknown',
    ...(typeof rawMeta.cliId === 'string' ? { cliId: rawMeta.cliId } : {}),
    chatRef: typeof rawMeta.chatId === 'string' ? rawMeta.chatId : 'unknown',
    ...(typeof rawMeta.chatName === 'string' ? { chatLabel: rawMeta.chatName } : {}),
    contributor: typeof rawMeta.contributor === 'string' ? rawMeta.contributor : 'local',
    createdAt,
    updatedAt,
    closedAt,
    turnCount: typeof rawMeta.turnCount === 'number' && Number.isFinite(rawMeta.turnCount)
      ? Math.max(0, Math.floor(rawMeta.turnCount))
      : 0,
    loadedSkills: extractLoadedSkills(rawMeta.loadedSkills),
    meta: metaCopy,
    origin,
    summary,
    events,
    metrics: computeTraceMetrics(rawMeta, events),
  };

  return { record, mtimeMs: maxMtime, size: totalSize, rawHostPaths };
}

const MAX_COLLECTED_IDENTITY_NAMES = 512;

const GENERIC_NON_PERSON_NAMES = new Set([
  'bot', 'user', 'chat', 'admin', 'system', 'test', 'unknown', 'local', 'anonymous',
  'assistant', 'tool', 'null', 'none', 'oncall', 'general', 'team', 'default',
  'error', 'info', 'warn', 'debug', 'true', 'false', 'codex', 'claude', 'gemini',
  'botmux', 'member', 'owner', 'sender', 'author', 'group', 'thread', 'channel',
]);

function containsRawImId(text: string): boolean {
  const re = new RegExp(RAW_IM_ID_RE.source, RAW_IM_ID_RE.flags);
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (!SAFE_CODE_IM_IDENTIFIERS.has(m[0]!.toLowerCase())) return true;
  }
  return false;
}

function collectIdentityNamesForTrace(record: ExportedTraceRecord): Array<{ raw: string; replacement: string }> {
  const excluded = new Set<string>(GENERIC_NON_PERSON_NAMES);
  for (const skill of record.loadedSkills) {
    excluded.add(skill.toLowerCase());
  }
  if (record.contributor) {
    excluded.add(record.contributor.toLowerCase());
  }
  if (typeof record.meta.contributor === 'string') {
    excluded.add(record.meta.contributor.toLowerCase());
  }
  for (const ev of record.events) {
    const tool = ev.toolName ?? ev.tool ?? ev.tool_name;
    if (typeof tool === 'string' && tool.trim()) excluded.add(tool.trim().toLowerCase());
  }

  const found = new Set<string>();
  const addCandidate = (val: unknown) => {
    if (typeof val !== 'string') return;
    const trimmed = val.trim();
    if (trimmed.length < 2 || trimmed.length > 80) return;
    if (excluded.has(trimmed.toLowerCase())) return;
    if (/^[a-z0-9._/-]+$/i.test(trimmed) && !trimmed.includes(' ') && trimmed.length < 4) return;
    if (found.has(trimmed)) return;
    if (found.size >= MAX_COLLECTED_IDENTITY_NAMES) {
      throw new SecurityError(
        'identity_name_limit',
        'Trace has too many distinct identity names for complete redaction; refusing partial redaction',
        400,
      );
    }
    found.add(trimmed);
  };

  if (typeof record.meta.chatName === 'string') {
    addCandidate(record.meta.chatName);
  }

  const walk = (val: unknown, parentKey: string, depth: number, jsonDepth: number) => {
    if (depth > 32) return;
    if (typeof val === 'string') {
      if (jsonDepth < 4 && val.length >= 2 && val.length <= 16_384) {
        const trimmed = val.trim();
        if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
          try {
            const parsed = safeJsonParse<unknown>(trimmed);
            walk(parsed, '', depth + 1, jsonDepth + 1);
          } catch {
            // ignore non-JSON strings
          }
        }
      }
      return;
    }
    if (Array.isArray(val)) {
      for (const item of val) walk(item, parentKey, depth + 1, jsonDepth);
      return;
    }
    if (isPlainRecord(val)) {
      for (const [k, v] of Object.entries(val)) {
        const lk = k.toLowerCase();
        if (IDENTITY_NAME_KEYS.has(lk) || (lk === 'name' && PERSON_CONTAINER_KEYS.has(parentKey))) {
          addCandidate(v);
        } else {
          walk(v, lk, depth + 1, jsonDepth);
        }
      }
    }
  };

  walk(record.meta, '', 0, 0);
  walk(record.origin, '', 0, 0);
  walk(record.summary, '', 0, 0);
  walk(record.events, '', 0, 0);

  return [...found]
    .sort((a, b) => b.length - a.length)
    .map((raw) => ({ raw, replacement: '[REDACTED_NAME]' }));
}

function sanitizeSafeChatLabel(
  rawLabel: string | undefined,
  scrubOpts: ScrubOptions,
): string | undefined {
  if (typeof rawLabel !== 'string' || !rawLabel.trim()) return undefined;
  const trimmed = rawLabel.trim();
  if (containsRawImId(trimmed)) return undefined;
  const scrubbed = scrubText(trimmed, scrubOpts);
  if (
    scrubbed !== trimmed
    || scrubbed.includes('<redacted')
    || scrubbed.includes('[REDACTED')
    || scrubbed.includes('<host_path>')
    || scrubbed.includes('<workspace>')
  ) {
    return undefined;
  }
  const clean = sanitizeSingleLine(scrubbed, 120);
  return clean || undefined;
}

export function redactTraceRecord(
  record: ExportedTraceRecord,
  opts: { salt: string; keepNames?: boolean; keepSafeChatLabel?: boolean; extraHostPaths?: readonly string[] },
): ExportedTraceRecord {
  const identityNames = opts.keepNames ? [] : collectIdentityNamesForTrace(record);
  const scrubOpts: ScrubOptions = {
    salt: opts.salt,
    redactImIds: true,
    stripHostPaths: true,
    extraHostPaths: opts.extraHostPaths,
    redactIdentityFields: !opts.keepNames,
    redactNestedJson: true,
    keepNames: opts.keepNames === true,
    identityNames,
  };
  const scalarScrubOpts: ScrubOptions = {
    salt: opts.salt,
    redactImIds: true,
    stripHostPaths: true,
    extraHostPaths: opts.extraHostPaths,
  };

  const redactIdField = (raw: string): string => {
    const trimmed = raw.trim();
    if (RAW_IM_ID_EXACT_RE.test(trimmed)) {
      return pseudonymizeImId(trimmed, opts.salt);
    }
    return scrubText(raw, scalarScrubOpts);
  };

  const scrubbedMeta = scrubValue(record.meta, scrubOpts) as Record<string, unknown>;
  if (!opts.keepNames && 'chatName' in scrubbedMeta) {
    delete scrubbedMeta.chatName;
  }
  if ('transcriptPath' in scrubbedMeta && typeof scrubbedMeta.transcriptPath === 'string') {
    scrubbedMeta.transcriptPath = '<workspace>';
  }
  if ('workingDir' in scrubbedMeta && typeof scrubbedMeta.workingDir === 'string') {
    scrubbedMeta.workingDir = '<workspace>';
  }

  const safeChatLabel = opts.keepNames && record.chatLabel
    ? sanitizeSingleLine(scrubText(record.chatLabel, scalarScrubOpts), 120)
    : opts.keepSafeChatLabel
      ? sanitizeSafeChatLabel(record.chatLabel, { ...scalarScrubOpts, identityNames, keepNames: false })
      : undefined;

  const cleanStatus = sanitizeSingleLine(scrubText(record.status, scalarScrubOpts), 32) || 'unknown';
  const cleanCliId = record.cliId ? sanitizeSingleLine(scrubText(record.cliId, scalarScrubOpts), 64) : undefined;
  const cleanContributor = record.contributor ? sanitizeSingleLine(scrubText(record.contributor, scalarScrubOpts), 64) : undefined;

  const fallbackIso = new Date().toISOString();
  const cleanCreatedAt = normalizeIsoTimestamp(record.createdAt) ?? fallbackIso;
  const cleanUpdatedAt = normalizeIsoTimestamp(record.updatedAt) ?? fallbackIso;
  const cleanClosedAt = record.closedAt === undefined
    ? undefined
    : record.closedAt === null
      ? null
      : (normalizeIsoTimestamp(record.closedAt) ?? null);

  return {
    traceId: redactIdField(record.traceId),
    sessionId: redactIdField(record.sessionId),
    mode: record.mode,
    scope: record.scope,
    status: cleanStatus,
    ...(cleanCliId ? { cliId: cleanCliId } : {}),
    chatRef: redactIdField(record.chatRef),
    ...(safeChatLabel ? { chatLabel: safeChatLabel } : {}),
    ...(cleanContributor ? { contributor: cleanContributor } : {}),
    createdAt: cleanCreatedAt,
    updatedAt: cleanUpdatedAt,
    ...(cleanClosedAt !== undefined ? { closedAt: cleanClosedAt } : {}),
    turnCount: record.turnCount,
    loadedSkills: record.loadedSkills.map((s) => sanitizeSingleLine(scrubText(s, scalarScrubOpts), 120)),
    meta: scrubbedMeta,
    origin: record.origin ? (scrubValue(record.origin, scrubOpts) as Record<string, unknown>) : null,
    summary: record.summary ? (scrubValue(record.summary, scrubOpts) as Record<string, unknown>) : null,
    events: record.events
      .slice(0, MAX_EVENTS_KEPT)
      .map((ev) => scrubValue(ev, scrubOpts) as Record<string, unknown>),
    metrics: { ...record.metrics },
  };
}

function redactTraceRecordForRead(
  record: ExportedTraceRecord,
  opts: Parameters<typeof redactTraceRecord>[1],
  failOnRedactionError: boolean,
): ExportedTraceRecord | null {
  try {
    return redactTraceRecord(record, opts);
  } catch (error) {
    if (failOnRedactionError || !(error instanceof SecurityError)) throw error;
    return null;
  }
}

function discoverRawTraceDirs(traceDirs: readonly string[]): string[] {
  const discovered: string[] = [];
  const seen = new Set<string>();

  for (const rootRaw of traceDirs) {
    const absRoot = resolve(rootRaw);
    const rootStat = tryLstat(absRoot);
    if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) continue;
    let canonicalRoot: string;
    try {
      canonicalRoot = realpathSync(absRoot);
    } catch {
      continue;
    }

    let entries;
    try {
      entries = readdirSync(canonicalRoot, { withFileTypes: true }).sort((a, b) => compareAscii(a.name, b.name));
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory() || entry.name.startsWith('.')) continue;
      const childAbs = join(canonicalRoot, entry.name);
      let realChild: string;
      try {
        realChild = realpathSync(childAbs);
        if (!isPathInsideRoot(realChild, canonicalRoot)) continue;
      } catch {
        continue;
      }

      if (DATE_DIR_RE.test(entry.name)) {
        let dayEntries;
        try {
          dayEntries = readdirSync(realChild, { withFileTypes: true }).sort((a, b) => compareAscii(a.name, b.name));
        } catch {
          continue;
        }
        for (const sub of dayEntries) {
          if (sub.isSymbolicLink() || !sub.isDirectory() || sub.name.startsWith('.')) continue;
          const subAbs = join(realChild, sub.name);
          try {
            const realSub = realpathSync(subAbs);
            if (!isPathInsideRoot(realSub, canonicalRoot)) continue;
            if (!seen.has(realSub)) {
              seen.add(realSub);
              discovered.push(realSub);
            }
          } catch {
            continue;
          }
        }
      } else if (tryLstat(join(realChild, 'meta.json'))?.isFile()) {
        if (!seen.has(realChild)) {
          seen.add(realChild);
          discovered.push(realChild);
        }
      }
    }
  }

  return discovered;
}

function readHubTraces(hubDir: string): Array<{ key: string; record: ExportedTraceRecord; mtimeMs: number; size: number }> {
  const recordsDir = join(resolve(hubDir), 'records');
  const st = tryLstat(recordsDir);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return [];
  let canonical: string;
  try {
    canonical = realpathSync(recordsDir);
  } catch {
    return [];
  }
  const out: Array<{ key: string; record: ExportedTraceRecord; mtimeMs: number; size: number }> = [];
  let entries;
  try {
    entries = readdirSync(canonical, { withFileTypes: true }).sort((a, b) => compareAscii(a.name, b.name));
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('.')) continue;
    const abs = join(canonical, entry.name);
    const fstat = tryLstat(abs);
    if (!fstat || fstat.isSymbolicLink() || !fstat.isFile()) continue;
    try {
      const parsed = safeJsonParse<unknown>(readBoundedFileNoFollow(abs, MAX_HUB_RECORD_BYTES).toString('utf8'));
      if (!isPlainRecord(parsed) || typeof parsed.traceId !== 'string') continue;
      const record = normalizeImportedRecord(parsed, typeof parsed.contributor === 'string' ? parsed.contributor : 'imported');
      // Normalize keeps only the display event window; classify the complete
      // persisted record first so a late marker cannot disappear before checks.
      if (isProtectedTraceRecord(parsed)) {
        record.meta.protected = true;
        if (!record.meta.protectedGap) record.meta.protectedGap = 'hub_record_protected';
      }
      out.push({
        key: `hub:${entry.name}`,
        record,
        mtimeMs: fstat.mtimeMs,
        size: fstat.size,
      });
    } catch {
      continue;
    }
  }
  return out;
}

function normalizeImportedRecord(raw: Record<string, unknown>, defaultContributor: string): ExportedTraceRecord {
  const traceId = validateSafeFilenameId(raw.traceId, 'trace_id');
  const sessionId = typeof raw.sessionId === 'string' && raw.sessionId.trim() ? raw.sessionId.trim() : traceId;
  const nowIso = new Date().toISOString();
  const metricsRaw = isPlainRecord(raw.metrics) ? raw.metrics : {};
  const metaRec: Record<string, unknown> = isPlainRecord(raw.meta) ? { ...raw.meta } : {};
  for (const flagKey of ['protectedResults', 'protected', 'restricted', 'unverifiable', 'eventsUnverifiable', 'protectedGap'] as const) {
    if (raw[flagKey] !== undefined && metaRec[flagKey] === undefined) {
      metaRec[flagKey] = raw[flagKey];
    }
  }
  const ownContributor =
    (typeof metaRec.contributor === 'string' && metaRec.contributor.trim() ? metaRec.contributor.trim() : undefined)
    ?? (typeof raw.contributor === 'string' && raw.contributor.trim() ? raw.contributor.trim() : undefined);
  const resolvedContributor = sanitizeSingleLine(ownContributor || defaultContributor, 64) || 'imported';
  const mode: TraceMode = raw.mode === 'general' ? 'general' : raw.mode === 'oncall' ? 'oncall' : 'unknown';
  return {
    traceId,
    sessionId,
    mode,
    scope: deriveScope(raw.scope),
    status: typeof raw.status === 'string' ? raw.status : 'unknown',
    ...(typeof raw.cliId === 'string' ? { cliId: raw.cliId } : {}),
    chatRef: typeof raw.chatRef === 'string' ? raw.chatRef : 'unknown',
    ...(typeof raw.chatLabel === 'string' && raw.chatLabel.trim() ? { chatLabel: raw.chatLabel.trim() } : {}),
    contributor: resolvedContributor,
    createdAt: normalizeIsoTimestamp(raw.createdAt) ?? nowIso,
    updatedAt: normalizeIsoTimestamp(raw.updatedAt) ?? nowIso,
    closedAt: raw.closedAt === null || raw.closedAt === undefined ? null : (normalizeIsoTimestamp(raw.closedAt) ?? null),
    turnCount: typeof raw.turnCount === 'number' && Number.isFinite(raw.turnCount) ? Math.max(0, Math.floor(raw.turnCount)) : 0,
    loadedSkills: extractLoadedSkills(raw.loadedSkills),
    meta: metaRec,
    origin: isPlainRecord(raw.origin) ? raw.origin : null,
    summary: isPlainRecord(raw.summary) ? raw.summary : null,
    events: Array.isArray(raw.events) ? raw.events.filter(isPlainRecord).slice(0, MAX_EVENTS_KEPT) : [],
    metrics: {
      toolCallCount: typeof metricsRaw.toolCallCount === 'number' && Number.isFinite(metricsRaw.toolCallCount) ? Math.max(0, Math.floor(metricsRaw.toolCallCount)) : 0,
      errorCount: typeof metricsRaw.errorCount === 'number' && Number.isFinite(metricsRaw.errorCount) ? Math.max(0, Math.floor(metricsRaw.errorCount)) : 0,
      ...(typeof metricsRaw.durationMs === 'number' && Number.isFinite(metricsRaw.durationMs) ? { durationMs: Math.max(0, Math.floor(metricsRaw.durationMs)) } : {}),
      ...(typeof metricsRaw.inputTokens === 'number' && Number.isFinite(metricsRaw.inputTokens) ? { inputTokens: Math.max(0, Math.floor(metricsRaw.inputTokens)) } : {}),
      ...(typeof metricsRaw.outputTokens === 'number' && Number.isFinite(metricsRaw.outputTokens) ? { outputTokens: Math.max(0, Math.floor(metricsRaw.outputTokens)) } : {}),
    },
  };
}

export function loadAllTraces(input: {
  traceDirs: readonly string[];
  traceHubDir: string;
  salt: string;
  redact?: boolean;
  keepNames?: boolean;
  includeProtected?: boolean;
  failOnRedactionError?: boolean;
}): ExportedTraceRecord[] {
  const byId = new Map<string, ExportedTraceRecord>();
  const shouldRedact = input.redact !== false;
  const includeProtected = input.includeProtected === true;

  for (const dirAbs of discoverRawTraceDirs(input.traceDirs)) {
    const read = readRawTraceDirectory(dirAbs);
    if (!read) continue;
    if (!includeProtected && isProtectedTraceRecord(read.record)) continue;
    const rec = shouldRedact
      ? redactTraceRecordForRead(
          read.record,
          { salt: input.salt, keepNames: input.keepNames, extraHostPaths: read.rawHostPaths },
          input.failOnRedactionError === true,
        )
      : read.record;
    if (!rec) continue;
    byId.set(rec.traceId, rec);
  }

  for (const item of readHubTraces(input.traceHubDir)) {
    if (!includeProtected && isProtectedTraceRecord(item.record)) continue;
    if (byId.has(item.record.traceId)) continue;
    const rec = shouldRedact
      ? redactTraceRecordForRead(item.record, {
          salt: input.salt,
          keepNames: input.keepNames,
          keepSafeChatLabel: input.keepNames !== false,
        }, input.failOnRedactionError === true)
      : item.record;
    if (!rec) continue;
    byId.set(rec.traceId, rec);
  }

  return [...byId.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function scanIncrementalTraces(input: {
  traceDirs: readonly string[];
  traceHubDir: string;
  cursor: TraceCursorMap;
  salt: string;
  allowedModes?: readonly TraceMode[];
}): {
  newTraces: ExportedTraceRecord[];
  nextCursor: TraceCursorMap;
  traceKeysById: Record<string, string>;
  scannedCount: number;
} {
  const nextCursor: TraceCursorMap = { ...input.cursor };
  const newTraces: ExportedTraceRecord[] = [];
  const traceKeysById: Record<string, string> = {};
  const seenIds = new Set<string>();
  // Isolate `unknown` mode by default unless explicitly opted into via `allowedModes`.
  const allowedModeSet: Set<TraceMode> = input.allowedModes && input.allowedModes.length > 0
    ? new Set(input.allowedModes)
    : new Set<TraceMode>(['oncall', 'general']);
  let scannedCount = 0;

  for (const dirAbs of discoverRawTraceDirs(input.traceDirs)) {
    const key = `raw:${sha256Hex(dirAbs).slice(0, 24)}`;
    const read = readRawTraceDirectory(dirAbs);
    if (!read) continue;
    if (isProtectedTraceRecord(read.record)) continue;
    if (!allowedModeSet.has(read.record.mode)) continue;
    const prev = input.cursor[key];
    if (prev && prev.mtimeMs === read.mtimeMs && prev.size === read.size && prev.updatedAt === read.record.updatedAt) {
      scannedCount += 1;
      continue;
    }
    const rec = redactTraceRecordForRead(read.record, {
      salt: input.salt,
      keepNames: false,
      extraHostPaths: read.rawHostPaths,
    }, false);
    if (!rec) continue;
    scannedCount += 1;
    if (!seenIds.has(rec.traceId)) {
      seenIds.add(rec.traceId);
      newTraces.push(rec);
      traceKeysById[rec.traceId] = key;
      nextCursor[key] = {
        mtimeMs: read.mtimeMs,
        size: read.size,
        updatedAt: read.record.updatedAt,
        traceId: rec.traceId,
      };
    }
  }

  for (const item of readHubTraces(input.traceHubDir)) {
    if (isProtectedTraceRecord(item.record)) continue;
    if (!allowedModeSet.has(item.record.mode)) continue;
    const prev = input.cursor[item.key];
    if (prev && prev.mtimeMs === item.mtimeMs && prev.size === item.size && prev.updatedAt === item.record.updatedAt) {
      scannedCount += 1;
      continue;
    }
    const rec = redactTraceRecordForRead(
      item.record,
      { salt: input.salt, keepNames: false, keepSafeChatLabel: true },
      false,
    );
    if (!rec) continue;
    scannedCount += 1;
    if (!seenIds.has(rec.traceId)) {
      seenIds.add(rec.traceId);
      newTraces.push(rec);
      traceKeysById[rec.traceId] = item.key;
      nextCursor[item.key] = {
        mtimeMs: item.mtimeMs,
        size: item.size,
        updatedAt: item.record.updatedAt,
        traceId: rec.traceId,
      };
    }
  }

  return { newTraces, nextCursor, traceKeysById, scannedCount };
}

function extractTextFromSignalList(list: readonly unknown[]): string | undefined {
  const candidates: Array<{ kind?: string; text: string }> = [];
  for (const item of list) {
    if (typeof item === 'string' && item.trim()) {
      candidates.push({ text: item.trim() });
    } else if (isPlainRecord(item)) {
      const text = item.text ?? item.content ?? item.message ?? item.signal;
      if (typeof text === 'string' && text.trim()) {
        candidates.push({
          kind: typeof item.kind === 'string' ? item.kind : undefined,
          text: text.trim(),
        });
      }
    }
  }
  const trigger = candidates.find((c) => c.kind === 'trigger');
  return (trigger ?? candidates[0])?.text;
}

function extractFirstUserEventText(events: readonly Record<string, unknown>[]): string | undefined {
  for (const ev of events) {
    const role = typeof ev.role === 'string' ? ev.role.toLowerCase() : '';
    const type = typeof ev.type === 'string' ? ev.type.toLowerCase() : typeof ev.kind === 'string' ? ev.kind.toLowerCase() : '';
    if (role === 'user' || type === 'user_message' || type === 'input') {
      const txt = ev.text ?? ev.content ?? ev.prompt ?? ev.message;
      if (typeof txt === 'string' && txt.trim()) return txt.trim();
    }
    const delta = isPlainRecord(ev.conversationDelta) ? ev.conversationDelta : undefined;
    const nested = Array.isArray(delta?.messages)
      ? delta.messages
      : Array.isArray(ev.messages)
        ? ev.messages
        : undefined;
    if (nested) {
      for (const msg of nested) {
        if (isPlainRecord(msg) && typeof msg.role === 'string' && msg.role.toLowerCase() === 'user') {
          const txt = msg.text ?? msg.content ?? msg.message;
          if (typeof txt === 'string' && txt.trim()) return txt.trim();
        }
      }
    }
  }
  return undefined;
}

export function deriveTraceTitle(trace: ExportedTraceRecord): string {
  const summary = trace.summary;
  if (summary) {
    const summaryValue = isPlainRecord(summary.value) ? summary.value : undefined;
    if (summaryValue) {
      for (const key of ['signal', 'title', 'problem', 'finding', 'conclusion']) {
        if (typeof summaryValue[key] === 'string' && summaryValue[key]!.trim()) {
          return sanitizeSingleLine(summaryValue[key], 120);
        }
      }
    }
    for (const key of ['signal', 'title', 'problem', 'finding', 'conclusion']) {
      if (typeof summary[key] === 'string' && summary[key]!.trim()) {
        return sanitizeSingleLine(summary[key], 120);
      }
    }
  }
  const origin = trace.origin;
  if (origin) {
    if (Array.isArray(origin.value)) {
      const fromVal = extractTextFromSignalList(origin.value);
      if (fromVal) return sanitizeSingleLine(fromVal, 120);
    }
    if (Array.isArray(origin.signals)) {
      const fromSig = extractTextFromSignalList(origin.signals);
      if (fromSig) return sanitizeSingleLine(fromSig, 120);
    }
    for (const key of ['text', 'signal', 'title', 'prompt']) {
      if (typeof origin[key] === 'string' && origin[key]!.trim()) {
        return sanitizeSingleLine(origin[key], 120);
      }
    }
  }
  if (typeof trace.chatLabel === 'string' && trace.chatLabel.trim()) {
    return sanitizeSingleLine(trace.chatLabel, 120);
  }
  const firstUser = extractFirstUserEventText(trace.events);
  if (firstUser) {
    return sanitizeSingleLine(firstUser, 120);
  }
  return `Trace ${trace.traceId}`;
}

export function toTraceListItem(trace: ExportedTraceRecord): TraceListItem {
  return {
    traceId: trace.traceId,
    sessionId: trace.sessionId,
    mode: trace.mode,
    scope: trace.scope,
    status: trace.status,
    ...(trace.cliId ? { cliId: trace.cliId } : {}),
    chatRef: trace.chatRef,
    ...(trace.chatLabel ? { chatLabel: trace.chatLabel } : {}),
    contributor: trace.contributor || 'local',
    title: deriveTraceTitle(trace),
    createdAt: trace.createdAt,
    updatedAt: trace.updatedAt,
    closedAt: trace.closedAt ?? null,
    turnCount: trace.turnCount,
    loadedSkills: [...trace.loadedSkills],
    hasSummary: Boolean(trace.summary && Object.keys(trace.summary).length > 0),
    metrics: { ...trace.metrics },
  };
}

export function filterTraces(
  traces: readonly ExportedTraceRecord[],
  query: {
    mode?: string;
    status?: string;
    skill?: string;
    contributor?: string;
    q?: string;
    since?: string;
  },
): ExportedTraceRecord[] {
  const sinceMs = query.since ? Date.parse(query.since) : NaN;
  const qLower = query.q?.trim().toLowerCase() ?? '';
  const skillLower = query.skill?.trim().toLowerCase() ?? '';
  const contributorLower = query.contributor?.trim().toLowerCase() ?? '';
  const modeFilter = query.mode && query.mode !== 'all' ? query.mode : '';
  const statusFilter = query.status && query.status !== 'all' ? query.status : '';

  return traces.filter((trace) => {
    if (modeFilter && trace.mode !== modeFilter) return false;
    if (statusFilter && trace.status !== statusFilter) return false;
    if (Number.isFinite(sinceMs)) {
      const updatedMs = Date.parse(trace.updatedAt);
      if (!Number.isFinite(updatedMs) || updatedMs < sinceMs) return false;
    }
    if (skillLower && !trace.loadedSkills.some((s) => s.toLowerCase().includes(skillLower))) {
      return false;
    }
    if (contributorLower && (trace.contributor || 'local').toLowerCase() !== contributorLower) {
      return false;
    }
    if (qLower) {
      const hay = [
        trace.traceId,
        deriveTraceTitle(trace),
        trace.loadedSkills.join(' '),
        trace.summary ? JSON.stringify(trace.summary) : '',
      ].join(' ').toLowerCase();
      if (!hay.includes(qLower)) return false;
    }
    return true;
  });
}

export function exportTraceBundle(input: {
  traceDirs: readonly string[];
  traceHubDir: string;
  mode?: string;
  since?: string;
  contributor?: string;
  redact?: boolean;
  keepNames?: boolean;
  salt?: string;
  now?: Date;
}): TraceBundleV1 {
  const redact = input.redact !== false;
  const exportSalt = input.salt ?? randomBytes(16).toString('hex');
  const all = loadAllTraces({
    traceDirs: input.traceDirs,
    traceHubDir: input.traceHubDir,
    salt: exportSalt,
    redact,
    keepNames: input.keepNames === true,
    failOnRedactionError: true,
  });
  const filtered = filterTraces(all, {
    mode: input.mode,
    since: input.since,
  });
  const contributorTag = sanitizeSingleLine(
    scrubText(input.contributor || 'anonymous', { salt: exportSalt, redactImIds: true, stripHostPaths: true }),
    64,
  ) || 'anonymous';
  const tagged = filtered
    .filter((t) => !isProtectedTraceRecord(t))
    .map((t) => ({
      ...t,
      contributor: input.contributor && (!t.contributor || t.contributor === 'local')
        ? contributorTag
        : (t.contributor || contributorTag),
    }));
  const exportedAt = (input.now ?? new Date()).toISOString();
  const sha256 = sha256Hex(canonicalJson(tagged));
  const envelopeBody = {
    schemaVersion: 1 as const,
    format: 'botmux-trace-bundle' as const,
    exportedAt,
    contributor: contributorTag,
    redacted: redact,
    traceCount: tagged.length,
    traces: tagged,
  };
  const envelopeSha256 = sha256Hex(canonicalJson(envelopeBody));
  return {
    ...envelopeBody,
    sha256,
    envelopeSha256,
  };
}

function makeHubIndexLine(rec: ExportedTraceRecord): string {
  return JSON.stringify({
    traceId: rec.traceId,
    mode: rec.mode,
    status: rec.status,
    contributor: rec.contributor,
    updatedAt: rec.updatedAt,
    turnCount: rec.turnCount,
    loadedSkills: rec.loadedSkills,
  });
}

function rebuildTraceHubIndexUnlocked(hubRoot: string): number {
  const records = readHubTraces(hubRoot);
  const lines = records.map((item) => makeHubIndexLine(item.record));
  const content = lines.length > 0 ? `${lines.join('\n')}\n` : '';
  atomicWriteFile(join(hubRoot, 'index.jsonl'), content, 0o600, hubRoot);
  return records.length;
}

export function rebuildTraceHubIndex(hubDir: string): number {
  const hubRoot = resolve(hubDir);
  mkdirSync(hubRoot, { recursive: true, mode: 0o700 });
  const release = acquireFileLock(join(hubRoot, '.hub.lock'), {
    waitMs: 10_000,
    staleMs: 60_000,
    corruptGraceMs: 10_000,
    trustedRoot: hubRoot,
  });
  try {
    return rebuildTraceHubIndexUnlocked(hubRoot);
  } finally {
    release();
  }
}

export interface TraceImportResult {
  imported: number;
  skipped: number;
  total: number;
  envelopeVerified: boolean;
  claimsUnauthenticated: true;
}

export function verifyAndImportTraceBundle(input: {
  bundle: unknown;
  hubDir: string;
  salt: string;
  verifyOnly?: boolean;
  requireRedacted?: boolean;
}): TraceImportResult {
  if (!isPlainRecord(input.bundle)) {
    throw new SecurityError('invalid_bundle', 'Trace bundle must be a JSON object', 400);
  }
  const b = input.bundle;
  if (b.schemaVersion !== 1 || b.format !== 'botmux-trace-bundle') {
    throw new SecurityError('invalid_bundle_format', 'Unsupported trace bundle schema or format', 400);
  }
  if (input.requireRedacted === true && b.redacted !== true) {
    throw new SecurityError('redaction_required', 'Trace bundle must have redacted=true when requireRedactedImport is enabled', 400);
  }
  if (!Array.isArray(b.traces)) {
    throw new SecurityError('invalid_bundle_traces', 'Trace bundle traces must be an array', 400);
  }
  if (typeof b.sha256 !== 'string' || !SHA256_RE.test(b.sha256)) {
    throw new SecurityError('invalid_bundle_sha256', 'Trace bundle sha256 must be 64 lowercase hex chars', 400);
  }
  if (b.traceCount !== undefined && b.traceCount !== b.traces.length) {
    throw new SecurityError('bundle_count_mismatch', 'Trace bundle traceCount does not match traces length', 400);
  }

  const expectedHash = sha256Hex(canonicalJson(b.traces));
  if (!timingSafeTokenEqual(expectedHash, b.sha256)) {
    throw new SecurityError('bundle_sha256_mismatch', 'Trace bundle sha256 checksum verification failed', 400);
  }

  let envelopeVerified = false;
  if (b.envelopeSha256 !== undefined) {
    if (typeof b.envelopeSha256 !== 'string' || !SHA256_RE.test(b.envelopeSha256)) {
      throw new SecurityError('invalid_bundle_envelope_sha256', 'Trace bundle envelopeSha256 must be 64 lowercase hex chars', 400);
    }
    const envelopeObj: Record<string, unknown> = { ...b };
    delete envelopeObj.sha256;
    delete envelopeObj.envelopeSha256;
    const expectedEnvelope = sha256Hex(canonicalJson(envelopeObj));
    if (!timingSafeTokenEqual(expectedEnvelope, b.envelopeSha256)) {
      throw new SecurityError('bundle_envelope_sha256_mismatch', 'Trace bundle envelopeSha256 verification failed', 400);
    }
    envelopeVerified = true;
  }

  const contributor = typeof b.contributor === 'string' && b.contributor.trim()
    ? sanitizeSingleLine(scrubText(b.contributor, { salt: input.salt, redactImIds: true, stripHostPaths: true }), 64)
    : 'imported';

  const normalized: Array<{ rec: ExportedTraceRecord; serialized: string }> = [];
  const seenInBundle = new Set<string>();
  let skipped = 0;
  for (const item of b.traces) {
    if (!isPlainRecord(item)) {
      throw new SecurityError('invalid_trace_record', 'Each trace entry must be an object', 400);
    }
    const rec = normalizeImportedRecord(item, contributor);
    if (seenInBundle.has(rec.traceId)) {
      skipped += 1;
      continue;
    }
    seenInBundle.add(rec.traceId);
    if (isProtectedTraceRecord(item) || isProtectedTraceRecord(rec)) {
      skipped += 1;
      continue;
    }
    // Always scrub imported records as defense-in-depth while preserving safe readable chatLabel.
    const scrubbed = redactTraceRecord(rec, { salt: input.salt, keepNames: false, keepSafeChatLabel: true });
    validateSafeFilenameId(scrubbed.traceId, 'trace_id');
    const serialized = `${JSON.stringify(scrubbed, null, 2)}\n`;
    if (Buffer.byteLength(serialized, 'utf8') > MAX_HUB_RECORD_BYTES) {
      throw new SecurityError('trace_record_too_large', `Serialized trace record exceeds ${MAX_HUB_RECORD_BYTES} bytes`, 413);
    }
    normalized.push({ rec: scrubbed, serialized });
  }

  const hubRoot = resolve(input.hubDir);
  const recordsDir = join(hubRoot, 'records');
  const indexPath = join(hubRoot, 'index.jsonl');

  const runImport = (): TraceImportResult => {
    if (!input.verifyOnly) {
      ensureSafeSubdir(hubRoot, ['records'], 0o700);
    }

    const indexedIds = new Set<string>();
    let indexNeedsRebuild = false;
    if (!input.verifyOnly) {
      const idxStat = tryLstat(indexPath);
      if (idxStat) {
        const rawIdx = readBoundedFileNoFollow(indexPath, 32 * 1024 * 1024).toString('utf8');
        for (const line of rawIdx.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const parsed = safeJsonParse<unknown>(trimmed);
            if (!isPlainRecord(parsed) || typeof parsed.traceId !== 'string') {
              indexNeedsRebuild = true;
              continue;
            }
            if (indexedIds.has(parsed.traceId)) {
              indexNeedsRebuild = true;
            } else {
              indexedIds.add(parsed.traceId);
            }
          } catch {
            indexNeedsRebuild = true;
          }
        }
      }
    }

    let imported = 0;
    for (const { rec, serialized } of normalized) {
      const safeId = validateSafeFilenameId(rec.traceId, 'trace_id');
      const targetPath = join(recordsDir, `${safeId}.json`);
      if (input.verifyOnly) {
        if (tryLstat(targetPath)) {
          skipped += 1;
        } else {
          imported += 1;
        }
        continue;
      }
      const created = writeFileExclusiveAtomic(targetPath, serialized, 0o600, hubRoot);
      if (!created) {
        skipped += 1;
        if (!indexedIds.has(rec.traceId)) {
          indexNeedsRebuild = true;
        }
        continue;
      }
      if (!indexNeedsRebuild && !indexedIds.has(rec.traceId)) {
        appendLineDurable(indexPath, makeHubIndexLine(rec), 0o600, hubRoot);
        indexedIds.add(rec.traceId);
      } else {
        indexNeedsRebuild = true;
      }
      imported += 1;
    }

    let hubTotal = 0;
    const recordsStat = tryLstat(recordsDir);
    if (recordsStat && !recordsStat.isSymbolicLink() && recordsStat.isDirectory()) {
      const entries = readdirSync(recordsDir, { withFileTypes: true }).filter(
        (e) => !e.isSymbolicLink() && e.isFile() && e.name.endsWith('.json') && !e.name.startsWith('.'),
      );
      hubTotal = entries.length;
      if (!input.verifyOnly && !indexNeedsRebuild) {
        if (indexedIds.size !== hubTotal) {
          indexNeedsRebuild = true;
        } else {
          for (const e of entries) {
            const id = e.name.slice(0, -5);
            if (!indexedIds.has(id)) {
              indexNeedsRebuild = true;
              break;
            }
          }
        }
      }
      if (!input.verifyOnly && indexNeedsRebuild) {
        hubTotal = rebuildTraceHubIndexUnlocked(hubRoot);
      }
    }

    return {
      imported,
      skipped,
      total: input.verifyOnly ? hubTotal + imported : hubTotal,
      envelopeVerified,
      claimsUnauthenticated: true,
    };
  };

  if (input.verifyOnly) {
    return runImport();
  }
  mkdirSync(hubRoot, { recursive: true, mode: 0o700 });
  const release = acquireFileLock(join(hubRoot, '.hub.lock'), {
    waitMs: 10_000,
    staleMs: 60_000,
    corruptGraceMs: 10_000,
    trustedRoot: hubRoot,
  });
  try {
    return runImport();
  } finally {
    release();
  }
}
