import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmdirSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parse as parseToml } from 'smol-toml';
import type { CliAdapter, McpGatewayInstallSpec } from '../../../adapters/cli/types.js';
import { atomicWriteFileAtSync, atomicWriteFileSync } from '../../../utils/atomic-write.js';
import { withFileLockSync } from '../../../utils/file-lock.js';
import { expandHomePath } from '../../../utils/working-dir.js';
import { readPluginRegistrySnapshot, readPluginRegistryStrictSnapshot, withPluginRegistryLockSync } from '../../../services/plugin-registry-store.js';
import { resolveBotmuxWrapperBinDir } from '../../botmux-wrapper.js';
import {
  QODER_DEFAULT_DIR_NAME,
  canonicalizeParentPreservingLeaf,
  resolveQoderHome,
} from '../../../services/qoder-paths.js';
import { readMaterializedPlugin } from '../materializer.js';
import {
  antigravityLegacyMcpConfigPathFor,
  ensureAntigravityMcpConfigSafe,
} from '../../../services/antigravity-mcp-config.js';
import { readGlobalConfig } from '../../../global-config.js';
import {
  MCP_GATEWAY_FORWARDED_ENV_KEYS,
  MCP_GATEWAY_INSTALL_ENTRY_ENV,
  MCP_GATEWAY_OWNER_ENV,
  MCP_GATEWAY_REQUIRED_ENV,
} from './environment.js';
import { effectiveMcpGatewayMaxToolTimeoutMs } from './runtime-options.js';

const GATEWAY_START = '# >>> botmux mcp gateway';
const GATEWAY_END = '# <<< botmux mcp gateway';
const MAX_MCP_JSON_BYTES = 1024 * 1024;

export interface GatewayEntryReport {
  cliId: string;
  state: 'installed' | 'unchanged' | 'configured' | 'removed' | 'absent' | 'adapter-required';
  configPath?: string;
  warning?: string;
}

export interface GatewayEntry {
  command: string;
  args: string[];
  maxToolTimeoutMs?: number;
}

export function defaultGatewayEntry(env: NodeJS.ProcessEnv = process.env): GatewayEntry {
  // Data roots may be canonical; executable entries retain their command name.
  let home = homedir();
  try { home = realpathSync(home); } catch { /* keep lexical if unresolvable */ }
  const envBin = env.BOTMUX_BIN_PATH?.trim();
  const command = envBin ? (envBin.includes('/') || envBin.includes('\\') ? resolve(envBin) : envBin)
    : join(home, '.botmux', 'bin', 'botmux');
  return {
    command,
    args: ['mcp', 'serve'],
    maxToolTimeoutMs: effectiveMcpGatewayMaxToolTimeoutMs(readGlobalConfig().mcpGatewayMaxToolTimeoutMs),
  };
}

/**
 * Entry used when a worker reconciles the shared-home CLI config.
 *
 * `defaultGatewayEntry()` resolves a separator-bearing relative
 * `BOTMUX_BIN_PATH` against the current process cwd, but the CLI spawns with
 * the session working directory. Rewrite only such relative paths through the
 * single wrapper resolver; a bare command name (e.g. `botmux`) stays PATH
 * resolved and must not be rewritten to a wrapper path that may not exist
 * (core-only/dedicated data dirs, PATH-only installs).
 */
export function resolveSharedHomeGatewayEntry(env: NodeJS.ProcessEnv = process.env): GatewayEntry {
  const entry = defaultGatewayEntry(env);
  const envBin = env.BOTMUX_BIN_PATH?.trim();
  if (envBin && !isAbsolute(envBin) && (envBin.includes('/') || envBin.includes('\\'))) {
    return { ...entry, command: join(resolveBotmuxWrapperBinDir(env), 'botmux') };
  }
  return entry;
}

function dropMarkerLines(text: string, ...markers: string[]): string {
  // TOML editors can insert unrelated tables (e.g. hooks.state) before the
  // trailing end comment. Markers are not ownership boundaries: remove only the
  // marker lines, then let stripCodexTables remove our MCP tables by name.
  const ownedMarkers = new Set(markers);
  return text.split(/\r?\n/)
    .filter(line => !ownedMarkers.has(line.trim()))
    .join('\n');
}

function stripLegacyPluginBlocks(text: string): string {
  const start = /^\s*# >>> botmux plugin ([a-z][a-z0-9._-]{0,63})\s*$/m;
  let next = text;
  while (true) {
    const match = start.exec(next);
    if (!match || match.index === undefined) break;
    const end = `# <<< botmux plugin ${match[1]}`;
    const endIdx = next.indexOf(end, match.index + match[0].length);
    if (endIdx < 0) break;
    let after = endIdx + end.length;
    if (next.slice(after, after + 2) === '\r\n') after += 2;
    else if (next[after] === '\n') after += 1;
    next = `${next.slice(0, match.index)}${next.slice(after)}`;
  }
  return next;
}

// Returns the dotted path between the brackets of a `[table]` header, with
// quote characters preserved, or null for anything that is not a plain table
// header attributable by name. Bracket-aware: a `]` inside a quoted key
// (`[hooks.state."/tmp/we]ird:stop:0:0"]`) must not terminate the header, and
// `[[array-of-tables]]` is reported as null — it is never our MCP table, and
// treating it as "not a header" would let the section skipper stay latched on
// across it and eat every table below.
function parseTomlTableHeader(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('[') || trimmed.startsWith('[[')) return null;
  let i = 1;
  let name = '';
  while (i < trimmed.length) {
    const ch = trimmed[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      name += ch;
      i += 1;
      while (i < trimmed.length && trimmed[i] !== quote) {
        if (quote === '"' && trimmed[i] === '\\' && i + 1 < trimmed.length) {
          name += trimmed.slice(i, i + 2);
          i += 2;
          continue;
        }
        name += trimmed[i];
        i += 1;
      }
      if (i >= trimmed.length) return null;
      name += trimmed[i];
      i += 1;
      continue;
    }
    if (ch === ']') break;
    name += ch;
    i += 1;
  }
  if (trimmed[i] !== ']') return null;
  const rest = trimmed.slice(i + 1).trim();
  if (rest && !rest.startsWith('#')) return null;
  return name;
}

// Splits the dotted path of a table header into its unquoted segments
// (`mcp_servers."my server".env` -> ['mcp_servers', 'my server', 'env']).
function parseTomlDottedKey(raw: string): string[] | null {
  const segments: string[] = [];
  let segment = '';
  let haveSegment = false;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '"' || ch === "'") {
      haveSegment = true;
      i += 1;
      while (i < raw.length && raw[i] !== ch) {
        if (ch === '"' && raw[i] === '\\' && i + 1 < raw.length) {
          segment += (raw[i + 1] === '"' || raw[i + 1] === '\\') ? raw[i + 1] : raw.slice(i, i + 2);
          i += 2;
          continue;
        }
        segment += raw[i];
        i += 1;
      }
      if (i >= raw.length) return null;
      i += 1;
      continue;
    }
    if (ch === '.') {
      if (!haveSegment) return null;
      segments.push(segment);
      segment = '';
      haveSegment = false;
      i += 1;
      continue;
    }
    if (ch === ' ' || ch === '\t') { i += 1; continue; }
    haveSegment = true;
    segment += ch;
    i += 1;
  }
  if (!haveSegment) return null;
  segments.push(segment);
  return segments;
}

// Name of the server in an `[mcp_servers.<name>...]` header (accepts bare,
// double- and single-quoted keys), or null for any other header.
function codexMcpServerName(header: string): string | null {
  const segments = parseTomlDottedKey(header);
  if (!segments || segments.length < 2 || segments[0] !== 'mcp_servers') return null;
  return segments[1];
}

function isBotmuxMcpSection(header: string): boolean {
  return codexMcpServerName(header) === 'botmux';
}

function hasCodexBotmuxTable(text: string): boolean {
  return text.split(/\r?\n/).some(line => {
    const header = parseTomlTableHeader(line);
    return header !== null && isBotmuxMcpSection(header) && parseTomlDottedKey(header)!.length === 2;
  });
}

// TraeX/CoCo rewrite their shared config wholesale: key order, number literals
// (600 -> 600.0) and our marker comments change while the tables survive.
function sameCodexToml(a: string, b: string): boolean {
  try {
    return isDeepStrictEqual(parseToml(a), parseToml(b));
  } catch {
    return false;
  }
}

// Removes every table whose header matches `isOwned`. Blank lines and comments
// trailing a removed table are buffered and kept: they introduce the NEXT table
// (or the document), not the table we own. Attributing them to the removed
// table would silently delete user comments and leave the skipper latched on
// across array-of-tables / keys containing `]` in tables below.
function stripCodexTables(text: string, isOwned: (header: string) => boolean): string {
  const kept: string[] = [];
  const pending: string[] = [];
  let skipping = false;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[')) {
      const header = parseTomlTableHeader(line);
      skipping = header !== null && isOwned(header);
      if (!skipping) kept.push(...pending);
      pending.length = 0;
    }
    if (skipping) {
      if (trimmed === '' || trimmed.startsWith('#')) pending.push(line);
      continue;
    }
    kept.push(line);
  }
  kept.push(...pending);
  return kept.join('\n');
}

function stripCodexBotmuxSections(text: string): string {
  return stripCodexTables(text, isBotmuxMcpSection).replace(/\n{3,}/g, '\n\n').trim();
}

function stripCodexNamedMcpSections(text: string, names: ReadonlySet<string>): string {
  if (names.size === 0) return text;
  return stripCodexTables(text, header => {
    const name = codexMcpServerName(header);
    return name !== null && names.has(name);
  });
}

/**
 * Stable diagnostics for Codex TOML writes. Messages are codes only: smol-toml
 * errors quote source lines (which may contain user paths/commands), so they
 * must never be forwarded into the gateway report warning.
 */
const CODEX_TOML_INVALID_CONFIG = 'invalid_cli_mcp_toml_config';
const CODEX_TOML_CANDIDATE_INVALID = 'cli_mcp_toml_candidate_invalid';

function assertValidCodexToml(text: string, code: string): void {
  if (text.trim() === '') return;
  try {
    parseToml(text);
  } catch {
    throw new Error(code);
  }
}

// Returns the index immediately after a TOML string token starting at `i`
// (basic `"..."`, literal `'...'`, or their triple-quote multiline forms), or
// -1 when the string is unterminated.
function skipTomlString(text: string, i: number): number {
  const quote = text[i];
  if (quote !== '"' && quote !== "'") return i + 1;
  const triple = text.slice(i, i + 3) === quote.repeat(3);
  if (triple) {
    // Basic multiline strings process backslash escapes (`\"` must not close
    // the string); literal multiline strings do not.
    const isBasic = quote === '"';
    let j = i + 3;
    while (j < text.length) {
      if (isBasic && text[j] === '\\') {
        j += 2;
        continue;
      }
      if (text.slice(j, j + 3) === quote.repeat(3)) return j + 3;
      j += 1;
    }
    return -1;
  }
  let j = i + 1;
  while (j < text.length) {
    const ch = text[j];
    if (quote === '"' && ch === '\\') {
      j += 2;
      continue;
    }
    if (ch === quote) return j + 1;
    if (ch === '\n') return -1;
    j += 1;
  }
  return -1;
}

// Index after the balanced `{...}` / `[...]` block opening at `openIndex`,
// respecting strings and comments. Returns -1 when unbalanced.
function matchTomlBalanced(text: string, openIndex: number): number {
  const n = text.length;
  let depth = 0;
  let i = openIndex;
  while (i < n) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const end = skipTomlString(text, i);
      if (end === -1) return -1;
      i = end;
      continue;
    }
    if (ch === '#') {
      while (i < n && text[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return -1;
}

// Finds the `=` of a key/value assignment starting at `start`, respecting
// quoted/dotted keys. Returns -1 at a newline, comment, or header bracket.
function findTomlAssignmentEquals(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const end = skipTomlString(text, i);
      if (end === -1) return -1;
      i = end;
      continue;
    }
    if (ch === '=') return i;
    if (ch === '\n' || ch === '#' || ch === '[') return -1;
    i += 1;
  }
  return -1;
}

interface RootInlineMcpServersSpan {
  /** Start of the whole assignment line (including indentation). */
  lineStart: number;
  /** Index of the opening `{` of the inline table. */
  braceStart: number;
  /** Index just after the matching closing `}`. */
  braceEnd: number;
  /** Start of the next root-scope table header after the inline table, or length. */
  headerStart: number;
}

// Returns the span of a root-scope `mcp_servers = { ... }` assignment starting at
// `keyIndex` (the key's first character), or null when the line is not such an
// assignment. Quote/dotted-key aware.
function matchRootInlineMcpServersAt(text: string, keyIndex: number): { braceStart: number; braceEnd: number } | null {
  const n = text.length;
  const eq = findTomlAssignmentEquals(text, keyIndex);
  if (eq === -1) return null;
  const keyRaw = text.slice(keyIndex, eq).trim();
  const segments = parseTomlDottedKey(keyRaw);
  if (!segments || segments.length !== 1 || segments[0] !== 'mcp_servers') return null;
  let j = eq + 1;
  while (j < n && /\s/.test(text[j])) j += 1;
  if (text[j] !== '{') return null;
  const braceEnd = matchTomlBalanced(text, j);
  if (braceEnd === -1) return null;
  return { braceStart: j, braceEnd };
}

// Finds the first table header at root scope after `from`, respecting strings,
// comments, and multi-line array/inline-table values. Returns `text.length` when
// the remainder is only root key/value lines.
function findRootHeaderStart(text: string, from: number): number {
  const n = text.length;
  let i = from;
  let atLineStart = true;
  let depth = 0;
  while (i < n) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const end = skipTomlString(text, i);
      if (end === -1) return n;
      i = end;
      atLineStart = false;
      continue;
    }
    if (ch === '#') {
      while (i < n && text[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '\n') {
      atLineStart = true;
      i += 1;
      continue;
    }
    if (ch === '\r') {
      i += 1;
      continue;
    }
    if (atLineStart && (ch === ' ' || ch === '\t')) {
      i += 1;
      continue;
    }
    if (atLineStart) {
      if (ch === '[' && depth === 0) return i;
      atLineStart = false;
    }
    if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') depth = Math.max(0, depth - 1);
    i += 1;
  }
  return n;
}

/**
 * Locates a root-scope `mcp_servers = { ... }` inline-table assignment. A table
 * header (`[mcp_servers]`, `[mcp_servers.x]`, ...) means the assignment is not
 * at root scope; once any header has appeared, TOML keys belong to that table.
 * The scanner is string/comment/value-depth aware so multiline strings and
 * continuation lines inside multi-line inline tables cannot be mistaken for
 * headers.
 */
function findRootInlineMcpServers(text: string): RootInlineMcpServersSpan | null {
  const n = text.length;
  let i = 0;
  let atLineStart = true;
  let depth = 0;
  let seenHeader = false;
  while (i < n) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      // A quoted root key (`"mcp_servers" = {...}`) reaches this branch before
      // the generic line-start assignment check; try matching it explicitly.
      if (atLineStart && depth === 0 && !seenHeader) {
        const match = matchRootInlineMcpServersAt(text, i);
        if (match) {
          return {
            lineStart: text.lastIndexOf('\n', i - 1) + 1,
            ...match,
            headerStart: findRootHeaderStart(text, match.braceEnd),
          };
        }
      }
      const end = skipTomlString(text, i);
      if (end === -1) return null;
      i = end;
      atLineStart = false;
      continue;
    }
    if (ch === '#') {
      while (i < n && text[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '\n') {
      atLineStart = true;
      i += 1;
      continue;
    }
    if (ch === '\r') {
      i += 1;
      continue;
    }
    if (atLineStart && (ch === ' ' || ch === '\t')) {
      i += 1;
      continue;
    }
    if (atLineStart) {
      if (ch === '[' && depth === 0) {
        // Both `[table]` and `[[array-of-tables]]` leave root scope for the
        // remainder of the document; parseTomlTableHeader deliberately reports
        // `[[...]]` as null, so do not gate the scope change on its result.
        const lineEnd = text.indexOf('\n', i);
        const eol = lineEnd === -1 ? n : lineEnd;
        seenHeader = true;
        i = eol;
        continue;
      }
      if (!seenHeader && depth === 0) {
        const match = matchRootInlineMcpServersAt(text, i);
        if (match) {
          return {
            lineStart: text.lastIndexOf('\n', i - 1) + 1,
            ...match,
            headerStart: findRootHeaderStart(text, match.braceEnd),
          };
        }
      }
      atLineStart = false;
    }
    if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') depth = Math.max(0, depth - 1);
    i += 1;
  }
  return null;
}

// Splits the body of an inline table at commas at its own depth, preserving
// commas inside nested inline tables/arrays and ignoring commas in strings or
// comments.
function splitInlineTableSegments(text: string): string[] {
  const segments: string[] = [];
  let start = 0;
  let depth = 0;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const end = skipTomlString(text, i);
      if (end === -1) {
        i += 1;
        continue;
      }
      i = end;
      continue;
    }
    if (ch === '#') {
      while (i < n && text[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      segments.push(text.slice(start, i));
      start = i + 1;
    }
    i += 1;
  }
  segments.push(text.slice(start));
  return segments;
}

// Finds the end of a scalar value (string/number/bool/date) at `start`,
// respecting quoted strings. Stops at a comment, newline, or the depth-0 comma
// that separates inline-table fields, so a trailing comment is reported via
// `ParsedInlineEntry.trailing` instead of being swallowed into the value.
function findScalarValueEnd(text: string, start: number): number {
  const n = text.length;
  let i = start;
  while (i < n) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const end = skipTomlString(text, i);
      if (end === -1) return n;
      i = end;
      continue;
    }
    if (ch === '#' || ch === '\n' || ch === ',') return i;
    i += 1;
  }
  return n;
}

interface ParsedInlineEntry {
  segments: string[];
  /** Raw key token as written (quotes preserved), e.g. `"my server"`. */
  keyRaw: string;
  /** Comments/blank lines before the key. */
  leading: string;
  /** Raw value text (balanced block for tables/arrays). */
  value: string;
  valueIsTable: boolean;
  /** Body between the value's outer braces (table values only). */
  tableInner: string | undefined;
  /** Text after the balanced value (trailing comments/whitespace). */
  trailing: string;
}

function parseInlineEntry(segment: string): ParsedInlineEntry | null {
  const n = segment.length;
  let i = 0;
  while (i < n) {
    const ch = segment[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === '#') {
      while (i < n && segment[i] !== '\n') i += 1;
      continue;
    }
    break;
  }
  const leading = segment.slice(0, i);
  const eq = findTomlAssignmentEquals(segment, i);
  if (eq === -1) return null;
  const keyRaw = segment.slice(i, eq).trim();
  const keySegments = parseTomlDottedKey(keyRaw);
  if (!keySegments) return null;
  let j = eq + 1;
  while (j < n && /\s/.test(segment[j])) j += 1;
  const valueStart = j;
  let valueEnd = n;
  let valueIsTable = false;
  let tableInner: string | undefined;
  if (segment[j] === '{' || segment[j] === '[') {
    const balancedEnd = matchTomlBalanced(segment, j);
    if (balancedEnd === -1) return null;
    valueEnd = balancedEnd;
    if (segment[j] === '{') {
      valueIsTable = true;
      tableInner = segment.slice(j + 1, balancedEnd - 1);
    }
  } else {
    valueEnd = findScalarValueEnd(segment, j);
  }
  return {
    segments: keySegments,
    keyRaw,
    leading,
    value: segment.slice(valueStart, valueEnd),
    valueIsTable,
    tableInner,
    trailing: segment.slice(valueEnd),
  };
}

// Converts the comma-separated fields of a server inline table into
// newline-separated key/value lines, preserving comments and nested values.
function expandInlineTableFields(inner: string): string {
  return splitInlineTableSegments(inner)
    .map(segment => segment.trim())
    .filter(segment => segment.length > 0)
    .join('\n');
}

function entryLeadingTrailing(entry: ParsedInlineEntry): { leading: string; trailing: string } {
  return { leading: entry.leading.trim(), trailing: entry.trailing.trim() };
}

// Renders a table-valued entry as an absolute `[mcp_servers.<key>]` header.
function renderTableEntry(entry: ParsedInlineEntry): string {
  const { leading, trailing } = entryLeadingTrailing(entry);
  const parts: string[] = [];
  if (leading) parts.push(leading);
  parts.push(`[mcp_servers.${entry.keyRaw}]`);
  const body = entry.tableInner !== undefined ? expandInlineTableFields(entry.tableInner) : '';
  if (body.trim()) parts.push(body.trim());
  if (trailing) parts.push(trailing);
  return parts.join('\n');
}

// Renders a non-table entry (scalar/array leaf or dotted key) as an absolute
// dotted assignment. It must only be emitted while the document is still at
// root scope (before any `[mcp_servers.*]` header); `normalizeRootInlineMcpServers`
// groups these entries ahead of the table headers for that reason.
function renderScalarEntry(entry: ParsedInlineEntry): string {
  const { leading, trailing } = entryLeadingTrailing(entry);
  const parts: string[] = [];
  if (leading) parts.push(leading);
  parts.push(`mcp_servers.${entry.keyRaw} = ${entry.value.trim()}`);
  if (trailing) parts.push(trailing);
  return parts.join('\n');
}

/**
 * Rewrites a root-level inline `mcp_servers = { ... }` table into standard
 * `[mcp_servers.<name>]` tables (or dotted assignments for non-table values),
 * preserving entry order, nested values, and comments. Entries whose first key
 * segment is in `dropNames` (Botmux-owned and legacy plugin names) are omitted
 * so the header-based stripping logic can own them; their leading comments are
 * kept as standalone comments. Returns the input unchanged when no root inline
 * table exists.
 *
 * A table header changes the active TOML table for every following line until
 * the next header. Root key/value lines written after the inline assignment
 * (before any following header) would therefore be re-parented into the last
 * expanded server table if the headers were inserted in place. The expanded
 * block is instead inserted after that whole root-key region, immediately
 * before the next header (or at EOF). Non-table leaf entries are emitted as
 * absolute dotted assignments before the per-server headers, while the block is
 * still at document root, so their paths stay at the intended scope.
 */
function normalizeRootInlineMcpServers(text: string, dropNames: ReadonlySet<string>): string {
  const span = findRootInlineMcpServers(text);
  if (!span) return text;
  const inner = text.slice(span.braceStart + 1, span.braceEnd - 1);
  const scalarBlocks: string[] = [];
  const tableBlocks: string[] = [];
  const trailingTrivia: string[] = [];
  let keptEntries = 0;
  for (const segment of splitInlineTableSegments(inner)) {
    const entry = parseInlineEntry(segment);
    if (!entry) {
      // A segment without an assignment is only whitespace/comments (e.g. a
      // trailing comment after the last comma). Preserve it instead of dropping
      // the user's comment.
      const trivia = segment.trim();
      if (trivia) trailingTrivia.push(trivia);
      continue;
    }
    if (entry.segments[0] && dropNames.has(entry.segments[0])) {
      // The owned/legacy entry itself is removed, but comments attached to it
      // are user content and must survive as standalone comments. `trailing`
      // carries the comment after the last entry's value when it has no comma
      // (e.g. `botmux = {...} # note` before the closing brace).
      const leading = entry.leading.trim();
      const trailing = entry.trailing.trim();
      if (leading) tableBlocks.push(leading);
      if (trailing) tableBlocks.push(trailing);
      continue;
    }
    keptEntries += 1;
    if (entry.valueIsTable) tableBlocks.push(renderTableEntry(entry));
    else scalarBlocks.push(renderScalarEntry(entry));
  }

  const blockLines: string[] = [];
  // Non-table leaves are emitted first, while the block is still at document
  // root, as absolute dotted assignments (`mcp_servers.other.command = ...`).
  // Table entries then switch scope via their absolute `[mcp_servers.*]`
  // headers.
  blockLines.push(...scalarBlocks);
  blockLines.push(...tableBlocks);
  blockLines.push(...trailingTrivia);
  if (keptEntries === 0) {
    // Keep an empty parent table when every entry was dropped (or the inline
    // table had no entries): deleting the assignment entirely would make removal
    // rewrite a user's empty `mcp_servers` table even with nothing owned.
    blockLines.unshift('[mcp_servers]');
  }
  const replacement = blockLines.join('\n');

  // Root key/value lines after the inline assignment and before the next header
  // must remain at document root; move the expanded block after them.
  const lineEnd = text.indexOf('\n', span.braceEnd);
  const eol = lineEnd === -1 ? text.length : lineEnd;
  const sameLineTail = text.slice(span.braceEnd, eol).trim();
  const rootTail = text.slice(eol === text.length ? eol : eol + 1, span.headerStart);
  const prefix = text.slice(0, span.lineStart);
  const suffix = text.slice(span.headerStart);

  let head = prefix + rootTail;
  if (head.length > 0 && !head.endsWith('\n')) head += '\n';
  const lines: string[] = [];
  if (sameLineTail) lines.push(sameLineTail);
  lines.push(replacement);
  let output = head + lines.join('\n');
  if (suffix.length > 0) {
    if (!output.endsWith('\n')) output += '\n';
    output += suffix;
  }
  return output;
}

function legacyMaterializedCodexNames(): Set<string> {
  const names = new Set<string>();
  try {
    for (const pluginId of Object.keys(readPluginRegistrySnapshot().plugins)) {
      for (const entry of readMaterializedPlugin(pluginId)?.mcp ?? []) {
        if (entry.cliId === 'codex') names.add(entry.name);
      }
    }
  } catch {
    // Migration cleanup is best-effort; the stable gateway entry still wins.
  }
  return names;
}

function renderCodexEntry(entry: GatewayEntry): string {
  return [
    GATEWAY_START,
    '[mcp_servers.botmux]',
    `command = ${JSON.stringify(entry.command)}`,
    `args = [${entry.args.map(value => JSON.stringify(value)).join(', ')}]`,
    // The Gateway applies the tighter per-plugin value. Codex needs a matching
    // outer ceiling so a valid long-running downstream call is not aborted by
    // its default MCP timeout before the Gateway can return the result.
    `tool_timeout_sec = ${Math.ceil(effectiveMcpGatewayMaxToolTimeoutMs(entry.maxToolTimeoutMs) / 1_000)}`,
    `env_vars = [${MCP_GATEWAY_FORWARDED_ENV_KEYS.map(value => JSON.stringify(value)).join(', ')}]`,
    GATEWAY_END,
  ].join('\n');
}

function ensureCodexEntry(path: string, entry: GatewayEntry): boolean {
  const current = existsSync(path) ? readFileSync(path, 'utf-8') : '';
  // Never rewrite a config that is already unparseable: the line-based cleanup
  // cannot preserve unknown structure, and a failed parse must not be masked by
  // sameCodexToml() returning false.
  assertValidCodexToml(current, CODEX_TOML_INVALID_CONFIG);
  const withoutOwned = dropMarkerLines(stripLegacyPluginBlocks(current), GATEWAY_START, GATEWAY_END);
  const legacyNames = legacyMaterializedCodexNames();
  // Expand a root inline `mcp_servers = { ... }` before the header-based
  // stripping below; otherwise appending `[mcp_servers.botmux]` redefines the
  // inline table and produces invalid TOML.
  const normalized = normalizeRootInlineMcpServers(
    withoutOwned,
    new Set([...legacyNames, 'botmux']),
  );
  const normalizedInline = normalized !== withoutOwned;
  const withoutLegacy = stripCodexNamedMcpSections(normalized, legacyNames);
  const cleaned = stripCodexBotmuxSections(withoutLegacy);
  const next = `${[cleaned, renderCodexEntry(entry)].filter(Boolean).join('\n\n')}\n`;
  // Final guard: the candidate must be valid TOML before it replaces the file.
  assertValidCodexToml(next, CODEX_TOML_CANDIDATE_INVALID);
  if (next === current) return false;
  // When an inline table was canonicalized, write even if the parsed data is
  // already equal (e.g. a handwritten inline botmux entry): header-based
  // inspection and future removal rely on the canonical form.
  if (!normalizedInline && sameCodexToml(next, current)) return false;
  mkdirSync(dirname(path), { recursive: true });
  atomicWriteFileSync(path, next, { mode: 0o600 });
  return true;
}

function isOwnedCodexBotmuxTable(tomlText: string): boolean {
  try {
    const parsed = parseToml(tomlText) as Record<string, unknown>;
    const servers = parsed.mcp_servers;
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return false;
    const botmux = (servers as Record<string, unknown>).botmux;
    if (!botmux || typeof botmux !== 'object' || Array.isArray(botmux)) return false;
    const rec = botmux as Record<string, unknown>;
    const env = rec.env;
    if (env && typeof env === 'object' && !Array.isArray(env) && (env as Record<string, unknown>)[MCP_GATEWAY_OWNER_ENV] === '1') {
      return true;
    }
    const isMcpServeArgs = Array.isArray(rec.args)
      && rec.args.length === 2
      && rec.args[0] === 'mcp'
      && rec.args[1] === 'serve';
    if (!isMcpServeArgs) return false;
    const cmd = typeof rec.command === 'string' ? rec.command.trim() : '';
    // Exact executable identity only: `notbotmux` / `botmux-lite` are user
    // servers sharing the substring and must not be treated as Botmux-owned.
    const cmdBase = cmd ? (cmd.split(/[\\/]/).pop() ?? '').toLowerCase() : '';
    const isBotmuxExecutable = cmdBase === 'botmux'
      || cmdBase === 'botmux.exe'
      || cmdBase === 'botmux.cmd';
    const forwardsGatewaySocket = Array.isArray(rec.env_vars)
      && rec.env_vars.some(v => v === 'BOTMUX_MCP_GATEWAY_SOCKET');
    return isBotmuxExecutable || forwardsGatewaySocket;
  } catch {
    return false;
  }
}

function removeCodexEntry(path: string): boolean {
  if (!existsSync(path)) return false;
  // Read the non-migrating snapshot without re-entering the registry lock.
  const legacyNames = legacyMaterializedCodexNames();
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!existsSync(path)) return false;
    const current = readFileSync(path, 'utf-8');
    assertValidCodexToml(current, CODEX_TOML_INVALID_CONFIG);
    const owned = isOwnedCodexBotmuxTable(current);
    const dropNames = new Set(legacyNames);
    if (owned) dropNames.add('botmux');
    const withoutLegacyBlocks = stripLegacyPluginBlocks(current);
    // Expand an inline mcp_servers table so its botmux/legacy entries can be
    // removed by name; an unowned inline botmux entry is only reformatted for
    // comparison and stays byte-for-byte untouched when semantically equal.
    const normalized = normalizeRootInlineMcpServers(withoutLegacyBlocks, dropNames);
    const withoutLegacyNames = stripCodexNamedMcpSections(normalized, legacyNames);
    const cleaned = owned
      ? stripCodexBotmuxSections(dropMarkerLines(withoutLegacyNames, GATEWAY_START, GATEWAY_END))
      : withoutLegacyNames.trimEnd();
    const next = cleaned ? `${cleaned}\n` : '';
    assertValidCodexToml(next, CODEX_TOML_CANDIDATE_INVALID);
    if (next === current || sameCodexToml(next, current)) return false;
    // Revalidate that config.toml did not change concurrently before committing.
    if (!existsSync(path) || readFileSync(path, 'utf-8') !== current) continue;
    atomicWriteFileSync(path, next, { mode: 0o600 });
    return true;
  }
  throw new Error('cli_mcp_toml_config_changed');
}

interface JsonConfigSnapshot {
  data: Record<string, unknown>;
  /** Undefined means the file did not exist when this snapshot was read. */
  raw: string | undefined;
}

/**
 * Safely read a CLI MCP JSON config without following a leaf symlink, blocking
 * on a FIFO/pipe, or reading an unbounded device/file into host memory.
 * Returns `undefined` only when the leaf path truly does not exist (`ENOENT`).
 */
function readSafeRegularJsonFileSync(path: string): string | undefined {
  let fd: number | undefined;
  try {
    const posixFlags = process.platform === 'win32'
      ? 0
      : ((fsConstants?.O_NOFOLLOW ?? 0) | (fsConstants?.O_NONBLOCK ?? 0));
    fd = openSync(path, (fsConstants?.O_RDONLY ?? 0) | posixFlags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') return undefined;
    if (code === 'ELOOP' || code === 'EISDIR' || code === 'ENXIO' || code === 'EOPNOTSUPP') {
      throw new Error('cli_mcp_json_unsafe_file');
    }
    throw err;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_MCP_JSON_BYTES) {
      throw new Error('cli_mcp_json_unsafe_file');
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > MAX_MCP_JSON_BYTES) {
        throw new Error('cli_mcp_json_unsafe_file');
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks, total).toString('utf8');
  } finally {
    try { closeSync(fd); } catch { /* ignore */ }
  }
}

function assertSafeJsonWriteTarget(path: string): void {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error('cli_mcp_json_unsafe_file');
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return;
    throw err;
  }
}

function readJsonConfigSnapshot(path: string, allowEmpty = false): JsonConfigSnapshot {
  const raw = readSafeRegularJsonFileSync(path);
  if (raw === undefined) return { data: {}, raw: undefined };
  const text = raw.replace(/^\uFEFF/, '');
  if (allowEmpty && text.trim() === '') return { data: {}, raw };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Never forward raw V8 SyntaxError snippets (which quote file contents).
    throw new Error('invalid_cli_mcp_json_config');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid_cli_mcp_json_config');
  return { data: parsed as Record<string, unknown>, raw };
}

function parseJsonConfig(path: string, allowEmpty = false): Record<string, unknown> {
  return readJsonConfigSnapshot(path, allowEmpty).data;
}

function gatewayJsonValue(entry: GatewayEntry): Record<string, unknown> {
  return {
    type: 'stdio',
    command: entry.command,
    args: entry.args,
    timeout: effectiveMcpGatewayMaxToolTimeoutMs(entry.maxToolTimeoutMs),
    env: {
      [MCP_GATEWAY_OWNER_ENV]: '1',
      // Claude expands these from the owning CLI process when it starts the
      // stdio relay. Empty defaults keep standalone Claude runs valid.
      ...Object.fromEntries(MCP_GATEWAY_FORWARDED_ENV_KEYS.map(key => [key, `\${${key}:-}`])),
    },
  };
}

/** Claude 会话参数和同族 CLI 的全局配置共用同一份网关定义。 */
export function botmuxGatewayServerConfig(entry: GatewayEntry = defaultGatewayEntry()): Record<string, unknown> {
  return gatewayJsonValue(entry);
}

function antigravityGatewayJsonValue(entry: GatewayEntry): Record<string, unknown> {
  return {
    args: entry.args,
    command: entry.command,
    disabled: false,
    env: {
      // agy inherits the owning CLI process env into stdio MCP servers and does
      // not expand `${VAR:-}` literals in mcp_config.json, so forwarded session
      // and socket keys must not be shadowed by placeholder strings here.
      [MCP_GATEWAY_OWNER_ENV]: '1',
    },
    timeoutSeconds: Math.ceil(effectiveMcpGatewayMaxToolTimeoutMs(entry.maxToolTimeoutMs) / 1_000),
  };
}

function atomcodeGatewayJsonValue(entry: GatewayEntry): Record<string, unknown> {
  return {
    args: entry.args,
    command: entry.command,
    disabled: false,
    env: {
      // AtomCode inherits the owning CLI process env into stdio MCP children.
      // Keep forwarded session/socket keys unset here so standalone runs stay clean
      // while managed Botmux sessions inherit the live gateway env automatically.
      [MCP_GATEWAY_OWNER_ENV]: '1',
    },
    timeout_ms: effectiveMcpGatewayMaxToolTimeoutMs(entry.maxToolTimeoutMs),
  };
}

function onlyloopsGatewayJsonValue(entry: GatewayEntry): Record<string, unknown> {
  return {
    args: entry.args,
    command: entry.command,
    disabled: false,
    env: {
      // OnlyLoops stdio MCP children inherit the owning CLI process env.
      // Keep forwarded session/socket keys unset here so standalone runs stay clean
      // while managed Botmux sessions inherit the live gateway env automatically.
      [MCP_GATEWAY_OWNER_ENV]: '1',
    },
    timeoutMs: effectiveMcpGatewayMaxToolTimeoutMs(entry.maxToolTimeoutMs),
  };
}

function ensureClaudeEntry(path: string, entry: GatewayEntry): boolean {
  const data = parseJsonConfig(path);
  const servers = data.mcpServers && typeof data.mcpServers === 'object' && !Array.isArray(data.mcpServers)
    ? data.mcpServers as Record<string, unknown>
    : {};
  const desired = gatewayJsonValue(entry);
  if (JSON.stringify(servers.botmux) === JSON.stringify(desired)) return false;
  data.mcpServers = { ...servers, botmux: desired };
  assertSafeJsonWriteTarget(path);
  mkdirSync(dirname(path), { recursive: true });
  atomicWriteFileSync(path, `${JSON.stringify(data, null, 2)}\n`, {
    mode: 0o600,
    followTargetSymlink: false,
  });
  return true;
}

function removeClaudeEntry(path: string): boolean {
  // Fast read-only pre-check before acquiring Claude's mkdir lock.
  const precheck = readJsonConfigSnapshot(path);
  if (precheck.raw === undefined) return false;
  const preServers = precheck.data.mcpServers;
  if (!preServers || typeof preServers !== 'object' || Array.isArray(preServers)) return false;
  if (!isOwnedJsonEntry((preServers as Record<string, unknown>).botmux)) return false;

  // Match Claude's shared mkdir-lock protocol (see updateClaudeStateFile in
  // claude-folder-trust.ts) so concurrent state writes are never clobbered.
  const lock = `${path}.lock`;
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
      throw new Error('cli_mcp_json_config_changed');
    }
    throw err;
  }
  try {
    const snap = readJsonConfigSnapshot(path);
    if (snap.raw === undefined) return false;
    const servers = snap.data.mcpServers;
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return false;
    const record = servers as Record<string, unknown>;
    if (!isOwnedJsonEntry(record.botmux)) return false;
    const { botmux: _removed, ...rest } = record;
    const next = { ...snap.data, mcpServers: rest };
    assertSafeJsonWriteTarget(path);
    atomicWriteFileSync(path, `${JSON.stringify(next, null, 2)}\n`, {
      mode: 0o600,
      followTargetSymlink: false,
    });
    return true;
  } finally {
    try { rmdirSync(lock); } catch { /* best effort */ }
  }
}

function managedJsonServers(data: Record<string, unknown>): Record<string, unknown> {
  if (data.mcpServers !== undefined && (!data.mcpServers || typeof data.mcpServers !== 'object' || Array.isArray(data.mcpServers))) {
    throw new Error('invalid_cli_mcp_json_config');
  }
  return (data.mcpServers as Record<string, unknown> | undefined) ?? {};
}

interface ManagedJsonFileTarget {
  /** Read/stat path; on Linux this is anchored through the opened directory fd. */
  ioPath: string;
  /** Ensure the caller-visible directory still names the directory opened for I/O. */
  verifyCurrentDirectory(): void;
  /** Commit without resolving a potentially replaced parent path when anchored. */
  write(body: string): void;
}

function ensureManagedJsonServerEntry(
  path: string,
  desired: Record<string, unknown>,
  target?: ManagedJsonFileTarget,
): boolean {
  const ioPath = target?.ioPath ?? path;
  // Both agy (initial migration) and atomcode accept a 0-byte / whitespace-only
  // config as empty `{}`; accept whitespace-only files while still rejecting
  // malformed non-empty JSON, JSONC comments, or non-object `mcpServers`.
  // The CLI may also rewrite the whole file without participating in Botmux's lock.
  // Discard a stale merge when the pre-rename read observes an external write;
  // after bounded conflicts, warn without overwriting the user's latest file.
  // This is BEST-EFFORT, not no-clobber CAS: an external rename landing after the
  // final comparison can still be replaced (concurrent CLI writers race the
  // same way). A strict guarantee requires a shared writer/locking protocol.
  for (let attempt = 0; attempt < 3; attempt++) {
    target?.verifyCurrentDirectory();
    const before = readJsonConfigSnapshot(ioPath, true);
    const servers = managedJsonServers(before.data);
    if (isDeepStrictEqual(servers.botmux, desired)) return false;
    const next = {
      ...before.data,
      mcpServers: { ...servers, botmux: desired },
    };
    const beforeWrite = readJsonConfigSnapshot(ioPath, true);
    managedJsonServers(beforeWrite.data);
    if (beforeWrite.raw !== before.raw) continue;
    target?.verifyCurrentDirectory();
    assertSafeJsonWriteTarget(ioPath);
    const body = `${JSON.stringify(next, null, 2)}\n`;
    if (target) {
      target.write(body);
      // A pinned write is confined to the old directory even if its public path
      // was swapped; report that handoff as unsafe instead of claiming success.
      target.verifyCurrentDirectory();
    } else {
      mkdirSync(dirname(path), { recursive: true });
      atomicWriteFileSync(path, body, {
        mode: 0o600,
        followTargetSymlink: false,
      });
    }
    return true;
  }
  throw new Error('cli_mcp_json_config_changed');
}

function ensureAntigravityEntry(path: string, entry: GatewayEntry): { changed: boolean; repairWarning?: string } {
  const repair = ensureAntigravityMcpConfigSafe(homedir(), { canonicalPath: path });
  const changed = ensureManagedJsonServerEntry(path, antigravityGatewayJsonValue(entry));
  return {
    changed,
    ...(repair.action !== 'ok' ? { repairWarning: `antigravity_mcp_config_${repair.action}` } : {}),
  };
}

function removeManagedJsonServerEntry(
  path: string,
  target?: ManagedJsonFileTarget,
): boolean {
  const ioPath = target?.ioPath ?? path;
  for (let attempt = 0; attempt < 3; attempt++) {
    target?.verifyCurrentDirectory();
    const before = readJsonConfigSnapshot(ioPath, true);
    if (before.raw === undefined) return false;
    const servers = managedJsonServers(before.data);
    if (!isOwnedJsonEntry(servers.botmux)) return false;
    const { botmux: _removed, ...rest } = servers;
    const next = {
      ...before.data,
      mcpServers: rest,
    };
    const beforeWrite = readJsonConfigSnapshot(ioPath, true);
    managedJsonServers(beforeWrite.data);
    if (beforeWrite.raw !== before.raw) continue;
    target?.verifyCurrentDirectory();
    assertSafeJsonWriteTarget(ioPath);
    const body = `${JSON.stringify(next, null, 2)}\n`;
    if (target) {
      target.write(body);
      target.verifyCurrentDirectory();
    } else {
      atomicWriteFileSync(path, body, {
        mode: 0o600,
        followTargetSymlink: false,
      });
    }
    return true;
  }
  throw new Error('cli_mcp_json_config_changed');
}

function removeAntigravityEntry(path: string): boolean {
  ensureAntigravityMcpConfigSafe(homedir(), { canonicalPath: path });
  return removeManagedJsonServerEntry(path);
}

function removeAtomcodeEntry(path: string): boolean {
  const normalized = resolve(path);
  const dir = dirname(normalized);
  const leafName = basename(normalized);
  const dirExists = assertNotSymlinkAtomcodeConfigDir(dir);
  if (!dirExists) return false;
  assertSafeJsonWriteTarget(normalized);

  const pinned = openAtomcodeConfigDirectory(dir, leafName);
  try {
    const ioPath = join(pinned.ioDir, leafName);
    const precheck = readJsonConfigSnapshot(ioPath, true);
    if (precheck.raw === undefined) {
      pinned.verifyCurrentDirectory();
      return false;
    }
    const servers = managedJsonServers(precheck.data);
    if (!isOwnedJsonEntry(servers.botmux)) {
      pinned.verifyCurrentDirectory();
      return false;
    }
    if (!pinned.canCommitSafely) throw new Error('cli_mcp_json_unsafe_file');
    const lockTarget = join(pinned.ioDir, leafName);
    return withFileLockSync(lockTarget, () => removeManagedJsonServerEntry(normalized, {
      ioPath,
      verifyCurrentDirectory: pinned.verifyCurrentDirectory,
      write: body => pinned.write(body),
    }));
  } finally {
    pinned.release();
  }
}

function removeOnlyLoopsEntry(path: string): boolean {
  const precheck = readJsonConfigSnapshot(path, true);
  if (precheck.raw === undefined) return false;
  const servers = managedJsonServers(precheck.data);
  if (!isOwnedJsonEntry(servers.botmux)) return false;
  const lockTarget = join(canonicalOrResolved(dirname(path)), basename(path));
  return withFileLockSync(lockTarget, () => removeManagedJsonServerEntry(path));
}

function removeQoderEntry(path: string): boolean {
  const normalized = resolve(path);
  const dir = dirname(normalized);
  if (!assertNotSymlinkConfig(normalized)) return false;
  const precheck = readQoderJsonConfigSnapshot(normalized);
  if (precheck.raw === undefined) return false;
  const servers = qoderServers(precheck.data);
  if (!isOwnedJsonEntry(servers.botmux)) return false;
  const lockTarget = join(canonicalizeParentPreservingLeaf(dir), basename(normalized));
  return withFileLockSync(lockTarget, () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = readQoderJsonConfigSnapshot(normalized);
      if (before.raw === undefined) return false;
      const beforeServers = qoderServers(before.data);
      if (!isOwnedJsonEntry(beforeServers.botmux)) return false;
      const { botmux: _removed, ...rest } = beforeServers;
      const next = {
        ...before.data,
        mcpServers: rest,
      };
      const beforeWrite = readQoderJsonConfigSnapshot(normalized);
      qoderServers(beforeWrite.data);
      if (beforeWrite.raw !== before.raw) continue;
      assertNotSymlinkConfig(normalized);
      atomicWriteFileSync(normalized, `${JSON.stringify(next, null, 2)}\n`, {
        mode: 0o600,
        followTargetSymlink: false,
      });
      return true;
    }
    throw new Error('cli_mcp_json_config_changed');
  });
}

function assertNotSymlinkAtomcodeConfigDir(dirPath: string): boolean {
  const normalized = resolve(dirPath);
  try {
    const st = lstatSync(normalized);
    if (st.isSymbolicLink()) throw new Error('cli_mcp_json_unsafe_file');
    if (!st.isDirectory()) throw new Error('invalid_cli_mcp_json_config');
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    throw err;
  }
}

interface PinnedAtomcodeConfigDirectory {
  /** Canonical directory, or `/proc/self/fd/<fd>` when Linux anchoring is available. */
  ioDir: string;
  /** Only descriptor-anchored commits are safe against a public parent swap. */
  canCommitSafely: boolean;
  verifyCurrentDirectory(): void;
  write(body: string): void;
  release(): void;
}

function sameFileIdentity(
  left: Pick<import('node:fs').Stats, 'dev' | 'ino'>,
  right: Pick<import('node:fs').Stats, 'dev' | 'ino'>,
): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

/**
 * Open the real ATOMCODE_HOME leaf once, then keep all gateway I/O on that inode.
 * Linux procfs provides full parent-swap resistance. Without that anchor, an exact
 * existing entry may still be inspected, but a needed write fails before lock/temp
 * creation: Node/Bun expose no portable renameat/openat, and path revalidation
 * alone cannot prevent a victim write between the final check and rename.
 */
function openAtomcodeConfigDirectory(normalizedDir: string, leafName: string): PinnedAtomcodeConfigDirectory {
  let fd: number | undefined;
  try {
    const flags = (fsConstants?.O_RDONLY ?? 0)
      | (process.platform === 'win32' ? 0 : (fsConstants?.O_DIRECTORY ?? 0))
      | (process.platform === 'win32' ? 0 : (fsConstants?.O_NOFOLLOW ?? 0));
    try {
      fd = openSync(normalizedDir, flags);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ELOOP' || code === 'ENOTDIR' || code === 'EMLINK') {
        throw new Error('cli_mcp_json_unsafe_file');
      }
      throw error;
    }

    const opened = fstatSync(fd);
    if (!opened.isDirectory()) throw new Error('invalid_cli_mcp_json_config');
    const canonicalDir = realpathSync(normalizedDir);
    if (!sameFileIdentity(opened, statSync(canonicalDir))) {
      throw new Error('cli_mcp_json_unsafe_file');
    }

    let ioDir = canonicalDir;
    let anchored = false;
    if (process.platform === 'linux') {
      const candidate = `/proc/self/fd/${fd}`;
      try {
        if (sameFileIdentity(opened, statSync(candidate))) {
          ioDir = candidate;
          anchored = true;
        }
      } catch {
        // Minimal/chrooted Linux without procfs uses the revalidation fallback.
      }
    }

    const verifyCurrentDirectory = (): void => {
      let current: import('node:fs').Stats;
      try {
        current = lstatSync(normalizedDir);
      } catch {
        throw new Error('cli_mcp_json_unsafe_file');
      }
      if (current.isSymbolicLink() || !current.isDirectory() || !sameFileIdentity(opened, current)) {
        throw new Error('cli_mcp_json_unsafe_file');
      }
    };

    return {
      ioDir,
      canCommitSafely: anchored,
      verifyCurrentDirectory,
      write(body: string): void {
        if (!anchored || fd === undefined) throw new Error('cli_mcp_json_unsafe_file');
        atomicWriteFileAtSync(fd, leafName, body, { mode: 0o600, followTargetSymlink: false });
      },
      release(): void {
        if (fd !== undefined) {
          try { closeSync(fd); } catch { /* best effort */ }
          fd = undefined;
        }
      },
    };
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
    throw error;
  }
}

function ensureAtomcodeEntry(path: string, entry: GatewayEntry): boolean {
  const normalized = resolve(path);
  const dir = dirname(normalized);
  const leafName = basename(normalized);
  // Refuse symlinked ATOMCODE_HOME config dir or mcp.json BEFORE creating dirs or lock files.
  const dirExists = assertNotSymlinkAtomcodeConfigDir(dir);
  assertSafeJsonWriteTarget(normalized);
  if (!dirExists) {
    mkdirSync(dir, { recursive: true });
    assertNotSymlinkAtomcodeConfigDir(dir);
  }

  const pinned = openAtomcodeConfigDirectory(dir, leafName);
  try {
    const ioPath = join(pinned.ioDir, leafName);
    const desired = atomcodeGatewayJsonValue(entry);
    // Fast read-only pre-check: the directory fd is readable even on a read-only
    // mount, and no lock file is created when the desired entry is already exact.
    const precheck = readJsonConfigSnapshot(ioPath, true);
    if (precheck.raw !== undefined) {
      const servers = managedJsonServers(precheck.data);
      if (isDeepStrictEqual(servers.botmux, desired)) {
        pinned.verifyCurrentDirectory();
        return false;
      }
    }
    // A needed commit without a directory-fd anchor is unsafe even with repeated
    // path checks. Refuse before creating a lock or temporary file.
    if (!pinned.canCommitSafely) throw new Error('cli_mcp_json_unsafe_file');
    // Opening through either spelling of a symlinked parent reaches the same
    // directory entry; the lock therefore remains shared without dereferencing
    // an ATOMCODE_HOME leaf or depending on process-local fd numbers.
    const lockTarget = join(pinned.ioDir, leafName);
    return withFileLockSync(lockTarget, () => ensureManagedJsonServerEntry(normalized, desired, {
      ioPath,
      verifyCurrentDirectory: pinned.verifyCurrentDirectory,
      write: body => pinned.write(body),
    }));
  } finally {
    pinned.release();
  }
}

function ensureOnlyLoopsEntry(path: string, entry: GatewayEntry): boolean {
  const desired = onlyloopsGatewayJsonValue(entry);
  const precheck = readJsonConfigSnapshot(path, true);
  if (precheck.raw !== undefined) {
    const servers = managedJsonServers(precheck.data);
    if (isDeepStrictEqual(servers.botmux, desired)) return false;
  }
  mkdirSync(dirname(path), { recursive: true });
  const lockTarget = join(canonicalOrResolved(dirname(path)), basename(path));
  return withFileLockSync(lockTarget, () => ensureManagedJsonServerEntry(path, desired));
}

function qoderGatewayJsonValue(entry: GatewayEntry): Record<string, unknown> {
  return {
    command: entry.command,
    args: entry.args,
    timeout: effectiveMcpGatewayMaxToolTimeoutMs(entry.maxToolTimeoutMs),
    env: {
      [MCP_GATEWAY_OWNER_ENV]: '1',
      // Qoder expands `${VAR:-}` from the owning CLI process environment when
      // starting a stdio MCP server; empty defaults keep standalone runs valid.
      ...Object.fromEntries(MCP_GATEWAY_FORWARDED_ENV_KEYS.map(key => [key, `\${${key}:-}`])),
    },
  };
}

function assertNotSymlinkQoderConfigDir(dirPath: string): boolean {
  const normalized = resolve(dirPath);
  try {
    const st = lstatSync(normalized);
    if (st.isSymbolicLink()) throw new Error('qoder_mcp_config_symlink_refused');
    if (!st.isDirectory()) throw new Error('invalid_cli_mcp_json_config');
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    throw err;
  }
}

function assertNotSymlinkQoderConfigFile(path: string): boolean {
  const normalized = resolve(path);
  try {
    const st = lstatSync(normalized);
    if (st.isSymbolicLink()) throw new Error('qoder_mcp_config_symlink_refused');
    if (!st.isFile()) throw new Error('invalid_cli_mcp_json_config');
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    throw err;
  }
}

function assertNotSymlinkConfig(path: string): boolean {
  const normalized = resolve(path);
  const dirExists = assertNotSymlinkQoderConfigDir(dirname(normalized));
  if (!dirExists) return false;
  return assertNotSymlinkQoderConfigFile(normalized);
}

function readQoderJsonConfigSnapshot(path: string): JsonConfigSnapshot {
  const normalized = resolve(path);
  if (!assertNotSymlinkConfig(normalized)) return { data: {}, raw: undefined };
  let fd: number;
  try {
    const posixFlags = process.platform === 'win32'
      ? 0
      : ((fsConstants?.O_NOFOLLOW ?? 0) | (fsConstants?.O_NONBLOCK ?? 0));
    fd = openSync(normalized, (fsConstants?.O_RDONLY ?? 0) | posixFlags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { data: {}, raw: undefined };
    if (code === 'ELOOP') throw new Error('qoder_mcp_config_symlink_refused');
    throw err;
  }
  let raw: string;
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_MCP_JSON_BYTES) throw new Error('invalid_cli_mcp_json_config');
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > MAX_MCP_JSON_BYTES) throw new Error('invalid_cli_mcp_json_config');
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    raw = Buffer.concat(chunks, total).toString('utf-8');
  } finally {
    closeSync(fd);
  }
  const text = raw.replace(/^\uFEFF/, '');
  if (text.trim() === '') return { data: {}, raw };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('invalid_cli_mcp_json_config');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('invalid_cli_mcp_json_config');
  }
  return { data: parsed as Record<string, unknown>, raw };
}

function qoderServers(data: Record<string, unknown>): Record<string, unknown> {
  if (data.mcpServers !== undefined && (!data.mcpServers || typeof data.mcpServers !== 'object' || Array.isArray(data.mcpServers))) {
    throw new Error('invalid_cli_mcp_json_config');
  }
  return (data.mcpServers as Record<string, unknown> | undefined) ?? {};
}

function ensureQoderEntry(path: string, entry: GatewayEntry): boolean {
  const normalized = resolve(path);
  const dir = dirname(normalized);
  // Refuse symlinked config dir or settings.json BEFORE creating dirs or lock files.
  assertNotSymlinkConfig(normalized);
  const desired = qoderGatewayJsonValue(entry);
  // Fast read-only pre-check: avoid creating a lock file (or failing on a
  // read-only mount) when settings.json already carries the exact entry.
  const precheck = readQoderJsonConfigSnapshot(normalized);
  if (precheck.raw !== undefined) {
    const servers = qoderServers(precheck.data);
    if (isDeepStrictEqual(servers.botmux, desired)) return false;
  }
  mkdirSync(dir, { recursive: true });
  assertNotSymlinkQoderConfigDir(dir);
  // Canonicalize only the parent directory for the lock target (preserving leaf)
  // so symlinked-$HOME callers and canonicalized runners share one lock file.
  const lockTarget = join(canonicalizeParentPreservingLeaf(dir), basename(normalized));
  return withFileLockSync(lockTarget, () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = readQoderJsonConfigSnapshot(normalized);
      const servers = qoderServers(before.data);
      if (isDeepStrictEqual(servers.botmux, desired)) return false;
      const next = {
        ...before.data,
        mcpServers: { ...servers, botmux: desired },
      };
      const beforeWrite = readQoderJsonConfigSnapshot(normalized);
      qoderServers(beforeWrite.data);
      if (beforeWrite.raw !== before.raw) continue;
      assertNotSymlinkConfig(normalized);
      atomicWriteFileSync(normalized, `${JSON.stringify(next, null, 2)}\n`, {
        mode: 0o600,
        followTargetSymlink: false,
      });
      return true;
    }
    throw new Error('cli_mcp_json_config_changed');
  });
}

function isOwnedJsonEntry(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const env = (value as Record<string, unknown>).env;
  return !!env && typeof env === 'object' && !Array.isArray(env)
    && (env as Record<string, unknown>)[MCP_GATEWAY_OWNER_ENV] === '1';
}

/** 仅移除带安装标记的旧网关，保留用户同名 server 和其他配置。 */
export function removeOwnedClaudeGateway(servers: unknown): boolean {
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return false;
  const entries = servers as Record<string, unknown>;
  if (!isOwnedJsonEntry(entries.botmux)) return false;
  delete entries.botmux;
  return true;
}

function isOwnedEnabledJsonEntry(value: unknown): boolean {
  return isOwnedJsonEntry(value) && (value as Record<string, unknown>).disabled !== true;
}

function isOwnedQoderEntry(value: unknown): boolean {
  return isOwnedJsonEntry(value) && (value as Record<string, unknown>).disabled !== true;
}

function configPath(spec: McpGatewayInstallSpec): string {
  return expandHomePath(spec.configPath);
}

/**
 * Lock-free, single-snapshot check for whether any installed plugin declares
 * an MCP server contribution.
 *
 * Returns `false` only when the registry file is confirmed missing (`ENOENT`)
 * or parses cleanly as a valid v1 registry with zero MCP contributions. Any
 * read error (e.g. `EACCES`), corrupt JSON, or unrecognized plugin record
 * fails open (`true`) so a needed gateway is never stripped.
 */
function registeredPluginMcpServersState(): 'present' | 'absent' | 'unknown' {
  try {
    const registry = readPluginRegistryStrictSnapshot();
    for (const record of Object.values(registry.plugins)) {
      const contributions = record.contributions as { mcp?: unknown } | undefined;
      if (contributions?.mcp !== undefined) return 'present';
    }
    return 'absent';
  } catch {
    return 'unknown';
  }
}

export function hasRegisteredPluginMcpServers(): boolean {
  // UNKNOWN and PRESENT both preserve/install the gateway; only a complete,
  // readable registry with zero MCP contributions authorizes removal.
  return registeredPluginMcpServersState() !== 'absent';
}

export function removeGatewayEntry(
  adapter: Pick<CliAdapter, 'id' | 'mcpGateway'>,
): GatewayEntryReport {
  const spec = adapter.mcpGateway;
  if (!spec) return { cliId: adapter.id, state: 'adapter-required' };
  if (spec.delivery === 'session-flag') return { cliId: adapter.id, state: 'configured' };
  const path = configPath(spec);
  try {
    let removed: boolean;
    switch (spec.format) {
      case 'codex-toml':
        removed = removeCodexEntry(path);
        break;
      case 'claude-json':
        removed = removeClaudeEntry(path);
        break;
      case 'antigravity-json':
        removed = removeAntigravityEntry(path);
        break;
      case 'atomcode-json':
        removed = removeAtomcodeEntry(path);
        break;
      case 'qoder-json':
        removed = removeQoderEntry(path);
        break;
      case 'onlyloops-json':
        removed = removeOnlyLoopsEntry(path);
        break;
      default: {
        const _exhaustive: never = spec.format;
        throw new Error(`unsupported_mcp_gateway_format:${String(_exhaustive)}`);
      }
    }
    return { cliId: adapter.id, state: removed ? 'removed' : 'absent', configPath: path };
  } catch (err) {
    return {
      cliId: adapter.id,
      state: 'adapter-required',
      configPath: path,
      warning: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Reconcile the stable Botmux MCP Gateway entry for a CLI adapter: install or
 * update it only when at least one installed plugin declares an MCP server (or
 * `opts.required` is explicitly true); otherwise remove any stale Botmux-owned
 * entry so CLIs do not spawn idle `botmux mcp serve` relay processes.
 * A session with required=false may clean up, but cannot force a removal
 * over another worker's registered MCP contribution.
 */
/** Whether an Antigravity config entry needs reconciliation under the file lock.
 *  `existsSync` follows symlinks and reports false for an ELOOP loop, so use
 *  `lstatSync` for the canonical leaf (including broken/looping symlinks) and
 *  also detect a looping sibling legacy link. */
function antigravityConfigNeedsReconcile(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') return true;
  }
  const legacy = antigravityLegacyMcpConfigPathFor(path);
  if (!legacy) return false;
  try {
    statSync(legacy);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'ELOOP';
  }
}

export function syncGatewayEntry(
  adapter: Pick<CliAdapter, 'id' | 'mcpGateway'>,
  opts?: { entry?: GatewayEntry; required?: boolean; lockConfig?: boolean },
): GatewayEntryReport {
  if (!adapter.mcpGateway) return { cliId: adapter.id, state: 'adapter-required' };
  if (adapter.mcpGateway.delivery === 'session-flag') return { cliId: adapter.id, state: 'configured' };
  const spec = adapter.mcpGateway;
  let enteredCriticalSection = false;
  try {
    return withPluginRegistryLockSync(() => {
      enteredCriticalSection = true;
      if (opts?.required === false && hasRegisteredPluginMcpServers()) return inspectGatewayEntry(adapter);
      // The JSON writers other than Antigravity own their locking protocol.
      // Wrapping them in the same file lock would deadlock on re-entry.
      if (!opts?.lockConfig || (spec.format !== 'codex-toml' && spec.format !== 'antigravity-json')) {
        return syncGatewayEntryWithRegistryLock(adapter, opts);
      }
      const path = configPath(spec);
      const required = opts?.required ?? hasRegisteredPluginMcpServers();
      if (!required && !(spec.format === 'antigravity-json'
        ? antigravityConfigNeedsReconcile(path)
        : existsSync(path))) {
        return { cliId: adapter.id, state: 'absent', configPath: path };
      }
      mkdirSync(dirname(path), { recursive: true });
      // Always lock registry -> CLI config.
      return withFileLockSync(path, () => syncGatewayEntryWithRegistryLock(adapter, { ...opts, required }));
    });
  } catch (err) {
    const warning = err instanceof Error ? err.message : String(err);
    if (enteredCriticalSection || opts?.required === false) {
      return {
        cliId: adapter.id,
        state: 'adapter-required',
        configPath: configPath(adapter.mcpGateway),
        warning,
      };
    }
    if (opts?.required !== true && registeredPluginMcpServersState() === 'absent') {
      // The registry is known-empty, but its lock could not be acquired. Keep
      // the current config untouched and retry later rather than resurrecting
      // the gateway (or creating a previously absent CLI config tree).
      return {
        cliId: adapter.id,
        state: 'adapter-required',
        configPath: configPath(adapter.mcpGateway),
        warning,
      };
    }
    // PRESENT or genuinely UNKNOWN registry contents preserve the old fail-open
    // behavior. Explicit required:false above never turns into an installation.
    return ensureGatewayEntry(adapter, opts?.entry);
  }
}

function syncGatewayEntryWithRegistryLock(
  adapter: Pick<CliAdapter, 'id' | 'mcpGateway'>,
  opts?: { entry?: GatewayEntry; required?: boolean },
): GatewayEntryReport {
  if (opts?.required !== undefined) {
    return opts.required
      ? ensureGatewayEntry(adapter, opts.entry)
      : removeGatewayEntry(adapter);
  }
  return hasRegisteredPluginMcpServers()
    ? ensureGatewayEntry(adapter, opts?.entry)
    : removeGatewayEntry(adapter);
}

export function ensureGatewayEntry(
  adapter: Pick<CliAdapter, 'id' | 'mcpGateway'>,
  entry: GatewayEntry = defaultGatewayEntry(),
): GatewayEntryReport {
  const spec = adapter.mcpGateway;
  if (!spec) return { cliId: adapter.id, state: 'adapter-required' };
  if (spec.delivery === 'session-flag') return { cliId: adapter.id, state: 'configured' };
  const path = configPath(spec);
  try {
    let changed: boolean;
    let repairWarning: string | undefined;
    switch (spec.format) {
      case 'codex-toml':
        changed = ensureCodexEntry(path, entry);
        break;
      case 'claude-json':
        changed = ensureClaudeEntry(path, entry);
        break;
      case 'antigravity-json': {
        const result = ensureAntigravityEntry(path, entry);
        changed = result.changed;
        repairWarning = result.repairWarning;
        break;
      }
      case 'atomcode-json':
        changed = ensureAtomcodeEntry(path, entry);
        break;
      case 'qoder-json':
        changed = ensureQoderEntry(path, entry);
        break;
      case 'onlyloops-json':
        changed = ensureOnlyLoopsEntry(path, entry);
        break;
      default: {
        const _exhaustive: never = spec.format;
        throw new Error(`unsupported_mcp_gateway_format:${String(_exhaustive)}`);
      }
    }
    return {
      cliId: adapter.id,
      state: changed ? 'installed' : 'unchanged',
      configPath: path,
      ...(repairWarning ? { warning: repairWarning } : {}),
    };
  } catch (err) {
    return {
      cliId: adapter.id,
      state: 'adapter-required',
      configPath: path,
      warning: err instanceof Error ? err.message : String(err),
    };
  }
}

export function inspectGatewayEntry(
  adapter: Pick<CliAdapter, 'id' | 'mcpGateway'>,
): GatewayEntryReport {
  const spec = adapter.mcpGateway;
  if (!spec) return { cliId: adapter.id, state: 'adapter-required' };
  if (spec.delivery === 'session-flag') return { cliId: adapter.id, state: 'configured' };
  const path = configPath(spec);
  try {
    let configured: boolean;
    switch (spec.format) {
      case 'codex-toml':
        if (!existsSync(path)) return { cliId: adapter.id, state: 'absent', configPath: path };
        configured = hasCodexBotmuxTable(readFileSync(path, 'utf-8'));
        break;
      case 'claude-json': {
        const snap = readJsonConfigSnapshot(path);
        if (snap.raw === undefined) return { cliId: adapter.id, state: 'absent', configPath: path };
        const servers = snap.data.mcpServers;
        configured = !!servers && typeof servers === 'object' && !Array.isArray(servers)
          && isOwnedJsonEntry((servers as Record<string, unknown>).botmux);
        break;
      }
      case 'antigravity-json':
      case 'onlyloops-json': {
        const snap = readJsonConfigSnapshot(path, true);
        if (snap.raw === undefined) return { cliId: adapter.id, state: 'absent', configPath: path };
        const servers = managedJsonServers(snap.data);
        configured = isOwnedEnabledJsonEntry(servers.botmux);
        break;
      }
      case 'atomcode-json': {
        if (!assertNotSymlinkAtomcodeConfigDir(dirname(resolve(path)))) {
          return { cliId: adapter.id, state: 'absent', configPath: path };
        }
        const snap = readJsonConfigSnapshot(path, true);
        if (snap.raw === undefined) return { cliId: adapter.id, state: 'absent', configPath: path };
        const servers = managedJsonServers(snap.data);
        configured = isOwnedEnabledJsonEntry(servers.botmux);
        break;
      }
      case 'qoder-json': {
        const snapshot = readQoderJsonConfigSnapshot(path);
        if (snapshot.raw === undefined) return { cliId: adapter.id, state: 'absent', configPath: path };
        const servers = qoderServers(snapshot.data);
        configured = isOwnedQoderEntry(servers.botmux);
        break;
      }
      default: {
        const _exhaustive: never = spec.format;
        throw new Error(`unsupported_mcp_gateway_format:${String(_exhaustive)}`);
      }
    }
    return { cliId: adapter.id, state: configured ? 'configured' : 'absent', configPath: path };
  } catch (err) {
    return {
      cliId: adapter.id,
      state: 'adapter-required',
      configPath: path,
      warning: err instanceof Error ? err.message : String(err),
    };
  }
}

function canonicalOrResolved(path: string): string {
  const resolved = resolve(path);
  try { return realpathSync(resolved); } catch { return resolved; }
}

export function shouldEnsureAntigravityGatewayOnSpawn(input: {
  transport: 'terminal' | 'acp' | undefined;
  willReattachPersistent: boolean;
  runtimeEntryCount: number | undefined;
}): boolean {
  // A terminal agy survives a warm reattach and keeps its already-read config.
  // An ACP runner instead spawns a fresh agy for every turn, which reads it again.
  return (input.runtimeEntryCount ?? 0) > 0
    && (!input.willReattachPersistent || input.transport === 'acp');
}

function frozenAcpGatewayEntry(env: NodeJS.ProcessEnv): GatewayEntry {
  try {
    const raw = env[MCP_GATEWAY_INSTALL_ENTRY_ENV];
    if (!raw) return defaultGatewayEntry();
    const parsed = JSON.parse(raw) as Partial<GatewayEntry>;
    const command = typeof parsed.command === 'string' ? parsed.command.trim() : '';
    if (!command || !isAbsolute(command)
      || !Array.isArray(parsed.args)
      || parsed.args.length === 0
      || !parsed.args.every(arg => typeof arg === 'string' && arg.length > 0)) {
      return defaultGatewayEntry();
    }
    return {
      command,
      args: [...parsed.args],
      maxToolTimeoutMs: effectiveMcpGatewayMaxToolTimeoutMs(parsed.maxToolTimeoutMs),
    };
  } catch {
    return defaultGatewayEntry();
  }
}

export function ensureAntigravityGatewayForAcpTurn(
  adapter: Pick<CliAdapter, 'id' | 'mcpGateway'>,
  effectiveHome: string | undefined,
  env: NodeJS.ProcessEnv,
  entry?: GatewayEntry,
): GatewayEntryReport | undefined {
  // REQUIRED is worker-injected only while this session has a live MCP host.
  // Do not refresh the runner's frozen manifest/catalog, and do not touch a
  // standalone ACP runner's config when this session has no plugin MCP entries.
  if (env[MCP_GATEWAY_REQUIRED_ENV] !== '1') return undefined;
  const desiredEntry = entry ?? frozenAcpGatewayEntry(env);
  return ensureEffectiveHomeGatewayEntry(adapter, effectiveHome, desiredEntry)
    ?? ensureGatewayEntry(adapter, desiredEntry);
}

function withEffectiveHomeGatewayEntry(
  adapter: Pick<CliAdapter, 'id' | 'mcpGateway'>,
  effectiveHome: string | undefined,
  reconcile: (target: Pick<CliAdapter, 'id' | 'mcpGateway'>) => GatewayEntryReport,
  lock = true,
): GatewayEntryReport | undefined {
  const spec = adapter.mcpGateway;
  if (
    !spec
    || spec.format !== 'antigravity-json'
    || !effectiveHome?.trim()
    || !isAbsolute(effectiveHome)
    || !spec.configPath.startsWith('~')
  ) {
    return undefined;
  }
  if (canonicalOrResolved(effectiveHome) === canonicalOrResolved(homedir())) return undefined;
  const relocatedPath = join(effectiveHome, spec.configPath.slice(1));
  try {
    if (lock) mkdirSync(dirname(relocatedPath), { recursive: true });
    const target = { id: adapter.id, mcpGateway: { ...spec, configPath: relocatedPath } };
    return lock
      ? withFileLockSync(relocatedPath, () => reconcile(target))
      : reconcile(target);
  } catch (err) {
    return {
      cliId: adapter.id,
      state: 'adapter-required',
      configPath: relocatedPath,
      warning: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * When a bot overrides `HOME` via per-bot env, CLIs whose global MCP config
 * lives under `$HOME` (`antigravity-json`) read `<effectiveHome>/...` instead
 * of the daemon's own `homedir()`. Ensure that relocated config before spawn;
 * return `undefined` when no relocation applies.
 */
export function ensureEffectiveHomeGatewayEntry(
  adapter: Pick<CliAdapter, 'id' | 'mcpGateway'>,
  effectiveHome: string | undefined,
  entry: GatewayEntry = defaultGatewayEntry(),
): GatewayEntryReport | undefined {
  return withEffectiveHomeGatewayEntry(adapter, effectiveHome,
    target => ensureGatewayEntry(target, entry));
}

/** Reconcile the relocated config, including removal after the last MCP plugin
 * is uninstalled. Let syncGatewayEntry take the registry lock first. */
export function syncEffectiveHomeGatewayEntry(
  adapter: Pick<CliAdapter, 'id' | 'mcpGateway'>,
  effectiveHome: string | undefined,
  opts?: { entry?: GatewayEntry; required?: boolean },
): GatewayEntryReport | undefined {
  return withEffectiveHomeGatewayEntry(adapter, effectiveHome,
    target => syncGatewayEntry(target, { ...opts, lockConfig: true }), false);
}

function resolveAtomcodeGatewayConfigPath(env: NodeJS.ProcessEnv): string | undefined {
  // Mirror atomcodeDataDir + native atomcode: preserve literal whitespace in
  // non-blank HOME, expand exact `~` and leading `~/`, and never write to relative paths.
  const effectiveHome = env.HOME?.trim() ? env.HOME : homedir();
  const configured = env.ATOMCODE_HOME?.trim();
  if (configured) {
    if (configured === '~') {
      return isAbsolute(effectiveHome) ? join(effectiveHome, 'mcp.json') : undefined;
    }
    if (configured.startsWith('~/') || (process.platform === 'win32' && configured.startsWith('~\\'))) {
      return isAbsolute(effectiveHome) ? join(effectiveHome, configured.slice(2), 'mcp.json') : undefined;
    }
    return isAbsolute(configured) ? join(configured, 'mcp.json') : undefined;
  }
  return isAbsolute(effectiveHome) ? join(effectiveHome, '.atomcode', 'mcp.json') : undefined;
}

/**
 * Ensure `<ATOMCODE_HOME>/mcp.json` (or `<HOME>/.atomcode/mcp.json`) for a
 * managed AtomCode launch environment before spawning or reattaching.
 * Prefers the spawn-frozen gateway entry when present in `env`.
 */
export function ensureAtomcodeGatewayForEnv(
  adapter: Pick<CliAdapter, 'id' | 'mcpGateway'>,
  env: NodeJS.ProcessEnv,
  entry?: GatewayEntry,
): GatewayEntryReport | undefined {
  const spec = adapter.mcpGateway;
  if (!spec || spec.format !== 'atomcode-json') return undefined;
  const targetPath = resolveAtomcodeGatewayConfigPath(env);
  if (!targetPath) return undefined;
  const desiredEntry = entry ?? frozenAcpGatewayEntry(env);
  return ensureGatewayEntry(
    { id: adapter.id, mcpGateway: { ...spec, configPath: targetPath } },
    desiredEntry,
  );
}

export function syncAtomcodeGatewayForEnv(
  adapter: Pick<CliAdapter, 'id' | 'mcpGateway'>,
  env: NodeJS.ProcessEnv,
  opts?: { entry?: GatewayEntry; required?: boolean },
): GatewayEntryReport | undefined {
  const spec = adapter.mcpGateway;
  if (!spec || spec.format !== 'atomcode-json') return undefined;
  const targetPath = resolveAtomcodeGatewayConfigPath(env);
  if (!targetPath) return undefined;
  return syncGatewayEntry(
    { id: adapter.id, mcpGateway: { ...spec, configPath: targetPath } },
    { entry: opts?.entry ?? frozenAcpGatewayEntry(env), required: opts?.required },
  );
}

/**
 * Ensure `<ATOMCODE_HOME>/mcp.json` before spawning an `atomcode acp` process
 * when this session has an active Botmux MCP Gateway host (`REQUIRED=1`).
 */
export function ensureAtomcodeGatewayForAcpSession(
  adapter: Pick<CliAdapter, 'id' | 'mcpGateway'>,
  env: NodeJS.ProcessEnv,
  entry?: GatewayEntry,
): GatewayEntryReport | undefined {
  if (env[MCP_GATEWAY_REQUIRED_ENV] !== '1') return undefined;
  return ensureAtomcodeGatewayForEnv(adapter, env, entry);
}

/**
 * Resolve Qoder CLI's `settings.json` path from the supplied effective child
 * environment: `<QODER_CONFIG_DIR>/settings.json` when `QODER_CONFIG_DIR` is
 * non-blank, otherwise `<HOME>/.qoder/settings.json`.
 *
 * Reads strictly from `env` (never resurrecting keys stripped from `process.env`
 * by `envPolicy` or `envUnset`), rejects relative paths, and canonicalizes only
 * the parent of `<QODER_CONFIG_DIR>` so symlinked `$HOME` hosts resolve
 * consistently without dereferencing a symlinked config dir leaf.
 */
export function resolveQoderGatewayConfigPathForEnv(env: NodeJS.ProcessEnv): string | undefined {
  // Mirror qoderConfigDir + ensureAtomcodeGatewayForEnv: read strictly from the
  // supplied effective env (never resurrecting keys stripped from process.env by
  // envPolicy or envUnset) and never write to relative paths.
  const effectiveHome = resolveQoderHome(env);
  const configured = env.QODER_CONFIG_DIR?.trim();
  let dir: string;
  if (configured) {
    if (configured === '~') {
      if (!isAbsolute(effectiveHome)) return undefined;
      dir = effectiveHome;
    } else if (configured.startsWith('~/') || (process.platform === 'win32' && configured.startsWith('~\\'))) {
      if (!isAbsolute(effectiveHome)) return undefined;
      dir = resolve(effectiveHome, configured.slice(2));
    } else {
      if (!isAbsolute(configured)) return undefined;
      dir = configured;
    }
  } else {
    if (!isAbsolute(effectiveHome)) return undefined;
    dir = join(effectiveHome, QODER_DEFAULT_DIR_NAME);
  }
  return join(canonicalizeParentPreservingLeaf(dir), 'settings.json');
}

/**
 * Ensure `<QODER_CONFIG_DIR>/settings.json` (or `<HOME>/.qoder/settings.json`)
 * for a managed Qoder CLI launch environment before spawning or reattaching.
 * Reads strictly from `env` (never resurrecting stripped `process.env` keys),
 * rejects relative paths, preserves symlink fail-closed semantics, and prefers
 * the spawn-frozen gateway entry when present in `env`.
 */
export function ensureQoderGatewayForEnv(
  adapter: Pick<CliAdapter, 'id' | 'mcpGateway'>,
  env: NodeJS.ProcessEnv,
  entry?: GatewayEntry,
): GatewayEntryReport | undefined {
  const spec = adapter.mcpGateway;
  if (!spec || spec.format !== 'qoder-json') return undefined;
  const targetPath = resolveQoderGatewayConfigPathForEnv(env);
  if (!targetPath) return undefined;
  const desiredEntry = entry ?? frozenAcpGatewayEntry(env);
  return ensureGatewayEntry(
    { id: adapter.id, mcpGateway: { ...spec, configPath: targetPath } },
    desiredEntry,
  );
}

export function syncQoderGatewayForEnv(
  adapter: Pick<CliAdapter, 'id' | 'mcpGateway'>,
  env: NodeJS.ProcessEnv,
  opts?: { entry?: GatewayEntry; required?: boolean },
): GatewayEntryReport | undefined {
  const spec = adapter.mcpGateway;
  if (!spec || spec.format !== 'qoder-json') return undefined;
  const targetPath = resolveQoderGatewayConfigPathForEnv(env);
  if (!targetPath) return undefined;
  return syncGatewayEntry(
    { id: adapter.id, mcpGateway: { ...spec, configPath: targetPath } },
    { entry: opts?.entry ?? frozenAcpGatewayEntry(env), required: opts?.required },
  );
}

/**
 * Per-native-ACP-child-spawn reconcile for the long-lived Qoder runner.
 *
 * The runner keeps one framed process but releases its idle `qodercli --acp`
 * child after `idleTimeoutMs` (default 120s) and rebuilds it with
 * `session/resume` on the next turn; a connection can also be rebuilt after a
 * transport failure. Each fresh native child re-reads `settings.json`, so the
 * gateway entry must be reconciled immediately before every spawn — a single
 * pre-runner install cannot cover an entry deleted externally or a first
 * install that warned and failed. Only acts while the worker froze a live MCP
 * gateway host for this session (`BOTMUX_MCP_GATEWAY_REQUIRED=1`), and reuses
 * the frozen install entry so the rebuilt config matches the worker's.
 */
export function ensureQoderGatewayForAcpSession(
  adapter: Pick<CliAdapter, 'id' | 'mcpGateway'>,
  env: NodeJS.ProcessEnv,
  entry?: GatewayEntry,
): GatewayEntryReport | undefined {
  if (env[MCP_GATEWAY_REQUIRED_ENV] !== '1') return undefined;
  return ensureQoderGatewayForEnv(adapter, env, entry);
}

/**
 * Build the stdio ACP `mcpServers` entry for Botmux's live session MCP Gateway
 * when the worker froze a gateway host for this session (`BOTMUX_MCP_GATEWAY_REQUIRED=1`).
 */
export function resolveFrozenAcpGatewayServer(env: NodeJS.ProcessEnv): {
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
} | undefined {
  if (env[MCP_GATEWAY_REQUIRED_ENV] !== '1') return undefined;
  const entry = frozenAcpGatewayEntry(env);
  return {
    name: 'botmux',
    command: entry.command,
    args: [...entry.args],
    env: [{ name: MCP_GATEWAY_OWNER_ENV, value: '1' }],
  };
}
