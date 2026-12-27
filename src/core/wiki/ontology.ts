import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
  type Dirent,
} from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { sanitizeWikiSingleLine } from './inbox-format.js';
import {
  WIKI_DIR_TO_PAGE_TYPE,
  WIKI_PAGE_STATUSES,
  type WikiPageStatus,
} from './types.js';

export const WIKI_ONTOLOGY_SCHEMA_VERSION = 1 as const;

export const WIKI_ONTOLOGY_CLASSIFICATIONS = [
  'public',
  'internal',
  'confidential',
  'secret',
] as const;

export type WikiOntologyClassification = (typeof WIKI_ONTOLOGY_CLASSIFICATIONS)[number];

export const WIKI_ONTOLOGY_DEFAULT_CLASSIFICATION: WikiOntologyClassification = 'internal';
export const WIKI_ONTOLOGY_MAX_HOPS = 2;
export const WIKI_ONTOLOGY_DEFAULT_MAX_FILE_BYTES = 256 * 1024;
export const WIKI_ONTOLOGY_MAX_ENTITIES = 10_000;
export const WIKI_ONTOLOGY_MAX_RELATIONS = 50_000;
export const WIKI_ONTOLOGY_DEFAULT_QUERY_LIMIT = 20;
export const WIKI_ONTOLOGY_MAX_QUERY_LIMIT = 100;
export const WIKI_ONTOLOGY_DEFAULT_GRAPH_NODE_LIMIT = 40;
export const WIKI_ONTOLOGY_DEFAULT_GRAPH_EDGE_LIMIT = 80;
export const WIKI_ONTOLOGY_MAX_GRAPH_NODE_LIMIT = 200;
export const WIKI_ONTOLOGY_MAX_GRAPH_EDGE_LIMIT = 400;

const CLASSIFICATION_RANK: Readonly<Record<WikiOntologyClassification, number>> = {
  public: 0,
  internal: 1,
  confidential: 2,
  secret: 3,
};

const STATUS_RANK: Readonly<Record<WikiPageStatus, number>> = {
  active: 0,
  deprecated: 1,
  superseded: 2,
};

const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SLUG_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const ENTITY_ID_RE = /^([a-z][a-z0-9_-]{0,63}):([a-z0-9][a-z0-9._-]{0,127})$/;
const SAFE_LEDGER_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.ya?ml$/i;
const YAML_EXT_RE = /\.ya?ml$/i;
const SCHEMA_FILENAME_VARIANT_RE = /^schema\.ya?ml$/i;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const URI_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const MAX_TITLE_CHARS = 256;
const MAX_FACT_CHARS = 2048;
const MAX_FACT_LINES = 3;
const MAX_ALIAS_CHARS = 128;
const MAX_ALIASES_PER_ENTITY = 32;
const MAX_SOURCES_PER_ITEM = 32;
const MAX_SOURCE_CHARS = 512;
const MAX_QUALIFIER_CHARS = 256;
const MAX_ACL_SCOPES = 32;
const MAX_ACL_SCOPE_CHARS = 128;
const MAX_PROPS_KEYS = 64;
const MAX_PROP_DEPTH = 4;

export interface WikiOntologySecurityLabel {
  classification: WikiOntologyClassification;
  aclScopes: string[];
  fieldOverrides: Record<string, WikiOntologyClassification>;
  /**
   * `false` when the raw YAML `security` block had any schema/type violation.
   * Principal visibility checks and shared index compilation MUST fail-closed
   * whenever `valid === false` (never falling back to unrestricted defaults).
   */
  valid?: boolean;
}

export interface WikiOntologySchema {
  version: typeof WIKI_ONTOLOGY_SCHEMA_VERSION;
  updated?: string;
  entityTypes: string[];
  relationTypes: string[];
  entityFiles: string[];
  relationFiles: string[];
}

export interface WikiOntologyEntity {
  id: string;
  type: string;
  title: string;
  fact?: string;
  aliases: string[];
  status: WikiPageStatus;
  supersededBy?: string;
  page?: string;
  sources: string[];
  updated?: string;
  props: Record<string, unknown>;
  security: WikiOntologySecurityLabel;
  sourceFile: string;
}

export interface WikiOntologyRelation {
  s: string;
  r: string;
  t: string;
  qualifier?: string;
  weight?: number;
  validFrom?: string;
  validUntil?: string;
  sources: string[];
  updated?: string;
  security: WikiOntologySecurityLabel;
  sourceFile: string;
}

export interface WikiOntologyReadPrincipal {
  maxClassification?: WikiOntologyClassification;
  scopes?: readonly string[];
}

export interface WikiOntologyProjectedEntity {
  id: string;
  type: string;
  title: string;
  fact?: string;
  aliases: string[];
  status: WikiPageStatus;
  supersededBy?: string;
  page?: string;
  sources: string[];
  updated?: string;
  props: Record<string, unknown>;
  classification: WikiOntologyClassification;
  aclScopes: string[];
  redactedFields: string[];
  sourceFile: string;
}

export interface WikiOntologyProjectedRelation {
  s: string;
  r: string;
  t: string;
  qualifier?: string;
  weight?: number;
  validFrom?: string;
  validUntil?: string;
  sources: string[];
  updated?: string;
  classification: WikiOntologyClassification;
  aclScopes: string[];
  sourceFile: string;
}

export interface WikiOntologyIssue {
  file?: string;
  code: string;
  message: string;
}

export interface WikiOntologyYamlFile {
  relPath: string;
  absPath: string;
  content: string;
}

export interface WikiOntologyInspection {
  present: boolean;
  schema?: WikiOntologySchema;
  entities: WikiOntologyEntity[];
  relations: WikiOntologyRelation[];
  yamlFiles: WikiOntologyYamlFile[];
  errors: WikiOntologyIssue[];
  warnings: string[];
}

export interface WikiOntologyQueryOptions {
  query?: string;
  type?: string;
  status?: WikiPageStatus;
  principal?: WikiOntologyReadPrincipal;
  limit?: number;
  maxFileBytes?: number;
}

export interface WikiOntologyQueryHit {
  entity: WikiOntologyProjectedEntity;
  score: number;
  matchedBy: string[];
}

export interface WikiOntologyQueryResult {
  present: boolean;
  root: string;
  query: string;
  totalMatched: number;
  truncated: boolean;
  hiddenByPrincipal: number;
  hits: WikiOntologyQueryHit[];
  errors: string[];
}

export interface WikiOntologyGraphOptions {
  hops?: number;
  relationTypes?: readonly string[];
  principal?: WikiOntologyReadPrincipal;
  maxNodes?: number;
  maxEdges?: number;
  maxFileBytes?: number;
}

export interface WikiOntologyGraphResult {
  present: boolean;
  root: string;
  seedQuery: string;
  hops: number;
  seeds: string[];
  nodes: WikiOntologyProjectedEntity[];
  edges: WikiOntologyProjectedRelation[];
  truncated: boolean;
  hiddenByPrincipal: number;
  errors: string[];
}

export interface WikiOntologyTracePageProvenance {
  relPath: string;
  title?: string;
  type?: string;
  updated?: string;
  status?: WikiPageStatus;
  supersededBy?: string;
  sources: string[];
  exists: boolean;
  /** Present when the regular page exists but its bounded content read failed. */
  readError?: string;
}

export interface WikiOntologyTraceResult {
  present: boolean;
  root: string;
  target: string;
  resolvedKind: 'entity' | 'page' | 'not_found' | 'denied';
  entity?: WikiOntologyProjectedEntity;
  supersessionChain: string[];
  page?: WikiOntologyTracePageProvenance;
  linkedEntities: WikiOntologyProjectedEntity[];
  relations: WikiOntologyProjectedRelation[];
  allSources: string[];
  errors: string[];
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toPosix(pathStr: string): string {
  return pathStr.split(sep).join('/');
}

function isPathInsideRoot(candidateAbs: string, rootAbs: string): boolean {
  const rel = relative(rootAbs, candidateAbs);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../')) {
    return false;
  }
  return !isAbsolute(rel);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isValidCalendarIsoDate(value: string): boolean {
  const match = ISO_DATE_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

function normalizeAliasKey(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').toLowerCase();
}

function validateBoundedSingleLine(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (CONTROL_CHAR_RE.test(value)) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxChars) return undefined;
  return trimmed;
}

function validateBoundedFact(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) return undefined;
  const normalized = value.replace(/\r\n?/g, '\n').trim();
  if (normalized.length === 0 || normalized.length > MAX_FACT_CHARS) return undefined;
  const lines = normalized.split('\n');
  if (lines.length > MAX_FACT_LINES) return undefined;
  return normalized;
}

function isWikiOntologyClassification(value: unknown): value is WikiOntologyClassification {
  return typeof value === 'string' && (WIKI_ONTOLOGY_CLASSIFICATIONS as readonly string[]).includes(value);
}

function isWikiPageStatus(value: unknown): value is WikiPageStatus {
  return typeof value === 'string' && (WIKI_PAGE_STATUSES as readonly string[]).includes(value);
}

function isSafeFormalPageRelPath(raw: string): boolean {
  if (raw.length === 0 || raw.length > 512) return false;
  if (CONTROL_CHAR_RE.test(raw)) return false;
  if (raw.startsWith('/') || raw.includes('\\') || WINDOWS_DRIVE_RE.test(raw) || URI_SCHEME_RE.test(raw)) {
    return false;
  }
  if (raw.includes('#') || raw.includes('?')) return false;
  const segments = raw.split('/');
  if (segments.length < 2) return false;
  if (segments.some((seg) => seg.length === 0 || seg === '.' || seg === '..')) {
    return false;
  }
  const topDir = segments[0]!;
  if (!Object.hasOwn(WIKI_DIR_TO_PAGE_TYPE, topDir)) return false;
  return raw.endsWith('.md');
}

function sanitizePropValue(value: unknown, depth: number): { ok: true; value: unknown } | { ok: false; error: string } {
  if (depth > MAX_PROP_DEPTH) {
    return { ok: false, error: `nested depth exceeds maximum (${MAX_PROP_DEPTH})` };
  }
  if (value === null || typeof value === 'boolean') {
    return { ok: true, value };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return { ok: false, error: 'non-finite numeric value is not allowed' };
    }
    return { ok: true, value: Object.is(value, -0) ? 0 : value };
  }
  if (typeof value === 'string') {
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value) || value.length > MAX_FACT_CHARS) {
      return { ok: false, error: 'string value contains control chars or exceeds size budget' };
    }
    return { ok: true, value };
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_PROPS_KEYS) {
      return { ok: false, error: `array length exceeds maximum (${MAX_PROPS_KEYS})` };
    }
    const out: unknown[] = [];
    for (const item of value) {
      const checked = sanitizePropValue(item, depth + 1);
      if (!checked.ok) return checked;
      out.push(checked.value);
    }
    return { ok: true, value: out };
  }
  if (isPlainRecord(value)) {
    const keys = Object.keys(value);
    if (keys.length > MAX_PROPS_KEYS) {
      return { ok: false, error: `object key count exceeds maximum (${MAX_PROPS_KEYS})` };
    }
    const out: Record<string, unknown> = Object.create(null);
    for (const key of keys) {
      if (FORBIDDEN_RECORD_KEYS.has(key) || !validateBoundedSingleLine(key, 128)) {
        return { ok: false, error: `forbidden or invalid property key "${key}"` };
      }
      const checked = sanitizePropValue(value[key], depth + 1);
      if (!checked.ok) return checked;
      out[key] = checked.value;
    }
    return { ok: true, value: Object.assign({}, out) };
  }
  return { ok: false, error: `unsupported property type (${typeof value})` };
}

function parseSecurityLabel(
  raw: unknown,
  relFile: string,
  contextLabel: string,
  allowFieldOverrides: boolean,
  pushError: (message: string, code: string, file?: string) => void,
): WikiOntologySecurityLabel {
  const defaultLabel: WikiOntologySecurityLabel = {
    classification: WIKI_ONTOLOGY_DEFAULT_CLASSIFICATION,
    aclScopes: [],
    fieldOverrides: {},
    valid: true,
  };
  if (raw === undefined) {
    return defaultLabel;
  }
  if (!isPlainRecord(raw)) {
    pushError(`Gate 6: ${relFile}: ${contextLabel} "security" must be a mapping object`, 'gate_6', relFile);
    return {
      classification: 'secret',
      aclScopes: [],
      fieldOverrides: {},
      valid: false,
    };
  }

  let valid = true;
  const recordSecurityError = (message: string): void => {
    valid = false;
    pushError(message, 'gate_6', relFile);
  };

  const allowedKeys = allowFieldOverrides
    ? new Set(['classification', 'acl_scopes', 'field_overrides'])
    : new Set(['classification', 'acl_scopes']);
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_RECORD_KEYS.has(key) || !allowedKeys.has(key)) {
      recordSecurityError(`Gate 6: ${relFile}: ${contextLabel} "security" has unsupported key "${key}"`);
    }
  }

  let classification: WikiOntologyClassification = WIKI_ONTOLOGY_DEFAULT_CLASSIFICATION;
  if (raw.classification !== undefined) {
    if (!isWikiOntologyClassification(raw.classification)) {
      recordSecurityError(
        `Gate 6: ${relFile}: ${contextLabel} "security.classification" must be one of: ${WIKI_ONTOLOGY_CLASSIFICATIONS.join(', ')}`,
      );
    } else {
      classification = raw.classification;
    }
  }

  const aclScopes: string[] = [];
  if (raw.acl_scopes !== undefined) {
    if (!Array.isArray(raw.acl_scopes) || raw.acl_scopes.length > MAX_ACL_SCOPES) {
      recordSecurityError(
        `Gate 6: ${relFile}: ${contextLabel} "security.acl_scopes" must be an array of at most ${MAX_ACL_SCOPES} scopes`,
      );
    } else {
      const seenScopes = new Set<string>();
      for (const entry of raw.acl_scopes) {
        const scope = validateBoundedSingleLine(entry, MAX_ACL_SCOPE_CHARS);
        if (!scope) {
          recordSecurityError(
            `Gate 6: ${relFile}: ${contextLabel} "security.acl_scopes" entries must be non-empty single-line strings`,
          );
          continue;
        }
        if (seenScopes.has(scope)) {
          recordSecurityError(
            `Gate 6: ${relFile}: ${contextLabel} duplicate scope "${scope}" in "security.acl_scopes"`,
          );
          continue;
        }
        seenScopes.add(scope);
        aclScopes.push(scope);
      }
    }
  }

  const fieldOverrides: Record<string, WikiOntologyClassification> = {};
  if (allowFieldOverrides && raw.field_overrides !== undefined) {
    if (!isPlainRecord(raw.field_overrides)) {
      recordSecurityError(
        `Gate 6: ${relFile}: ${contextLabel} "security.field_overrides" must be a mapping object`,
      );
    } else {
      const keys = Object.keys(raw.field_overrides);
      if (keys.length > MAX_PROPS_KEYS) {
        recordSecurityError(
          `Gate 6: ${relFile}: ${contextLabel} "security.field_overrides" exceeds ${MAX_PROPS_KEYS} entries`,
        );
      }
      for (const key of keys) {
        if (FORBIDDEN_RECORD_KEYS.has(key) || !validateBoundedSingleLine(key, 128)) {
          recordSecurityError(
            `Gate 6: ${relFile}: ${contextLabel} forbidden or invalid field_overrides key "${key}"`,
          );
          continue;
        }
        const level = raw.field_overrides[key];
        if (!isWikiOntologyClassification(level)) {
          recordSecurityError(
            `Gate 6: ${relFile}: ${contextLabel} "security.field_overrides.${key}" must be a valid classification`,
          );
          continue;
        }
        fieldOverrides[key] = level;
      }
    }
  }

  return {
    classification: valid ? classification : 'secret',
    aclScopes,
    fieldOverrides,
    valid,
  };
}

function parseOptionalSources(
  raw: unknown,
  relFile: string,
  contextLabel: string,
  pushError: (message: string, code: string, file?: string) => void,
): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_SOURCES_PER_ITEM) {
    pushError(
      `Gate 6: ${relFile}: ${contextLabel} "sources" must be an array of at most ${MAX_SOURCES_PER_ITEM} non-empty strings`,
      'gate_6',
      relFile,
    );
    return [];
  }
  const sources: string[] = [];
  for (const entry of raw) {
    const cleaned = validateBoundedSingleLine(entry, MAX_SOURCE_CHARS);
    if (!cleaned) {
      pushError(
        `Gate 6: ${relFile}: ${contextLabel} "sources" entries must be bounded non-empty single-line strings`,
        'gate_6',
        relFile,
      );
      continue;
    }
    sources.push(cleaned);
  }
  return sources;
}

function readRegularFileNoFollowBounded(
  absPath: string,
  maxFileBytes: number,
): { ok: true; content: string } | { ok: false; reason: 'too_large' | 'unreadable' } {
  let fd: number;
  try {
    fd = openSync(
      absPath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: 'unreadable' };
    if (st.size > maxFileBytes) return { ok: false, reason: 'too_large' };
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(64 * 1024, maxFileBytes + 1);
    const scratch = Buffer.allocUnsafe(chunkSize);
    for (;;) {
      const remaining = maxFileBytes + 1 - total;
      const n = readSync(fd, scratch, 0, Math.min(chunkSize, remaining), null);
      if (n <= 0) break;
      total += n;
      if (total > maxFileBytes) return { ok: false, reason: 'too_large' };
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
    return { ok: true, content: Buffer.concat(chunks, total).toString('utf8') };
  } catch {
    return { ok: false, reason: 'unreadable' };
  } finally {
    closeSync(fd);
  }
}

function parseYamlSafe(content: string): { ok: true; data: unknown } | { ok: false; error: string } {
  try {
    const data = parseYaml(content, { uniqueKeys: true, maxAliasCount: 32 });
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Inspects and deterministically validates an optional `<wikiDir>/ledger/`
 * relational ontology directory (Gate 6).
 *
 * When `<wikiDir>/ledger` does not exist, returns `{ present: false, ... }`
 * with zero errors. A ledger without a top-level schema also has
 * `present: false` (Gate 6 remains disabled), but its regular YAML files are
 * still returned for Gate 4/5 content scanning; scan failures use Gate 4.
 */
export function inspectWikiOntologyLedger(
  canonicalRoot: string,
  opts?: {
    formalPageSet?: ReadonlySet<string>;
    maxFileBytes?: number;
    crossPage?: boolean;
  },
): WikiOntologyInspection {
  const maxFileBytes =
    typeof opts?.maxFileBytes === 'number' && Number.isFinite(opts.maxFileBytes) && opts.maxFileBytes > 0
      ? Math.floor(opts.maxFileBytes)
      : WIKI_ONTOLOGY_DEFAULT_MAX_FILE_BYTES;
  const crossPage = opts?.crossPage !== false;
  const errors: WikiOntologyIssue[] = [];
  const warnings: string[] = [];
  const yamlFiles: WikiOntologyYamlFile[] = [];
  const entities: WikiOntologyEntity[] = [];
  const relations: WikiOntologyRelation[] = [];

  const pushError = (message: string, code: string, file?: string): void => {
    errors.push({ ...(file ? { file } : {}), code, message });
  };

  const ledgerAbs = join(canonicalRoot, 'ledger');
  let ledgerSt: ReturnType<typeof lstatSync> | undefined;
  try {
    ledgerSt = lstatSync(ledgerAbs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { present: false, entities, relations, yamlFiles, errors, warnings };
    }
    pushError(
      `Gate 6: unable to inspect ledger directory: ${err instanceof Error ? err.message : String(err)}`,
      'gate_6',
      'ledger',
    );
    return { present: true, entities, relations, yamlFiles, errors, warnings };
  }

  if (ledgerSt.isSymbolicLink()) {
    pushError('Gate 6: symlinked ledger directory is forbidden inside wiki: ledger', 'gate_6', 'ledger');
    return { present: true, entities, relations, yamlFiles, errors, warnings };
  }
  if (!ledgerSt.isDirectory()) {
    return { present: false, entities, relations, yamlFiles, errors, warnings };
  }

  let canonicalLedger: string;
  try {
    canonicalLedger = realpathSync(ledgerAbs);
  } catch (err) {
    pushError(
      `Gate 6: unable to resolve ledger directory: ${err instanceof Error ? err.message : String(err)}`,
      'gate_6',
      'ledger',
    );
    return { present: true, entities, relations, yamlFiles, errors, warnings };
  }
  if (!isPathInsideRoot(canonicalLedger, canonicalRoot)) {
    pushError('Gate 6: ledger directory resolves outside wiki root', 'gate_6', 'ledger');
    return { present: true, entities, relations, yamlFiles, errors, warnings };
  }

  // Gate 6 opt-in boundary: only a top-level schema (or a case/extension
  // variant rejected below) enables ontology structure validation. This flag
  // deliberately does NOT control the YAML content walk: Gate 4/5 must scan
  // every regular YAML file even when the ontology itself is disabled.
  let topLedgerEntries;
  try {
    topLedgerEntries = readdirSync(canonicalLedger, { withFileTypes: true });
  } catch {
    pushError('Gate 6: unable to read ledger directory: ledger', 'gate_6', 'ledger');
    return { present: true, entities, relations, yamlFiles, errors, warnings };
  }
  topLedgerEntries.sort((a, b) => compareAscii(a.name, b.name));
  const exactSchemaEntry = topLedgerEntries.find((entry) => entry.name === 'schema.yaml');
  const variantSchemaEntries = topLedgerEntries.filter(
    (entry) => entry.name !== 'schema.yaml' && SCHEMA_FILENAME_VARIANT_RE.test(entry.name),
  );
  const ontologyEnabled = Boolean(exactSchemaEntry || variantSchemaEntries.length > 0);
  const directorySnapshots = new Map<string, string>();
  const snapshotDirectoryEntries = (entries: readonly Dirent[]): string => {
    return [...entries]
      .sort((a, b) => compareAscii(a.name, b.name))
      .filter((entry) =>
        ontologyEnabled
        || entry.isDirectory()
        || (entry.isFile() && (YAML_EXT_RE.test(entry.name) || SCHEMA_FILENAME_VARIANT_RE.test(entry.name))))
      .map((entry) => {
        const kind = entry.isDirectory() ? 'dir' : entry.isFile() ? 'file' : entry.isSymbolicLink() ? 'link' : 'other';
        return `${entry.name}\0${kind}`;
      })
      .join('\n');
  };

  // Walk ALL files under ledger/ recursively so symlinks/non-regular files are caught
  // and EVERY .yaml/.yml (case-insensitive) file is collected for Gate 4 (secret) & Gate 5 (privacy) scans.
  const discoveredYamlByRel = new Map<string, WikiOntologyYamlFile>();
  const unreadableYamlRels = new Set<string>();

  const walkLedgerDir = (dirAbs: string, entriesSnapshot?: Dirent[]): void => {
    let entries = entriesSnapshot;
    if (entries === undefined) {
      try {
        entries = readdirSync(dirAbs, { withFileTypes: true });
      } catch {
        const relDir = toPosix(relative(canonicalRoot, dirAbs));
        if (ontologyEnabled) {
          pushError(`Gate 6: unable to read ledger directory: ${relDir}`, 'gate_6', relDir);
        } else {
          pushError(`Gate 4: unable to scan ledger directory for YAML content: ${relDir}`, 'gate_4', relDir);
        }
        return;
      }
    }
    entries.sort((a, b) => compareAscii(a.name, b.name));
    directorySnapshots.set(dirAbs, snapshotDirectoryEntries(entries));
    for (const entry of entries) {
      const absPath = join(dirAbs, entry.name);
      const relPath = toPosix(relative(canonicalRoot, absPath));
      if (entry.isSymbolicLink()) {
        if (ontologyEnabled) {
          pushError(`Gate 6: symlink is forbidden inside wiki ledger: ${relPath}`, 'gate_6', relPath);
        }
        continue;
      }
      if (entry.isDirectory()) {
        let realChild: string;
        try {
          realChild = realpathSync(absPath);
        } catch {
          if (ontologyEnabled) {
            pushError(`Gate 6: unable to resolve ledger subdirectory: ${relPath}`, 'gate_6', relPath);
          } else {
            pushError(`Gate 4: unable to resolve ledger directory for YAML scanning: ${relPath}`, 'gate_4', relPath);
          }
          continue;
        }
        if (!isPathInsideRoot(realChild, canonicalLedger)) {
          if (ontologyEnabled) {
            pushError(`Gate 6: ledger subdirectory escapes ledger root: ${relPath}`, 'gate_6', relPath);
          }
          continue;
        }
        walkLedgerDir(absPath);
        continue;
      }
      if (!entry.isFile()) {
        if (ontologyEnabled) {
          pushError(`Gate 6: non-regular file is forbidden inside wiki ledger: ${relPath}`, 'gate_6', relPath);
        }
        continue;
      }
      if (YAML_EXT_RE.test(entry.name)) {
        const bounded = readRegularFileNoFollowBounded(absPath, maxFileBytes);
        if (!bounded.ok) {
          unreadableYamlRels.add(relPath);
          if (ontologyEnabled) {
            if (bounded.reason === 'too_large') {
              pushError(
                `Gate 6: ${relPath} exceeds ${maxFileBytes}-byte file size limit`,
                'gate_6',
                relPath,
              );
            } else {
              pushError(`Gate 6: ${relPath}: unable to read regular YAML file`, 'gate_6', relPath);
            }
          } else if (bounded.reason === 'too_large') {
            pushError(
              `Gate 4: ${relPath} exceeds ${maxFileBytes}-byte file size limit; YAML content was not scanned`,
              'gate_4',
              relPath,
            );
          } else {
            pushError(`Gate 4: ${relPath}: unable to read regular YAML file for content scanning`, 'gate_4', relPath);
          }
          continue;
        }
        const fileObj: WikiOntologyYamlFile = { relPath, absPath, content: bounded.content };
        yamlFiles.push(fileObj);
        discoveredYamlByRel.set(relPath, fileObj);
      }
    }
  };

  walkLedgerDir(canonicalLedger, topLedgerEntries);

  // The opt-in decision and the walk must use one directory generation. If a
  // schema or YAML file appears/disappears during traversal, fail this run
  // instead of returning a clean report from a snapshot that no longer exists.
  let currentTopEntries: Dirent[] | undefined;
  let directoryChanged = false;
  // Require two consecutive matching generations: a writer may publish a new
  // entry immediately after the first verification readdir returns.
  for (let pass = 0; pass < 2 && !directoryChanged; pass += 1) {
    for (const [dirAbs, before] of directorySnapshots) {
      try {
        const currentEntries = readdirSync(dirAbs, { withFileTypes: true });
        currentEntries.sort((a, b) => compareAscii(a.name, b.name));
        if (dirAbs === canonicalLedger) currentTopEntries = currentEntries;
        if (snapshotDirectoryEntries(currentEntries) !== before) {
          directoryChanged = true;
          break;
        }
      } catch {
        directoryChanged = true;
        break;
      }
    }
  }
  if (directoryChanged) {
    const schemaAppeared = currentTopEntries?.some(
      (entry) => entry.name === 'schema.yaml' || SCHEMA_FILENAME_VARIANT_RE.test(entry.name),
    ) === true;
    const present = ontologyEnabled || schemaAppeared;
    pushError(
      `${present ? 'Gate 6' : 'Gate 4'}: ledger directory changed during inspection; retry wiki lint`,
      present ? 'gate_6' : 'gate_4',
      'ledger',
    );
    return { present, entities: [], relations: [], yamlFiles, errors, warnings: [] };
  }

  if (!ontologyEnabled) {
    return { present: false, entities, relations, yamlFiles, errors, warnings };
  }

  // Enforce exact lowercase `ledger/schema.yaml` schema filename policy across case-sensitive & case-insensitive FS.
  const schemaRel = 'ledger/schema.yaml';
  const schemaFile = discoveredYamlByRel.get(schemaRel);
  if (!schemaFile) {
    if (variantSchemaEntries.length > 0) {
      const found = variantSchemaEntries.map((entry) => `ledger/${entry.name}`).join(', ');
      pushError(
        `Gate 6: ontology schema must be named lowercase "${schemaRel}" (found ${found})`,
        'gate_6',
        schemaRel,
      );
    } else if (!unreadableYamlRels.has(schemaRel)) {
      pushError('Gate 6: ledger directory is missing required ledger/schema.yaml', 'gate_6', schemaRel);
    }
    return { present: true, entities, relations, yamlFiles, errors, warnings };
  }

  const parsedSchema = parseYamlSafe(schemaFile.content);
  if (!parsedSchema.ok || !isPlainRecord(parsedSchema.data)) {
    pushError(
      `Gate 6: ${schemaRel}: ${parsedSchema.ok ? 'schema must be a YAML mapping object' : `invalid YAML: ${parsedSchema.error}`}`,
      'gate_6',
      schemaRel,
    );
    return { present: true, entities, relations, yamlFiles, errors, warnings };
  }

  const rawSchema = parsedSchema.data;
  const ALLOWED_SCHEMA_KEYS = new Set([
    'version',
    'updated',
    'entity_types',
    'relation_types',
    'entity_files',
    'relation_files',
  ]);
  for (const key of Object.keys(rawSchema)) {
    if (FORBIDDEN_RECORD_KEYS.has(key) || !ALLOWED_SCHEMA_KEYS.has(key)) {
      pushError(`Gate 6: ${schemaRel}: unsupported schema key "${key}"`, 'gate_6', schemaRel);
    }
  }

  if (rawSchema.version !== WIKI_ONTOLOGY_SCHEMA_VERSION) {
    pushError(
      `Gate 6: ${schemaRel}: "version" must be ${WIKI_ONTOLOGY_SCHEMA_VERSION} (got ${JSON.stringify(rawSchema.version)})`,
      'gate_6',
      schemaRel,
    );
  }

  let schemaUpdated: string | undefined;
  if (rawSchema.updated !== undefined) {
    if (typeof rawSchema.updated !== 'string' || !isValidCalendarIsoDate(rawSchema.updated.trim())) {
      pushError(`Gate 6: ${schemaRel}: optional "updated" must be a valid YYYY-MM-DD date`, 'gate_6', schemaRel);
    } else {
      schemaUpdated = rawSchema.updated.trim();
    }
  }

  const parseSlugList = (field: string, requiredNonEmpty: boolean): string[] => {
    const raw = rawSchema[field];
    if (!Array.isArray(raw)) {
      pushError(`Gate 6: ${schemaRel}: "${field}" must be an array of lowercase slugs`, 'gate_6', schemaRel);
      return [];
    }
    if (requiredNonEmpty && raw.length === 0) {
      pushError(`Gate 6: ${schemaRel}: "${field}" must not be empty`, 'gate_6', schemaRel);
      return [];
    }
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
      if (typeof item !== 'string' || !SLUG_RE.test(item)) {
        pushError(
          `Gate 6: ${schemaRel}: "${field}" contains invalid slug ${JSON.stringify(item)} (expected ${SLUG_RE.source})`,
          'gate_6',
          schemaRel,
        );
        continue;
      }
      if (seen.has(item)) {
        pushError(`Gate 6: ${schemaRel}: duplicate entry "${item}" in "${field}"`, 'gate_6', schemaRel);
        continue;
      }
      seen.add(item);
      out.push(item);
    }
    return out;
  };

  const parseLedgerFileList = (field: string, optional: boolean): string[] => {
    const raw = rawSchema[field];
    if (optional && raw === undefined) return [];
    if (!Array.isArray(raw)) {
      pushError(`Gate 6: ${schemaRel}: "${field}" must be an array of YAML filenames`, 'gate_6', schemaRel);
      return [];
    }
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
      if (typeof item !== 'string' || !SAFE_LEDGER_FILENAME_RE.test(item) || SCHEMA_FILENAME_VARIANT_RE.test(item)) {
        pushError(
          `Gate 6: ${schemaRel}: "${field}" contains invalid ledger filename ${JSON.stringify(item)}`,
          'gate_6',
          schemaRel,
        );
        continue;
      }
      const key = item.toLowerCase();
      if (seen.has(key)) {
        pushError(`Gate 6: ${schemaRel}: duplicate filename "${item}" in "${field}"`, 'gate_6', schemaRel);
        continue;
      }
      seen.add(key);
      out.push(item);
    }
    return out;
  };

  const entityTypes = parseSlugList('entity_types', true);
  const relationTypes = parseSlugList('relation_types', false);
  const entityFiles = parseLedgerFileList('entity_files', false);
  const relationFiles = parseLedgerFileList('relation_files', true);

  const entityTypeSet = new Set(entityTypes);
  const relationTypeSet = new Set(relationTypes);
  const declaredFileSet = new Set<string>([schemaRel]);

  const relationFileLowerSet = new Set(relationFiles.map((name) => name.toLowerCase()));
  const overlapFiles = entityFiles.filter((name) => relationFileLowerSet.has(name.toLowerCase()));
  for (const name of overlapFiles) {
    pushError(
      `Gate 6: ${schemaRel}: "${name}" cannot be listed in both entity_files and relation_files`,
      'gate_6',
      schemaRel,
    );
  }

  const schema: WikiOntologySchema = {
    version: WIKI_ONTOLOGY_SCHEMA_VERSION,
    ...(schemaUpdated ? { updated: schemaUpdated } : {}),
    entityTypes,
    relationTypes,
    entityFiles,
    relationFiles,
  };

  // Parse entity files
  const entityById = new Map<string, WikiOntologyEntity>();
  const ALLOWED_ENTITY_KEYS = new Set([
    'id',
    'type',
    'title',
    'fact',
    'aliases',
    'status',
    'superseded_by',
    'page',
    'sources',
    'updated',
    'props',
    'security',
  ]);

  for (const filename of entityFiles) {
    const relPath = `ledger/${filename}`;
    declaredFileSet.add(relPath);
    const fileObj = discoveredYamlByRel.get(relPath);
    if (!fileObj) {
      if (!unreadableYamlRels.has(relPath)) {
        pushError(`Gate 6: ${schemaRel}: declared entity file does not exist: ${relPath}`, 'gate_6', schemaRel);
      }
      continue;
    }

    const parsed = parseYamlSafe(fileObj.content);
    if (!parsed.ok || !isPlainRecord(parsed.data)) {
      pushError(
        `Gate 6: ${relPath}: ${parsed.ok ? 'entity file must be a YAML mapping with "entities" array' : `invalid YAML: ${parsed.error}`}`,
        'gate_6',
        relPath,
      );
      continue;
    }

    const rawList = parsed.data.entities;
    if (!Array.isArray(rawList)) {
      pushError(`Gate 6: ${relPath}: missing required "entities" array`, 'gate_6', relPath);
      continue;
    }

    for (let idx = 0; idx < rawList.length; idx += 1) {
      if (entities.length >= WIKI_ONTOLOGY_MAX_ENTITIES) {
        pushError(
          `Gate 6: ${relPath}: total ledger entities exceed hard limit (${WIKI_ONTOLOGY_MAX_ENTITIES})`,
          'gate_6',
          relPath,
        );
        break;
      }
      const rawEntry = rawList[idx];
      const ctxLabel = `entities[${idx}]`;
      if (!isPlainRecord(rawEntry)) {
        pushError(`Gate 6: ${relPath}: ${ctxLabel} must be a mapping object`, 'gate_6', relPath);
        continue;
      }

      // Reserve unknown top-level keys only when explicitly forbidden; allow extra flat metadata ONLY inside `props`
      for (const key of Object.keys(rawEntry)) {
        if (FORBIDDEN_RECORD_KEYS.has(key) || !ALLOWED_ENTITY_KEYS.has(key)) {
          pushError(
            `Gate 6: ${relPath}: ${ctxLabel} has unsupported key "${key}" (store custom attributes under "props")`,
            'gate_6',
            relPath,
          );
        }
      }

      const rawId = typeof rawEntry.id === 'string' ? rawEntry.id.trim() : '';
      const idMatch = ENTITY_ID_RE.exec(rawId);
      if (!idMatch) {
        pushError(
          `Gate 6: ${relPath}: ${ctxLabel} "id" must match "<type>:<slug>" (got ${JSON.stringify(rawEntry.id)})`,
          'gate_6',
          relPath,
        );
        continue;
      }
      const idPrefix = idMatch[1]!;

      const rawType = typeof rawEntry.type === 'string' ? rawEntry.type.trim() : '';
      if (!entityTypeSet.has(rawType)) {
        pushError(
          `Gate 6: ${relPath}: ${ctxLabel} (${rawId}) "type" ${JSON.stringify(rawEntry.type)} is not declared in ledger/schema.yaml`,
          'gate_6',
          relPath,
        );
      } else if (idPrefix !== rawType) {
        pushError(
          `Gate 6: ${relPath}: ${ctxLabel} (${rawId}) "id" prefix "${idPrefix}" does not match "type" "${rawType}"`,
          'gate_6',
          relPath,
        );
      }

      if (entityById.has(rawId)) {
        pushError(
          `Gate 6: ${relPath}: duplicate entity id "${rawId}" (already defined in ${entityById.get(rawId)!.sourceFile})`,
          'gate_6',
          relPath,
        );
        continue;
      }

      const title = validateBoundedSingleLine(rawEntry.title, MAX_TITLE_CHARS);
      if (!title) {
        pushError(
          `Gate 6: ${relPath}: ${ctxLabel} (${rawId}) "title" must be a bounded non-empty single-line string`,
          'gate_6',
          relPath,
        );
      }

      let fact: string | undefined;
      if (rawEntry.fact !== undefined) {
        const cleanedFact = validateBoundedFact(rawEntry.fact);
        if (!cleanedFact) {
          pushError(
            `Gate 6: ${relPath}: ${ctxLabel} (${rawId}) "fact" must be non-empty text of at most ${MAX_FACT_LINES} lines`,
            'gate_6',
            relPath,
          );
        } else {
          fact = cleanedFact;
        }
      }

      const aliases: string[] = [];
      if (rawEntry.aliases !== undefined) {
        if (!Array.isArray(rawEntry.aliases) || rawEntry.aliases.length > MAX_ALIASES_PER_ENTITY) {
          pushError(
            `Gate 6: ${relPath}: ${ctxLabel} (${rawId}) "aliases" must be an array of at most ${MAX_ALIASES_PER_ENTITY} strings`,
            'gate_6',
            relPath,
          );
        } else {
          const seenAliases = new Set<string>();
          for (const rawAlias of rawEntry.aliases) {
            const cleaned = validateBoundedSingleLine(rawAlias, MAX_ALIAS_CHARS);
            if (!cleaned) {
              pushError(
                `Gate 6: ${relPath}: ${ctxLabel} (${rawId}) "aliases" entries must be non-empty single-line strings`,
                'gate_6',
                relPath,
              );
              continue;
            }
            const key = normalizeAliasKey(cleaned);
            if (seenAliases.has(key)) {
              pushError(
                `Gate 6: ${relPath}: ${ctxLabel} (${rawId}) duplicate alias "${cleaned}"`,
                'gate_6',
                relPath,
              );
              continue;
            }
            seenAliases.add(key);
            aliases.push(cleaned);
          }
        }
      }

      let status: WikiPageStatus = 'active';
      if (rawEntry.status !== undefined) {
        if (!isWikiPageStatus(rawEntry.status)) {
          pushError(
            `Gate 6: ${relPath}: ${ctxLabel} (${rawId}) "status" must be one of: ${WIKI_PAGE_STATUSES.join(', ')}`,
            'gate_6',
            relPath,
          );
        } else {
          status = rawEntry.status;
        }
      }

      let supersededBy: string | undefined;
      if (rawEntry.superseded_by !== undefined) {
        const cleanedTarget = typeof rawEntry.superseded_by === 'string' ? rawEntry.superseded_by.trim() : '';
        if (status !== 'superseded') {
          pushError(
            `Gate 6: ${relPath}: ${ctxLabel} (${rawId}) "superseded_by" is only allowed when status is "superseded"`,
            'gate_6',
            relPath,
          );
        } else if (!ENTITY_ID_RE.test(cleanedTarget)) {
          pushError(
            `Gate 6: ${relPath}: ${ctxLabel} (${rawId}) "superseded_by" must be a valid "<type>:<slug>" entity id`,
            'gate_6',
            relPath,
          );
        } else if (cleanedTarget === rawId) {
          pushError(
            `Gate 6: ${relPath}: ${ctxLabel} (${rawId}) "superseded_by" must not reference itself`,
            'gate_6',
            relPath,
          );
        } else {
          supersededBy = cleanedTarget;
        }
      } else if (status === 'superseded') {
        pushError(
          `Gate 6: ${relPath}: ${ctxLabel} (${rawId}) requires "superseded_by" when status is "superseded"`,
          'gate_6',
          relPath,
        );
      }

      let page: string | undefined;
      if (rawEntry.page !== undefined) {
        const rawPage = typeof rawEntry.page === 'string' ? rawEntry.page.trim() : '';
        if (!isSafeFormalPageRelPath(rawPage)) {
          pushError(
            `Gate 6: ${relPath}: ${ctxLabel} (${rawId}) "page" must be a safe formal page relative .md path (got ${JSON.stringify(rawEntry.page)})`,
            'gate_6',
            relPath,
          );
        } else {
          page = rawPage;
        }
      }

      const sources = parseOptionalSources(rawEntry.sources, relPath, `${ctxLabel} (${rawId})`, pushError);

      let updated: string | undefined;
      if (rawEntry.updated !== undefined) {
        if (typeof rawEntry.updated !== 'string' || !isValidCalendarIsoDate(rawEntry.updated.trim())) {
          pushError(
            `Gate 6: ${relPath}: ${ctxLabel} (${rawId}) "updated" must be a valid YYYY-MM-DD date`,
            'gate_6',
            relPath,
          );
        } else {
          updated = rawEntry.updated.trim();
        }
      }

      let props: Record<string, unknown> = {};
      if (rawEntry.props !== undefined) {
        if (!isPlainRecord(rawEntry.props)) {
          pushError(
            `Gate 6: ${relPath}: ${ctxLabel} (${rawId}) "props" must be a mapping object`,
            'gate_6',
            relPath,
          );
        } else {
          const checked = sanitizePropValue(rawEntry.props, 0);
          if (!checked.ok) {
            pushError(
              `Gate 6: ${relPath}: ${ctxLabel} (${rawId}) invalid "props": ${checked.error}`,
              'gate_6',
              relPath,
            );
          } else {
            props = checked.value as Record<string, unknown>;
          }
        }
      }

      const security = parseSecurityLabel(
        rawEntry.security,
        relPath,
        `${ctxLabel} (${rawId})`,
        true,
        pushError,
      );

      const entity: WikiOntologyEntity = {
        id: rawId,
        type: rawType || idPrefix,
        title: title ?? rawId,
        ...(fact !== undefined ? { fact } : {}),
        aliases,
        status,
        ...(supersededBy !== undefined ? { supersededBy } : {}),
        ...(page !== undefined ? { page } : {}),
        sources,
        ...(updated !== undefined ? { updated } : {}),
        props,
        security,
        sourceFile: relPath,
      };
      entities.push(entity);
      entityById.set(rawId, entity);
    }
  }

  // Parse relation files
  const seenEdgeKeys = new Map<string, string>();
  const ALLOWED_RELATION_KEYS = new Set([
    's',
    'r',
    't',
    'qualifier',
    'weight',
    'valid_from',
    'valid_until',
    'sources',
    'updated',
    'security',
  ]);

  for (const filename of relationFiles) {
    const relPath = `ledger/${filename}`;
    declaredFileSet.add(relPath);
    const fileObj = discoveredYamlByRel.get(relPath);
    if (!fileObj) {
      if (!unreadableYamlRels.has(relPath)) {
        pushError(`Gate 6: ${schemaRel}: declared relation file does not exist: ${relPath}`, 'gate_6', schemaRel);
      }
      continue;
    }

    const parsed = parseYamlSafe(fileObj.content);
    if (!parsed.ok || !isPlainRecord(parsed.data)) {
      pushError(
        `Gate 6: ${relPath}: ${parsed.ok ? 'relation file must be a YAML mapping with "relations" array' : `invalid YAML: ${parsed.error}`}`,
        'gate_6',
        relPath,
      );
      continue;
    }

    const rawList = parsed.data.relations;
    if (!Array.isArray(rawList)) {
      pushError(`Gate 6: ${relPath}: missing required "relations" array`, 'gate_6', relPath);
      continue;
    }

    for (let idx = 0; idx < rawList.length; idx += 1) {
      if (relations.length >= WIKI_ONTOLOGY_MAX_RELATIONS) {
        pushError(
          `Gate 6: ${relPath}: total ledger relations exceed hard limit (${WIKI_ONTOLOGY_MAX_RELATIONS})`,
          'gate_6',
          relPath,
        );
        break;
      }
      const rawEntry = rawList[idx];
      const ctxLabel = `relations[${idx}]`;
      if (!isPlainRecord(rawEntry)) {
        pushError(`Gate 6: ${relPath}: ${ctxLabel} must be a mapping object`, 'gate_6', relPath);
        continue;
      }

      for (const key of Object.keys(rawEntry)) {
        if (FORBIDDEN_RECORD_KEYS.has(key) || !ALLOWED_RELATION_KEYS.has(key)) {
          pushError(`Gate 6: ${relPath}: ${ctxLabel} has unsupported key "${key}"`, 'gate_6', relPath);
        }
      }

      const s = typeof rawEntry.s === 'string' ? rawEntry.s.trim() : '';
      const r = typeof rawEntry.r === 'string' ? rawEntry.r.trim() : '';
      const t = typeof rawEntry.t === 'string' ? rawEntry.t.trim() : '';

      if (!ENTITY_ID_RE.test(s)) {
        pushError(`Gate 6: ${relPath}: ${ctxLabel} invalid source entity id "s": ${JSON.stringify(rawEntry.s)}`, 'gate_6', relPath);
      } else if (crossPage && !entityById.has(s)) {
        pushError(`Gate 6: ${relPath}: ${ctxLabel} dangling foreign key s="${s}"`, 'gate_6', relPath);
      }

      if (!relationTypeSet.has(r)) {
        pushError(
          `Gate 6: ${relPath}: ${ctxLabel} unknown relation predicate r=${JSON.stringify(rawEntry.r)}`,
          'gate_6',
          relPath,
        );
      }

      if (!ENTITY_ID_RE.test(t)) {
        pushError(`Gate 6: ${relPath}: ${ctxLabel} invalid target entity id "t": ${JSON.stringify(rawEntry.t)}`, 'gate_6', relPath);
      } else if (crossPage && !entityById.has(t)) {
        pushError(`Gate 6: ${relPath}: ${ctxLabel} dangling foreign key t="${t}"`, 'gate_6', relPath);
      }

      if (s && r && t) {
        const edgeKey = `${s}\0${r}\0${t}`;
        const prevFile = seenEdgeKeys.get(edgeKey);
        if (prevFile !== undefined) {
          pushError(
            `Gate 6: ${relPath}: ${ctxLabel} duplicate relation edge (${s} -[${r}]-> ${t}) already defined in ${prevFile}`,
            'gate_6',
            relPath,
          );
          continue;
        }
        seenEdgeKeys.set(edgeKey, relPath);
      }

      let qualifier: string | undefined;
      if (rawEntry.qualifier !== undefined) {
        const cleaned = validateBoundedSingleLine(rawEntry.qualifier, MAX_QUALIFIER_CHARS);
        if (!cleaned) {
          pushError(
            `Gate 6: ${relPath}: ${ctxLabel} "qualifier" must be a bounded non-empty single-line string`,
            'gate_6',
            relPath,
          );
        } else {
          qualifier = cleaned;
        }
      }

      let weight: number | undefined;
      if (rawEntry.weight !== undefined) {
        if (typeof rawEntry.weight !== 'number' || !Number.isFinite(rawEntry.weight) || rawEntry.weight <= 0) {
          pushError(
            `Gate 6: ${relPath}: ${ctxLabel} "weight" must be a finite positive number`,
            'gate_6',
            relPath,
          );
        } else {
          weight = rawEntry.weight;
        }
      }

      let validFrom: string | undefined;
      if (rawEntry.valid_from !== undefined) {
        if (typeof rawEntry.valid_from !== 'string' || !isValidCalendarIsoDate(rawEntry.valid_from.trim())) {
          pushError(
            `Gate 6: ${relPath}: ${ctxLabel} "valid_from" must be a valid YYYY-MM-DD date`,
            'gate_6',
            relPath,
          );
        } else {
          validFrom = rawEntry.valid_from.trim();
        }
      }

      let validUntil: string | undefined;
      if (rawEntry.valid_until !== undefined) {
        if (typeof rawEntry.valid_until !== 'string' || !isValidCalendarIsoDate(rawEntry.valid_until.trim())) {
          pushError(
            `Gate 6: ${relPath}: ${ctxLabel} "valid_until" must be a valid YYYY-MM-DD date`,
            'gate_6',
            relPath,
          );
        } else {
          validUntil = rawEntry.valid_until.trim();
        }
      }

      if (validFrom !== undefined && validUntil !== undefined && validFrom > validUntil) {
        pushError(
          `Gate 6: ${relPath}: ${ctxLabel} "valid_from" (${validFrom}) must be <= "valid_until" (${validUntil})`,
          'gate_6',
          relPath,
        );
      }

      const sources = parseOptionalSources(rawEntry.sources, relPath, ctxLabel, pushError);

      let updated: string | undefined;
      if (rawEntry.updated !== undefined) {
        if (typeof rawEntry.updated !== 'string' || !isValidCalendarIsoDate(rawEntry.updated.trim())) {
          pushError(
            `Gate 6: ${relPath}: ${ctxLabel} "updated" must be a valid YYYY-MM-DD date`,
            'gate_6',
            relPath,
          );
        } else {
          updated = rawEntry.updated.trim();
        }
      }

      const security = parseSecurityLabel(rawEntry.security, relPath, ctxLabel, false, pushError);

      relations.push({
        s,
        r,
        t,
        ...(qualifier !== undefined ? { qualifier } : {}),
        ...(weight !== undefined ? { weight } : {}),
        ...(validFrom !== undefined ? { validFrom } : {}),
        ...(validUntil !== undefined ? { validUntil } : {}),
        sources,
        ...(updated !== undefined ? { updated } : {}),
        security,
        sourceFile: relPath,
      });
    }
  }

  // Warn on undeclared YAML files sitting inside ledger/ (they are still scanned by Gate 4 & Gate 5).
  for (const file of yamlFiles) {
    if (!declaredFileSet.has(file.relPath)) {
      warnings.push(
        `Gate 6: ${file.relPath} is not registered in ledger/schema.yaml (ignored by ontology loader; still scanned by Gate 4/5)`,
      );
    }
  }

  // Cross-entity & cross-page referential checks
  if (crossPage) {
    const activeAliasOwner = new Map<string, { id: string; sourceFile: string }>();
    const sortedEntities = [...entities].sort((a, b) => compareAscii(a.id, b.id));

    for (const entity of sortedEntities) {
      if (entity.page !== undefined && opts?.formalPageSet !== undefined) {
        if (!opts.formalPageSet.has(entity.page)) {
          pushError(
            `Gate 6: ${entity.sourceFile}: entity "${entity.id}" references missing formal page "${entity.page}"`,
            'gate_6',
            entity.sourceFile,
          );
        }
      }

      if (entity.status === 'superseded' && entity.supersededBy !== undefined) {
        const target = entityById.get(entity.supersededBy);
        if (!target) {
          pushError(
            `Gate 6: ${entity.sourceFile}: entity "${entity.id}" superseded_by target "${entity.supersededBy}" does not exist`,
            'gate_6',
            entity.sourceFile,
          );
        } else {
          if (target.status === 'deprecated') {
            warnings.push(
              `Gate 6: ${entity.sourceFile}: entity "${entity.id}" superseded_by points to deprecated entity "${target.id}"`,
            );
          }
          // Cycle detection along entity supersession chain
          const chain: string[] = [entity.id];
          const indexById = new Map<string, number>([[entity.id, 0]]);
          let cursor: string | undefined = entity.supersededBy;
          while (cursor !== undefined) {
            const cycleStart = indexById.get(cursor);
            if (cycleStart !== undefined) {
              const cycleStr = [...chain.slice(cycleStart), cursor].join(' -> ');
              pushError(
                `Gate 6: ${entity.sourceFile}: entity "${entity.id}" superseded_by forms a cycle: ${cycleStr}`,
                'gate_6',
                entity.sourceFile,
              );
              break;
            }
            indexById.set(cursor, chain.length);
            chain.push(cursor);
            cursor = entityById.get(cursor)?.supersededBy;
          }
        }
      }

      if (entity.status === 'active') {
        for (const alias of entity.aliases) {
          const key = normalizeAliasKey(alias);
          const existing = activeAliasOwner.get(key);
          if (existing) {
            pushError(
              `Gate 6: ${entity.sourceFile}: active entity "${entity.id}" alias "${alias}" conflicts with "${existing.id}" (${existing.sourceFile})`,
              'gate_6',
              entity.sourceFile,
            );
          } else {
            activeAliasOwner.set(key, { id: entity.id, sourceFile: entity.sourceFile });
          }
        }
      }
    }
  }

  return {
    present: true,
    schema,
    entities,
    relations,
    yamlFiles,
    errors,
    warnings,
  };
}

/**
 * Deterministic Ring 0 principal visibility check:
 * - When `principal` is omitted, caller is an unrestricted local host operator.
 * - When `principal` is provided:
 *   1. `security.classification` must be `<= principal.maxClassification` (defaults to `internal`).
 *   2. If `security.aclScopes` is non-empty, `principal.scopes` must share at least one scope.
 */
export function isOntologySecurityVisible(
  security: WikiOntologySecurityLabel,
  principal: WikiOntologyReadPrincipal | undefined,
): boolean {
  if (!principal) return true;
  if (security.valid === false) return false;
  const maxClass = principal.maxClassification ?? WIKI_ONTOLOGY_DEFAULT_CLASSIFICATION;
  if (CLASSIFICATION_RANK[security.classification] > CLASSIFICATION_RANK[maxClass]) {
    return false;
  }
  if (security.aclScopes.length > 0) {
    const granted = new Set(principal.scopes ?? []);
    const hasOverlap = security.aclScopes.some((scope) => granted.has(scope));
    if (!hasOverlap) {
      return false;
    }
  }
  return true;
}

/**
 * Sanitizes Gate 6 validation errors when a scoped `principal` is provided so
 * diagnostic messages can NEVER leak hidden entity IDs, aliases, relation
 * endpoints, or private ledger filenames. Unrestricted host callers (`principal === undefined`)
 * receive the complete raw diagnostic list.
 */
export function sanitizeOntologyErrorsForPrincipal(
  issues: readonly WikiOntologyIssue[],
  principal: WikiOntologyReadPrincipal | undefined,
): string[] {
  if (issues.length === 0) return [];
  if (!principal) {
    return issues.map((issue) => issue.message);
  }
  return [
    `Gate 6: ontology ledger contains ${issues.length} validation error(s) (details redacted for scoped principal; run "botmux wiki lint <wikiDir>" as host operator for full diagnostics)`,
  ];
}

/**
 * Projects a visible ontology entity for `principal`, deterministically stripping
 * any `props` entry whose Sub-Cell `fieldOverrides` classification exceeds
 * `principal.maxClassification` and recording the stripped key names in `redactedFields`.
 */
export function projectOntologyEntityForPrincipal(
  entity: WikiOntologyEntity,
  principal: WikiOntologyReadPrincipal | undefined,
  visibleEntityIds?: ReadonlySet<string>,
): WikiOntologyProjectedEntity | null {
  if (!isOntologySecurityVisible(entity.security, principal)) {
    return null;
  }

  const props: Record<string, unknown> = {};
  const redactedFields: string[] = [];
  const maxClass = principal
    ? (principal.maxClassification ?? WIKI_ONTOLOGY_DEFAULT_CLASSIFICATION)
    : undefined;

  for (const key of Object.keys(entity.props).sort(compareAscii)) {
    const overrideLevel = Object.hasOwn(entity.security.fieldOverrides, key)
      ? entity.security.fieldOverrides[key]
      : undefined;
    if (
      maxClass !== undefined &&
      overrideLevel !== undefined &&
      CLASSIFICATION_RANK[overrideLevel] > CLASSIFICATION_RANK[maxClass]
    ) {
      redactedFields.push(key);
      continue;
    }
    props[key] = entity.props[key];
  }

  const visibleSupersededBy =
    entity.supersededBy !== undefined &&
    (!principal || visibleEntityIds?.has(entity.supersededBy) === true)
      ? entity.supersededBy
      : undefined;

  return {
    id: entity.id,
    type: entity.type,
    title: entity.title,
    ...(entity.fact !== undefined ? { fact: entity.fact } : {}),
    aliases: [...entity.aliases],
    status: entity.status,
    ...(visibleSupersededBy !== undefined ? { supersededBy: visibleSupersededBy } : {}),
    ...(entity.page !== undefined ? { page: entity.page } : {}),
    sources: [...entity.sources],
    ...(entity.updated !== undefined ? { updated: entity.updated } : {}),
    props,
    classification: entity.security.classification,
    aclScopes: [...entity.security.aclScopes],
    redactedFields,
    sourceFile: entity.sourceFile,
  };
}

function projectRelationForPrincipal(
  relation: WikiOntologyRelation,
  principal: WikiOntologyReadPrincipal | undefined,
  visibleEntityIds: ReadonlySet<string>,
): WikiOntologyProjectedRelation | null {
  if (!visibleEntityIds.has(relation.s) || !visibleEntityIds.has(relation.t)) {
    return null;
  }
  if (!isOntologySecurityVisible(relation.security, principal)) {
    return null;
  }
  return {
    s: relation.s,
    r: relation.r,
    t: relation.t,
    ...(relation.qualifier !== undefined ? { qualifier: relation.qualifier } : {}),
    ...(relation.weight !== undefined ? { weight: relation.weight } : {}),
    ...(relation.validFrom !== undefined ? { validFrom: relation.validFrom } : {}),
    ...(relation.validUntil !== undefined ? { validUntil: relation.validUntil } : {}),
    sources: [...relation.sources],
    ...(relation.updated !== undefined ? { updated: relation.updated } : {}),
    classification: relation.security.classification,
    aclScopes: [...relation.security.aclScopes],
    sourceFile: relation.sourceFile,
  };
}

function resolveSafeReadableWikiRoot(wikiDir: string): string {
  const abs = resolve(wikiDir);
  let st;
  try {
    st = lstatSync(abs);
  } catch {
    throw new Error(`Wiki directory does not exist: ${abs}`);
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to read symlinked wiki root: ${abs}`);
  }
  if (!st.isDirectory()) {
    throw new Error(`Wiki root is not a directory: ${abs}`);
  }
  const canonical = realpathSync(abs);
  if (!statSync(canonical).isDirectory()) {
    throw new Error(`Wiki root is not a directory: ${abs}`);
  }
  return canonical;
}

function tokenizeQuery(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff:_-]+/u)
    .filter((tok) => tok.length > 0);
}

function scoreProjectedEntity(
  entity: WikiOntologyProjectedEntity,
  rawQuery: string,
): { score: number; matchedBy: string[] } {
  const q = rawQuery.trim().toLowerCase();
  if (q.length === 0) {
    return { score: 1, matchedBy: ['all'] };
  }

  let score = 0;
  const matchedBy = new Set<string>();
  const idLower = entity.id.toLowerCase();
  const slugLower = idLower.includes(':') ? idLower.slice(idLower.indexOf(':') + 1) : idLower;
  const titleLower = entity.title.toLowerCase();
  const aliasesLower = entity.aliases.map((a) => normalizeAliasKey(a));
  const factLower = (entity.fact ?? '').toLowerCase();
  const propsText = JSON.stringify(entity.props).toLowerCase();

  if (idLower === q) {
    score += 200;
    matchedBy.add('id_exact');
  } else if (slugLower === q) {
    score += 160;
    matchedBy.add('slug_exact');
  } else if (aliasesLower.includes(normalizeAliasKey(q))) {
    score += 150;
    matchedBy.add('alias_exact');
  } else if (titleLower === q) {
    score += 140;
    matchedBy.add('title_exact');
  }

  if (score === 0) {
    if (idLower.includes(q)) {
      score += 90;
      matchedBy.add('id_substr');
    }
    if (aliasesLower.some((alias) => alias.includes(q))) {
      score += 85;
      matchedBy.add('alias_substr');
    }
    if (titleLower.includes(q)) {
      score += 80;
      matchedBy.add('title_substr');
    }
    if (factLower.includes(q)) {
      score += 45;
      matchedBy.add('fact_substr');
    }
    if (propsText.includes(q)) {
      score += 30;
      matchedBy.add('props_substr');
    }
  }

  const tokens = tokenizeQuery(q);
  if (tokens.length > 1) {
    const haystack = `${idLower} ${titleLower} ${aliasesLower.join(' ')} ${factLower} ${propsText}`;
    let tokenHits = 0;
    for (const token of tokens) {
      if (haystack.includes(token)) {
        tokenHits += 1;
      }
    }
    if (tokenHits === tokens.length) {
      score += 60;
      matchedBy.add('all_tokens');
    } else if (tokenHits > 0) {
      score += tokenHits * 15;
      matchedBy.add('partial_tokens');
    }
  }

  return { score, matchedBy: [...matchedBy].sort(compareAscii) };
}

function clampInt(raw: number | undefined, defaultValue: number, min: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return defaultValue;
  }
  return Math.min(max, Math.max(min, Math.floor(raw)));
}

/**
 * Progressive-disclosure entity search over `<wikiDir>/ledger/` with
 * deterministic Principal ACL + Sub-Cell redaction and active-first ranking.
 */
export function queryWikiOntology(
  wikiDir: string,
  opts?: WikiOntologyQueryOptions,
): WikiOntologyQueryResult {
  const canonicalRoot = resolveSafeReadableWikiRoot(wikiDir);
  const inspected = inspectWikiOntologyLedger(canonicalRoot, {
    ...(opts?.maxFileBytes !== undefined ? { maxFileBytes: opts.maxFileBytes } : {}),
  });
  const query = sanitizeWikiSingleLine(opts?.query ?? '');
  const limit = clampInt(opts?.limit, WIKI_ONTOLOGY_DEFAULT_QUERY_LIMIT, 1, WIKI_ONTOLOGY_MAX_QUERY_LIMIT);

  if (!inspected.present) {
    return {
      present: false,
      root: canonicalRoot,
      query,
      totalMatched: 0,
      truncated: false,
      hiddenByPrincipal: 0,
      hits: [],
      errors: [],
    };
  }

  const filterType = opts?.type?.trim();
  const filterStatus = opts?.status;
  const allVisibleIds = new Set<string>();
  for (const entity of inspected.entities) {
    if (isOntologySecurityVisible(entity.security, opts?.principal)) {
      allVisibleIds.add(entity.id);
    }
  }
  let hiddenByPrincipal = 0;
  const matched: WikiOntologyQueryHit[] = [];

  for (const entity of inspected.entities) {
    if (filterType && entity.type !== filterType) continue;
    if (filterStatus && entity.status !== filterStatus) continue;

    const projected = projectOntologyEntityForPrincipal(entity, opts?.principal, allVisibleIds);
    if (!projected) {
      hiddenByPrincipal += 1;
      continue;
    }

    const { score, matchedBy } = scoreProjectedEntity(projected, query);
    if (score <= 0) continue;
    matched.push({ entity: projected, score, matchedBy });
  }

  matched.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const statusDiff = STATUS_RANK[a.entity.status] - STATUS_RANK[b.entity.status];
    if (statusDiff !== 0) return statusDiff;
    return compareAscii(a.entity.id, b.entity.id);
  });

  const truncated = matched.length > limit;
  return {
    present: true,
    root: canonicalRoot,
    query,
    totalMatched: matched.length,
    truncated,
    hiddenByPrincipal,
    hits: matched.slice(0, limit),
    errors: sanitizeOntologyErrorsForPrincipal(inspected.errors, opts?.principal),
  };
}

/**
 * Deterministic 1–2 hop BFS subgraph extraction from an entity ID, alias, title,
 * or keyword query. Never traverses or leaks hidden entities/relations outside
 * the caller's Principal boundary.
 */
export function queryWikiGraph(
  wikiDir: string,
  seedQuery: string,
  opts?: WikiOntologyGraphOptions,
): WikiOntologyGraphResult {
  const canonicalRoot = resolveSafeReadableWikiRoot(wikiDir);
  const inspected = inspectWikiOntologyLedger(canonicalRoot, {
    ...(opts?.maxFileBytes !== undefined ? { maxFileBytes: opts.maxFileBytes } : {}),
  });
  const cleanedSeed = sanitizeWikiSingleLine(seedQuery);
  const hops = clampInt(opts?.hops, 1, 1, WIKI_ONTOLOGY_MAX_HOPS);
  const maxNodes = clampInt(opts?.maxNodes, WIKI_ONTOLOGY_DEFAULT_GRAPH_NODE_LIMIT, 1, WIKI_ONTOLOGY_MAX_GRAPH_NODE_LIMIT);
  const maxEdges = clampInt(opts?.maxEdges, WIKI_ONTOLOGY_DEFAULT_GRAPH_EDGE_LIMIT, 1, WIKI_ONTOLOGY_MAX_GRAPH_EDGE_LIMIT);

  const sanitizedErrors = sanitizeOntologyErrorsForPrincipal(inspected.errors, opts?.principal);

  if (!inspected.present || cleanedSeed.length === 0) {
    return {
      present: inspected.present,
      root: canonicalRoot,
      seedQuery: cleanedSeed,
      hops,
      seeds: [],
      nodes: [],
      edges: [],
      truncated: false,
      hiddenByPrincipal: 0,
      errors: sanitizedErrors,
    };
  }

  // Project all visible entities first so hidden entities are strictly unreachable.
  const allVisibleIds = new Set<string>();
  for (const entity of inspected.entities) {
    if (isOntologySecurityVisible(entity.security, opts?.principal)) {
      allVisibleIds.add(entity.id);
    }
  }
  const visibleEntitiesById = new Map<string, WikiOntologyProjectedEntity>();
  let hiddenByPrincipal = 0;
  for (const entity of inspected.entities) {
    const projected = projectOntologyEntityForPrincipal(entity, opts?.principal, allVisibleIds);
    if (!projected) {
      hiddenByPrincipal += 1;
      continue;
    }
    visibleEntitiesById.set(projected.id, projected);
  }

  const visibleIds = new Set(visibleEntitiesById.keys());
  const allowedPredicates =
    opts?.relationTypes && opts.relationTypes.length > 0
      ? new Set(opts.relationTypes.map((r) => r.trim()).filter((r) => r.length > 0))
      : undefined;

  const visibleRelations: WikiOntologyProjectedRelation[] = [];
  for (const rel of inspected.relations) {
    if (allowedPredicates && !allowedPredicates.has(rel.r)) continue;
    const projected = projectRelationForPrincipal(rel, opts?.principal, visibleIds);
    if (!projected) continue;
    visibleRelations.push(projected);
  }

  // Resolve seed entities: exact ID match takes sole precedence; otherwise top ranked matches (up to 5).
  const exactSeed = visibleEntitiesById.get(cleanedSeed);
  let seedIds: string[];
  let seedTruncated = false;
  if (exactSeed) {
    seedIds = [exactSeed.id];
  } else {
    const scored: Array<{ id: string; score: number; status: WikiPageStatus }> = [];
    for (const entity of visibleEntitiesById.values()) {
      const { score } = scoreProjectedEntity(entity, cleanedSeed);
      if (score > 0) {
        scored.push({ id: entity.id, score, status: entity.status });
      }
    }
    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const statusDiff = STATUS_RANK[a.status] - STATUS_RANK[b.status];
      if (statusDiff !== 0) return statusDiff;
      return compareAscii(a.id, b.id);
    });
    seedIds = scored.slice(0, Math.min(5, maxNodes)).map((entry) => entry.id);
    seedTruncated = scored.length > seedIds.length;
  }

  if (seedIds.length === 0) {
    return {
      present: true,
      root: canonicalRoot,
      seedQuery: cleanedSeed,
      hops,
      seeds: [],
      nodes: [],
      edges: [],
      truncated: false,
      hiddenByPrincipal,
      errors: sanitizedErrors,
    };
  }

  // Build deterministic adjacency list over visible relations
  const sortedRelations = [...visibleRelations].sort((a, b) => {
    const sDiff = compareAscii(a.s, b.s);
    if (sDiff !== 0) return sDiff;
    const rDiff = compareAscii(a.r, b.r);
    if (rDiff !== 0) return rDiff;
    return compareAscii(a.t, b.t);
  });

  const incidentByNode = new Map<string, WikiOntologyProjectedRelation[]>();
  for (const rel of sortedRelations) {
    let outList = incidentByNode.get(rel.s);
    if (!outList) {
      outList = [];
      incidentByNode.set(rel.s, outList);
    }
    outList.push(rel);
    if (rel.t !== rel.s) {
      let inList = incidentByNode.get(rel.t);
      if (!inList) {
        inList = [];
        incidentByNode.set(rel.t, inList);
      }
      inList.push(rel);
    }
  }

  const visitedNodes = new Set<string>(seedIds);
  let frontier = [...seedIds];
  // Seed selection and BFS/edge limits are independent truncation sources.
  // A dropped seed must not stop traversal of the seeds that were retained.
  let truncated = false;

  for (let depth = 0; depth < hops; depth += 1) {
    const nextFrontier: string[] = [];
    for (const nodeId of frontier) {
      const incident = incidentByNode.get(nodeId) ?? [];
      for (const edge of incident) {
        const neighbor = edge.s === nodeId ? edge.t : edge.s;
        if (visitedNodes.has(neighbor)) continue;
        if (visitedNodes.size >= maxNodes) {
          truncated = true;
          break;
        }
        visitedNodes.add(neighbor);
        nextFrontier.push(neighbor);
      }
      if (truncated) break;
    }
    frontier = nextFrontier.sort(compareAscii);
    if (frontier.length === 0 || truncated) break;
  }

  const inducedEdges: WikiOntologyProjectedRelation[] = [];
  for (const rel of sortedRelations) {
    if (!visitedNodes.has(rel.s) || !visitedNodes.has(rel.t)) continue;
    if (inducedEdges.length >= maxEdges) {
      truncated = true;
      break;
    }
    inducedEdges.push(rel);
  }

  const seedSet = new Set(seedIds);
  const nodes = [...visitedNodes]
    .map((id) => visibleEntitiesById.get(id)!)
    .sort((a, b) => {
      const aSeed = seedSet.has(a.id);
      const bSeed = seedSet.has(b.id);
      if (aSeed !== bSeed) return aSeed ? -1 : 1;
      const statusDiff = STATUS_RANK[a.status] - STATUS_RANK[b.status];
      if (statusDiff !== 0) return statusDiff;
      return compareAscii(a.id, b.id);
    });

  return {
    present: true,
    root: canonicalRoot,
    seedQuery: cleanedSeed,
    hops,
    seeds: seedIds,
    nodes,
    edges: inducedEdges,
    truncated: seedTruncated || truncated,
    hiddenByPrincipal,
    errors: sanitizedErrors,
  };
}

function readFormalPageProvenance(
  canonicalRoot: string,
  relPath: string,
  maxFileBytes: number,
): WikiOntologyTracePageProvenance {
  if (!isSafeFormalPageRelPath(relPath)) {
    return { relPath, sources: [], exists: false };
  }
  const absPath = join(canonicalRoot, ...relPath.split('/'));
  let st;
  try {
    st = lstatSync(absPath);
  } catch {
    return { relPath, sources: [], exists: false };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { relPath, sources: [], exists: false };
  }
  let realAbs: string;
  try {
    realAbs = realpathSync(absPath);
  } catch {
    return { relPath, sources: [], exists: false };
  }
  if (!isPathInsideRoot(realAbs, canonicalRoot)) {
    return { relPath, sources: [], exists: false };
  }
  const bounded = readRegularFileNoFollowBounded(realAbs, maxFileBytes);
  if (!bounded.ok) {
    return {
      relPath,
      sources: [],
      exists: true,
      readError: bounded.reason === 'too_large'
        ? `formal page exceeds the ${maxFileBytes}-byte bounded read limit`
        : 'formal page exists but could not be read',
    };
  }

  // Extract frontmatter safely without circular import on linter.ts
  const content = bounded.content.startsWith('\uFEFF') ? bounded.content.slice(1) : bounded.content;
  const lines = content.split(/\r?\n/);
  if (lines.length === 0 || !/^---[ \t]*$/.test(lines[0] ?? '')) {
    return { relPath, sources: [], exists: true };
  }
  let closingIdx = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (/^---[ \t]*$/.test(lines[i] ?? '')) {
      closingIdx = i;
      break;
    }
  }
  if (closingIdx === -1) {
    return { relPath, sources: [], exists: true };
  }
  const parsed = parseYamlSafe(lines.slice(1, closingIdx).join('\n'));
  if (!parsed.ok || !isPlainRecord(parsed.data)) {
    return { relPath, sources: [], exists: true };
  }
  const fm = parsed.data;
  const sources = Array.isArray(fm.sources)
    ? fm.sources
        .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        .map((s) => sanitizeWikiSingleLine(s))
        .filter((s) => s.length > 0)
    : [];
  const status = isWikiPageStatus(fm.status) ? fm.status : 'active';
  const supersededBy =
    status === 'superseded' && typeof fm.superseded_by === 'string' && fm.superseded_by.trim().length > 0
      ? sanitizeWikiSingleLine(fm.superseded_by)
      : undefined;

  return {
    relPath,
    ...(typeof fm.title === 'string' && fm.title.trim().length > 0 ? { title: sanitizeWikiSingleLine(fm.title) } : {}),
    ...(typeof fm.type === 'string' && fm.type.trim().length > 0 ? { type: sanitizeWikiSingleLine(fm.type) } : {}),
    ...(typeof fm.updated === 'string' && fm.updated.trim().length > 0 ? { updated: sanitizeWikiSingleLine(fm.updated) } : {}),
    status,
    ...(supersededBy ? { supersededBy } : {}),
    sources,
    exists: true,
  };
}

/**
 * Anti-cocoon provenance drill-down: resolves either a ledger entity ID (`<type>:<slug>`)
 * or a formal page relative path (`decisions/foo.md`), returning all original `sources`,
 * supersession chain, linked formal page metadata, and visible incident relations.
 */
export function traceWikiProvenance(
  wikiDir: string,
  target: string,
  opts?: {
    principal?: WikiOntologyReadPrincipal;
    maxFileBytes?: number;
  },
): WikiOntologyTraceResult {
  const canonicalRoot = resolveSafeReadableWikiRoot(wikiDir);
  const maxFileBytes =
    typeof opts?.maxFileBytes === 'number' && Number.isFinite(opts.maxFileBytes) && opts.maxFileBytes > 0
      ? Math.floor(opts.maxFileBytes)
      : WIKI_ONTOLOGY_DEFAULT_MAX_FILE_BYTES;
  const cleanedTarget = sanitizeWikiSingleLine(target);
  const inspected = inspectWikiOntologyLedger(canonicalRoot, { maxFileBytes });
  const errors = sanitizeOntologyErrorsForPrincipal(inspected.errors, opts?.principal);

  // Build visible lookup tables
  const rawEntityById = new Map<string, WikiOntologyEntity>();
  const allVisibleIds = new Set<string>();
  for (const entity of inspected.entities) {
    rawEntityById.set(entity.id, entity);
    if (isOntologySecurityVisible(entity.security, opts?.principal)) {
      allVisibleIds.add(entity.id);
    }
  }
  const visibleEntityById = new Map<string, WikiOntologyProjectedEntity>();
  for (const entity of inspected.entities) {
    const projected = projectOntologyEntityForPrincipal(entity, opts?.principal, allVisibleIds);
    if (projected) {
      visibleEntityById.set(projected.id, projected);
    }
  }
  const visibleIds = new Set(visibleEntityById.keys());

  // Case 1: Target looks like an entity ID
  if (ENTITY_ID_RE.test(cleanedTarget)) {
    const rawEntity = rawEntityById.get(cleanedTarget);
    if (!rawEntity) {
      return {
        present: inspected.present,
        root: canonicalRoot,
        target: cleanedTarget,
        resolvedKind: 'not_found',
        supersessionChain: [],
        linkedEntities: [],
        relations: [],
        allSources: [],
        errors,
      };
    }
    const projected = visibleEntityById.get(cleanedTarget);
    if (!projected) {
      return {
        present: inspected.present,
        root: canonicalRoot,
        target: cleanedTarget,
        resolvedKind: 'denied',
        supersessionChain: [],
        linkedEntities: [],
        relations: [],
        allSources: [],
        errors,
      };
    }

    // Follow visible supersession chain with cycle guard
    const supersessionChain: string[] = [projected.id];
    const seenChain = new Set<string>([projected.id]);
    let cursor = projected.supersededBy;
    while (cursor && !seenChain.has(cursor)) {
      const nextVisible = visibleEntityById.get(cursor);
      if (!nextVisible) break;
      supersessionChain.push(nextVisible.id);
      seenChain.add(nextVisible.id);
      cursor = nextVisible.supersededBy;
    }

    const page = projected.page
      ? readFormalPageProvenance(canonicalRoot, projected.page, maxFileBytes)
      : undefined;
    if (page?.readError) {
      errors.push(`Trace provenance: ${page.relPath}: ${page.readError}`);
    }

    const relations: WikiOntologyProjectedRelation[] = [];
    for (const rel of inspected.relations) {
      if (rel.s !== projected.id && rel.t !== projected.id) continue;
      const projRel = projectRelationForPrincipal(rel, opts?.principal, visibleIds);
      if (projRel) relations.push(projRel);
    }
    relations.sort((a, b) => compareAscii(`${a.s}\0${a.r}\0${a.t}`, `${b.s}\0${b.r}\0${b.t}`));

    const allSources = new Set<string>(projected.sources);
    if (page) {
      for (const s of page.sources) allSources.add(s);
    }
    for (const rel of relations) {
      for (const s of rel.sources) allSources.add(s);
    }

    return {
      present: inspected.present,
      root: canonicalRoot,
      target: cleanedTarget,
      resolvedKind: 'entity',
      entity: projected,
      supersessionChain,
      ...(page ? { page } : {}),
      linkedEntities: [],
      relations,
      allSources: [...allSources].sort(compareAscii),
      errors,
    };
  }

  // Case 2: Target is a formal page relative path
  if (isSafeFormalPageRelPath(cleanedTarget)) {
    const page = readFormalPageProvenance(canonicalRoot, cleanedTarget, maxFileBytes);
    if (!page.exists) {
      return {
        present: inspected.present,
        root: canonicalRoot,
        target: cleanedTarget,
        resolvedKind: 'not_found',
        supersessionChain: [],
        linkedEntities: [],
        relations: [],
        allSources: [],
        errors,
      };
    }

    if (page.readError) {
      errors.push(`Trace provenance: ${page.relPath}: ${page.readError}`);
    }

    const linkedEntities = [...visibleEntityById.values()]
      .filter((entity) => entity.page === cleanedTarget)
      .sort((a, b) => compareAscii(a.id, b.id));
    const linkedIds = new Set(linkedEntities.map((e) => e.id));
    const relations: WikiOntologyProjectedRelation[] = [];
    for (const rel of inspected.relations) {
      if (!linkedIds.has(rel.s) && !linkedIds.has(rel.t)) continue;
      const projRel = projectRelationForPrincipal(rel, opts?.principal, visibleIds);
      if (projRel) relations.push(projRel);
    }
    relations.sort((a, b) => compareAscii(`${a.s}\0${a.r}\0${a.t}`, `${b.s}\0${b.r}\0${b.t}`));

    const allSources = new Set<string>(page.sources);
    for (const e of linkedEntities) {
      for (const s of e.sources) allSources.add(s);
    }
    for (const rel of relations) {
      for (const s of rel.sources) allSources.add(s);
    }

    return {
      present: inspected.present,
      root: canonicalRoot,
      target: cleanedTarget,
      resolvedKind: 'page',
      supersessionChain: page.supersededBy ? [page.relPath, page.supersededBy] : [page.relPath],
      page,
      linkedEntities,
      relations,
      allSources: [...allSources].sort(compareAscii),
      errors,
    };
  }

  return {
    present: inspected.present,
    root: canonicalRoot,
    target: cleanedTarget,
    resolvedKind: 'not_found',
    supersessionChain: [],
    linkedEntities: [],
    relations: [],
    allSources: [],
    errors,
  };
}
