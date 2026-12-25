import { homedir } from 'node:os';
import { resolve } from 'node:path';
import {
  WIKI_INBOX_KINDS,
  WIKI_L1_HARD_MAX_BYTES,
  WIKI_L1_HARD_MAX_LINES,
  WIKI_MAX_OVERLAY_ROOTS,
  WIKI_ONTOLOGY_CLASSIFICATIONS,
  WIKI_ONTOLOGY_MAX_HOPS,
  WIKI_PAGE_STATUSES,
  WIKI_TEMPLATES,
  atomicForgetWikiEntity,
  auditCompiledWiki,
  buildWikiL1IndexMarkdown,
  initCompiledWiki,
  lintCompiledWiki,
  queryWikiGraph,
  queryWikiOntology,
  queryWikiOverlay,
  queryWikiOverlayGraph,
  renderWikiL1Index,
  traceWikiOverlayProvenance,
  traceWikiProvenance,
  writeWikiInboxNote,
  type WikiAuditReport,
  type WikiBuildIndexResult,
  type WikiInboxKind,
  type WikiInboxNoteInput,
  type WikiInboxNoteResult,
  type WikiInitResult,
  type WikiLintReport,
  type WikiOntologyClassification,
  type WikiOntologyGraphResult,
  type WikiOntologyQueryResult,
  type WikiOntologyReadPrincipal,
  type WikiOntologyTraceResult,
  type WikiOverlayGraphResult,
  type WikiOverlayLayerSpec,
  type WikiOverlayQueryResult,
  type WikiOverlayTraceResult,
  type WikiPageStatus,
  type WikiTemplateId,
  type WikiTombstoneReceipt,
} from '../core/wiki/index.js';

export const WIKI_SESSION_BLOCKED_ERROR = '沙箱/会话内禁止修改宿主 Compiled Wiki 目录';

const WIKI_CONFIDENCE_LEVELS = ['low', 'medium', 'high'] as const;
export type WikiConfidenceLevel = (typeof WIKI_CONFIDENCE_LEVELS)[number];

const MAX_DIR_CHARS = 4096;
const MAX_TAG_CHARS = 128;
const MAX_TITLE_CHARS = 256;
const MAX_REF_CHARS = 512;
const MAX_BODY_CHARS = 16_384;
const MAX_REFS_COUNT = 32;
const MAX_ENTITIES_COUNT = 64;
const MAX_SCOPES_COUNT = 32;
const MAX_RELATIONS_COUNT = 32;

const WIKI_USAGE = [
  'usage: botmux wiki init <dir> [--template personal|team|research] [--overwrite] [--json]',
  '       botmux wiki inbox <dir> --source <src> --entity <entity> --title <title> --body <text>',
  '         [--kind entity|topic|decision|preference|pattern|human_feedback|corrected]',
  '         [--ref <ref>] [--confidence low|medium|high] [--json]',
  '       botmux wiki lint <dir> [--no-strict-privacy] [--json]',
  '       botmux wiki index <dir> [--entity <e>] [--max-lines <n>] [--max-bytes <n>] [--json]',
  '       botmux wiki build-index <dir> [--write] [--title <title>] [--max-lines <n>] [--max-bytes <n>] [--json]',
  '       botmux wiki query <dir> [--overlay <baseDir>] [--q <text>] [--type <type>] [--status active|superseded|deprecated]',
  '         [--max-classification public|internal|confidential|secret] [--scope <scope>] [--limit <n>] [--json]',
  '       botmux wiki graph <dir> <id-or-keyword> [--overlay <baseDir>] [--hops 1|2] [--relation <r>]',
  '         [--max-classification public|internal|confidential|secret] [--scope <scope>] [--max-nodes <n>] [--max-edges <n>] [--json]',
  '       botmux wiki trace <dir> <entity-id-or-page-path> [--overlay <baseDir>]',
  '         [--max-classification public|internal|confidential|secret] [--scope <scope>] [--json]',
  '       botmux wiki audit <dir> [--max-page-lines <n>] [--stale-days <n>] [--no-strict-privacy] [--json]',
  '       botmux wiki forget <dir> <entity-id> --reason <text> [--delete-page] [--dry-run] [--json]',
  '       botmux wiki --help',
].join('\n');

export type WikiCommand =
  | { action: 'help' }
  | {
      action: 'init';
      wikiDir: string;
      template?: WikiTemplateId;
      overwrite: boolean;
      json: boolean;
    }
  | {
      action: 'inbox';
      wikiDir: string;
      source: string;
      entity: string;
      title: string;
      body: string;
      kind?: WikiInboxKind;
      refs: string[];
      confidence?: WikiConfidenceLevel;
      json: boolean;
    }
  | {
      action: 'lint';
      wikiDir: string;
      strictPrivacy: boolean;
      json: boolean;
    }
  | {
      action: 'index';
      wikiDir: string;
      relevantEntities: string[];
      maxLines?: number;
      maxBytes?: number;
      json: boolean;
    }
  | {
      action: 'build-index';
      wikiDir: string;
      write: boolean;
      title?: string;
      maxLines?: number;
      maxBytes?: number;
      json: boolean;
    }
  | {
      action: 'query';
      wikiDir: string;
      overlays: string[];
      query?: string;
      type?: string;
      status?: WikiPageStatus;
      principal?: WikiOntologyReadPrincipal;
      limit?: number;
      json: boolean;
    }
  | {
      action: 'graph';
      wikiDir: string;
      overlays: string[];
      seed: string;
      hops?: number;
      relationTypes: string[];
      principal?: WikiOntologyReadPrincipal;
      maxNodes?: number;
      maxEdges?: number;
      json: boolean;
    }
  | {
      action: 'trace';
      wikiDir: string;
      overlays: string[];
      target: string;
      principal?: WikiOntologyReadPrincipal;
      json: boolean;
    }
  | {
      action: 'audit';
      wikiDir: string;
      maxPageLines?: number;
      staleDays?: number;
      strictPrivacy: boolean;
      json: boolean;
    }
  | {
      action: 'forget';
      wikiDir: string;
      targetId: string;
      reason: string;
      deletePage: boolean;
      dryRun: boolean;
      json: boolean;
    };

export interface WikiCommandExecutionResult {
  exitCode: number;
  output: string;
  data: unknown;
  stream?: 'stdout' | 'stderr';
}

export interface WikiCommandRunOptions {
  isBlockedInSession?: boolean;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  now?: () => Date;
}

const VALUE_FLAGS = new Set([
  '--template',
  '--source',
  '--entity',
  '--title',
  '--body',
  '--kind',
  '--ref',
  '--confidence',
  '--max-lines',
  '--max-bytes',
  '--q',
  '--type',
  '--status',
  '--max-classification',
  '--scope',
  '--limit',
  '--hops',
  '--relation',
  '--max-nodes',
  '--max-edges',
  '--overlay',
  '--max-page-lines',
  '--stale-days',
  '--reason',
]);

const FREE_TEXT_VALUE_FLAGS = new Set([
  '--body',
  '--title',
  '--ref',
  '--q',
  '--reason',
]);

function splitFlagToken(
  args: readonly string[],
  index: number,
): { flag: string; inlineValue?: string; hasInlineValue: boolean } {
  const raw = args[index]!;
  const eq = raw.indexOf('=');
  if (eq === -1) {
    return { flag: raw, hasInlineValue: false };
  }
  return {
    flag: raw.slice(0, eq),
    inlineValue: raw.slice(eq + 1),
    hasInlineValue: true,
  };
}

function readFlagValue(
  args: readonly string[],
  index: number,
  flag: string,
  hasInlineValue: boolean,
  inlineValue: string | undefined,
): { value: string; nextIndex: number } {
  const allowFlagPrefix = FREE_TEXT_VALUE_FLAGS.has(flag);
  if (hasInlineValue) {
    if (inlineValue === undefined || inlineValue.length === 0) {
      throw new Error(`${flag} requires a value`);
    }
    return { value: inlineValue, nextIndex: index };
  }
  const next = args[index + 1];
  if (next === undefined || (!allowFlagPrefix && (next.length === 0 || next.startsWith('--')))) {
    throw new Error(`${flag} requires a value`);
  }
  return { value: next, nextIndex: index + 1 };
}

function validateSingleLine(raw: string, flag: string, maxLen: number): string {
  const value = raw.trim();
  if (!value || value.length > maxLen || /[\r\n\0]/.test(value)) {
    throw new Error(`${flag} must be bounded single-line text (1..${maxLen} chars)`);
  }
  return value;
}

function validateBodyText(raw: string): string {
  const value = raw.trim();
  if (!value || value.length > MAX_BODY_CHARS || value.includes('\0')) {
    throw new Error(`--body must be bounded non-empty text (1..${MAX_BODY_CHARS} chars)`);
  }
  return value;
}

function parsePositiveInt(raw: string, flag: string, min: number, max: number): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${flag} must be an integer between ${min} and ${max}`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${flag} must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

function isWikiTemplateId(value: string): value is WikiTemplateId {
  return (WIKI_TEMPLATES as readonly string[]).includes(value);
}

function isWikiInboxKind(value: string): value is WikiInboxKind {
  return (WIKI_INBOX_KINDS as readonly string[]).includes(value);
}

function isWikiConfidence(value: string): value is WikiConfidenceLevel {
  return (WIKI_CONFIDENCE_LEVELS as readonly string[]).includes(value);
}

function isWikiClassification(value: string): value is WikiOntologyClassification {
  return (WIKI_ONTOLOGY_CLASSIFICATIONS as readonly string[]).includes(value);
}

function isWikiPageStatus(value: string): value is WikiPageStatus {
  return (WIKI_PAGE_STATUSES as readonly string[]).includes(value);
}

function isMutatingWikiCommand(command: WikiCommand): boolean {
  return (
    command.action === 'init' ||
    command.action === 'inbox' ||
    (command.action === 'build-index' && command.write) ||
    (command.action === 'forget' && !command.dryRun)
  );
}

function isMutatingWikiArgs(args: readonly string[]): boolean {
  const action = args[0];
  if (action === 'init' || action === 'inbox') return true;
  if (action === 'build-index' && args.includes('--write')) return true;
  if (action === 'forget' && !args.includes('--dry-run')) return true;
  return false;
}

const KNOWN_WIKI_ACTIONS = new Set([
  'init',
  'inbox',
  'lint',
  'index',
  'build-index',
  'query',
  'graph',
  'trace',
  'audit',
  'forget',
]);

export function parseWikiCommandArgs(args: readonly string[]): WikiCommand {
  if (args.length === 0) {
    return { action: 'help' };
  }
  const action = args[0];
  if (action === '--help' || action === '-h' || action === 'help') {
    return { action: 'help' };
  }
  if (!action || !KNOWN_WIKI_ACTIONS.has(action)) {
    throw new Error(`unknown wiki subcommand: ${action}\n${WIKI_USAGE}`);
  }

  let json = false;
  let template: WikiTemplateId | undefined;
  let overwrite = false;
  let write = false;
  let source: string | undefined;
  let inboxEntity: string | undefined;
  let title: string | undefined;
  let body: string | undefined;
  let kind: WikiInboxKind | undefined;
  const refs: string[] = [];
  let confidence: WikiConfidenceLevel | undefined;
  let strictPrivacy = true;
  const indexEntities: string[] = [];
  let maxLines: number | undefined;
  let maxBytes: number | undefined;
  let queryText: string | undefined;
  let entityType: string | undefined;
  let statusFilter: WikiPageStatus | undefined;
  let maxClassification: WikiOntologyClassification | undefined;
  const scopes: string[] = [];
  let hasScopeFlag = false;
  let limit: number | undefined;
  let hops: number | undefined;
  const relationTypes: string[] = [];
  const overlays: string[] = [];
  let maxNodes: number | undefined;
  let maxEdges: number | undefined;
  let maxPageLines: number | undefined;
  let staleDays: number | undefined;
  let reason: string | undefined;
  let deletePage = false;
  let dryRun = false;
  const positional: string[] = [];
  let endOfOptions = false;

  for (let i = 1; i < args.length; i += 1) {
    const raw = args[i]!;
    if (endOfOptions) {
      positional.push(raw);
      continue;
    }
    if (raw === '--') {
      endOfOptions = true;
      continue;
    }
    if (raw === '--help' || raw === '-h') {
      return { action: 'help' };
    }
    if (raw === '--json') {
      json = true;
      continue;
    }
    if (raw === '--overwrite') {
      if (action !== 'init') throw new Error('--overwrite is only valid for init');
      overwrite = true;
      continue;
    }
    if (raw === '--write') {
      if (action !== 'build-index') throw new Error('--write is only valid for build-index');
      write = true;
      continue;
    }
    if (raw === '--no-strict-privacy') {
      if (action !== 'lint' && action !== 'audit') {
        throw new Error('--no-strict-privacy is only valid for lint or audit');
      }
      strictPrivacy = false;
      continue;
    }
    if (raw === '--delete-page') {
      if (action !== 'forget') throw new Error('--delete-page is only valid for forget');
      deletePage = true;
      continue;
    }
    if (raw === '--dry-run') {
      if (action !== 'forget') throw new Error('--dry-run is only valid for forget');
      dryRun = true;
      continue;
    }

    if (raw.startsWith('-')) {
      const { flag, inlineValue, hasInlineValue } = splitFlagToken(args, i);
      if (!VALUE_FLAGS.has(flag)) {
        throw new Error(`unknown wiki argument: ${raw}`);
      }
      const { value, nextIndex } = readFlagValue(args, i, flag, hasInlineValue, inlineValue);
      i = nextIndex;

      switch (flag) {
        case '--template': {
          if (action !== 'init') throw new Error('--template is only valid for init');
          if (!isWikiTemplateId(value)) {
            throw new Error(`--template must be one of: ${WIKI_TEMPLATES.join(', ')}`);
          }
          template = value;
          break;
        }
        case '--source': {
          if (action !== 'inbox') throw new Error('--source is only valid for inbox');
          source = validateSingleLine(value, '--source', MAX_TAG_CHARS);
          break;
        }
        case '--entity': {
          if (action === 'inbox') {
            inboxEntity = validateSingleLine(value, '--entity', MAX_TAG_CHARS);
          } else if (action === 'index') {
            if (indexEntities.length >= MAX_ENTITIES_COUNT) {
              throw new Error(`--entity may be specified at most ${MAX_ENTITIES_COUNT} times`);
            }
            indexEntities.push(validateSingleLine(value, '--entity', MAX_TAG_CHARS));
          } else {
            throw new Error('--entity is only valid for inbox or index');
          }
          break;
        }
        case '--title': {
          if (action !== 'inbox' && action !== 'build-index') {
            throw new Error('--title is only valid for inbox or build-index');
          }
          title = validateSingleLine(value, '--title', MAX_TITLE_CHARS);
          break;
        }
        case '--body': {
          if (action !== 'inbox') throw new Error('--body is only valid for inbox');
          body = validateBodyText(value);
          break;
        }
        case '--kind': {
          if (action !== 'inbox') throw new Error('--kind is only valid for inbox');
          if (!isWikiInboxKind(value)) {
            throw new Error(`--kind must be one of: ${WIKI_INBOX_KINDS.join(', ')}`);
          }
          kind = value;
          break;
        }
        case '--ref': {
          if (action !== 'inbox') throw new Error('--ref is only valid for inbox');
          if (refs.length >= MAX_REFS_COUNT) {
            throw new Error(`--ref may be specified at most ${MAX_REFS_COUNT} times`);
          }
          refs.push(validateSingleLine(value, '--ref', MAX_REF_CHARS));
          break;
        }
        case '--confidence': {
          if (action !== 'inbox') throw new Error('--confidence is only valid for inbox');
          if (!isWikiConfidence(value)) {
            throw new Error(`--confidence must be one of: ${WIKI_CONFIDENCE_LEVELS.join(', ')}`);
          }
          confidence = value;
          break;
        }
        case '--max-lines': {
          if (action !== 'index' && action !== 'build-index') {
            throw new Error('--max-lines is only valid for index or build-index');
          }
          maxLines = parsePositiveInt(value, '--max-lines', 1, WIKI_L1_HARD_MAX_LINES);
          break;
        }
        case '--max-bytes': {
          if (action !== 'index' && action !== 'build-index') {
            throw new Error('--max-bytes is only valid for index or build-index');
          }
          maxBytes = parsePositiveInt(value, '--max-bytes', 32, WIKI_L1_HARD_MAX_BYTES);
          break;
        }
        case '--q': {
          if (action !== 'query') throw new Error('--q is only valid for query');
          queryText = validateSingleLine(value, '--q', MAX_TITLE_CHARS);
          break;
        }
        case '--type': {
          if (action !== 'query') throw new Error('--type is only valid for query');
          entityType = validateSingleLine(value, '--type', MAX_TAG_CHARS);
          break;
        }
        case '--status': {
          if (action !== 'query') throw new Error('--status is only valid for query');
          if (!isWikiPageStatus(value)) {
            throw new Error(`--status must be one of: ${WIKI_PAGE_STATUSES.join(', ')}`);
          }
          statusFilter = value;
          break;
        }
        case '--max-classification': {
          if (action !== 'query' && action !== 'graph' && action !== 'trace') {
            throw new Error('--max-classification is only valid for query, graph, or trace');
          }
          if (!isWikiClassification(value)) {
            throw new Error(
              `--max-classification must be one of: ${WIKI_ONTOLOGY_CLASSIFICATIONS.join(', ')}`,
            );
          }
          maxClassification = value;
          break;
        }
        case '--scope': {
          if (action !== 'query' && action !== 'graph' && action !== 'trace') {
            throw new Error('--scope is only valid for query, graph, or trace');
          }
          if (scopes.length >= MAX_SCOPES_COUNT) {
            throw new Error(`--scope may be specified at most ${MAX_SCOPES_COUNT} times`);
          }
          hasScopeFlag = true;
          scopes.push(validateSingleLine(value, '--scope', MAX_TAG_CHARS));
          break;
        }
        case '--limit': {
          if (action !== 'query') throw new Error('--limit is only valid for query');
          limit = parsePositiveInt(value, '--limit', 1, 100);
          break;
        }
        case '--hops': {
          if (action !== 'graph') throw new Error('--hops is only valid for graph');
          hops = parsePositiveInt(value, '--hops', 1, WIKI_ONTOLOGY_MAX_HOPS);
          break;
        }
        case '--relation': {
          if (action !== 'graph') throw new Error('--relation is only valid for graph');
          if (relationTypes.length >= MAX_RELATIONS_COUNT) {
            throw new Error(`--relation may be specified at most ${MAX_RELATIONS_COUNT} times`);
          }
          relationTypes.push(validateSingleLine(value, '--relation', MAX_TAG_CHARS));
          break;
        }
        case '--max-nodes': {
          if (action !== 'graph') throw new Error('--max-nodes is only valid for graph');
          maxNodes = parsePositiveInt(value, '--max-nodes', 1, 200);
          break;
        }
        case '--max-edges': {
          if (action !== 'graph') throw new Error('--max-edges is only valid for graph');
          maxEdges = parsePositiveInt(value, '--max-edges', 1, 400);
          break;
        }
        case '--overlay': {
          if (action !== 'query' && action !== 'graph' && action !== 'trace') {
            throw new Error('--overlay is only valid for query, graph, or trace');
          }
          if (overlays.length >= WIKI_MAX_OVERLAY_ROOTS) {
            throw new Error(`--overlay may be specified at most ${WIKI_MAX_OVERLAY_ROOTS} times`);
          }
          overlays.push(validateSingleLine(value, '--overlay', MAX_DIR_CHARS));
          break;
        }
        case '--max-page-lines': {
          if (action !== 'audit') throw new Error('--max-page-lines is only valid for audit');
          maxPageLines = parsePositiveInt(value, '--max-page-lines', 20, 2000);
          break;
        }
        case '--stale-days': {
          if (action !== 'audit') throw new Error('--stale-days is only valid for audit');
          staleDays = parsePositiveInt(value, '--stale-days', 1, 3650);
          break;
        }
        case '--reason': {
          if (action !== 'forget') throw new Error('--reason is only valid for forget');
          reason = validateSingleLine(value, '--reason', MAX_TITLE_CHARS);
          break;
        }
      }
      continue;
    }

    positional.push(raw);
  }

  const expectsSecondPositional = action === 'graph' || action === 'trace' || action === 'forget';
  if (positional.length === 0) {
    throw new Error(`${action} requires <dir>`);
  }
  if (expectsSecondPositional) {
    if (positional.length < 2) {
      throw new Error(
        action === 'graph'
          ? 'graph requires <dir> <id-or-keyword>'
          : action === 'forget'
            ? 'forget requires <dir> <entity-id>'
            : 'trace requires <dir> <entity-id-or-page-path>',
      );
    }
    if (positional.length > 2) {
      throw new Error(`unexpected positional argument: ${positional[2]}`);
    }
  } else if (positional.length > 1) {
    throw new Error(`unexpected positional argument: ${positional[1]}`);
  }

  const wikiDir = validateSingleLine(positional[0]!, '<dir>', MAX_DIR_CHARS);
  const principal: WikiOntologyReadPrincipal | undefined =
    maxClassification !== undefined || hasScopeFlag
      ? {
          ...(maxClassification !== undefined ? { maxClassification } : {}),
          ...(hasScopeFlag ? { scopes } : {}),
        }
      : undefined;

  if (action === 'init') {
    return {
      action: 'init',
      wikiDir,
      ...(template ? { template } : {}),
      overwrite,
      json,
    };
  }

  if (action === 'inbox') {
    if (!source) throw new Error('inbox requires --source <src>');
    if (!inboxEntity) throw new Error('inbox requires --entity <entity>');
    if (!title) throw new Error('inbox requires --title <title>');
    if (!body) throw new Error('inbox requires --body <text>');
    return {
      action: 'inbox',
      wikiDir,
      source,
      entity: inboxEntity,
      title,
      body,
      ...(kind ? { kind } : {}),
      refs,
      ...(confidence ? { confidence } : {}),
      json,
    };
  }

  if (action === 'lint') {
    return {
      action: 'lint',
      wikiDir,
      strictPrivacy,
      json,
    };
  }

  if (action === 'index') {
    return {
      action: 'index',
      wikiDir,
      relevantEntities: indexEntities,
      ...(maxLines !== undefined ? { maxLines } : {}),
      ...(maxBytes !== undefined ? { maxBytes } : {}),
      json,
    };
  }

  if (action === 'build-index') {
    return {
      action: 'build-index',
      wikiDir,
      write,
      ...(title ? { title } : {}),
      ...(maxLines !== undefined ? { maxLines } : {}),
      ...(maxBytes !== undefined ? { maxBytes } : {}),
      json,
    };
  }

  if (action === 'query') {
    return {
      action: 'query',
      wikiDir,
      overlays,
      ...(queryText ? { query: queryText } : {}),
      ...(entityType ? { type: entityType } : {}),
      ...(statusFilter ? { status: statusFilter } : {}),
      ...(principal ? { principal } : {}),
      ...(limit !== undefined ? { limit } : {}),
      json,
    };
  }

  if (action === 'graph') {
    const seed = validateSingleLine(positional[1]!, '<id-or-keyword>', MAX_TITLE_CHARS);
    return {
      action: 'graph',
      wikiDir,
      overlays,
      seed,
      ...(hops !== undefined ? { hops } : {}),
      relationTypes,
      ...(principal ? { principal } : {}),
      ...(maxNodes !== undefined ? { maxNodes } : {}),
      ...(maxEdges !== undefined ? { maxEdges } : {}),
      json,
    };
  }

  if (action === 'audit') {
    return {
      action: 'audit',
      wikiDir,
      ...(maxPageLines !== undefined ? { maxPageLines } : {}),
      ...(staleDays !== undefined ? { staleDays } : {}),
      strictPrivacy,
      json,
    };
  }

  if (action === 'forget') {
    if (!reason) throw new Error('forget requires --reason <text>');
    const targetId = validateSingleLine(positional[1]!, '<entity-id>', MAX_TAG_CHARS);
    return {
      action: 'forget',
      wikiDir,
      targetId,
      reason,
      deletePage,
      dryRun,
      json,
    };
  }

  const target = validateSingleLine(positional[1]!, '<entity-id-or-page-path>', MAX_REF_CHARS);
  return {
    action: 'trace',
    wikiDir,
    overlays,
    target,
    ...(principal ? { principal } : {}),
    json,
  };
}

function resolveWikiDir(rawDir: string): string {
  if (rawDir === '~') return homedir();
  if (rawDir.startsWith('~/')) return resolve(homedir(), rawDir.slice(2));
  return resolve(rawDir);
}

function formatInitOutput(result: WikiInitResult): string {
  const lines = [
    `Initialized Compiled Wiki at ${result.root} (template=${result.template})`,
    `Created files (${result.createdFiles.length}): ${result.createdFiles.length > 0 ? result.createdFiles.join(', ') : '(none)'}`,
    `Lint: ${result.lint.ok ? 'PASS' : 'FAIL'} (${result.lint.errors.length} errors, ${result.lint.warnings.length} warnings)`,
  ];
  return lines.join('\n');
}

function formatInboxOutput(result: WikiInboxNoteResult): string {
  const suffix = result.truncated ? ', truncated' : '';
  return [
    `Wrote wiki inbox note: ${result.filename} (${result.lineCount} lines${suffix})`,
    `Path: ${result.path}`,
  ].join('\n');
}

function formatLintOutput(report: WikiLintReport): string {
  const { stats } = report;
  const ledgerSuffix =
    stats.ledgerEntities !== undefined
      ? `, ledger=${stats.ledgerEntities}e/${stats.ledgerRelations ?? 0}r`
      : '';
  const lines: string[] = [
    `Wiki lint: ${report.ok ? 'PASS' : 'FAIL'} `
      + `(${report.errors.length} errors, ${report.warnings.length} warnings; `
      + `pages=${stats.formalPages}, links=${stats.indexedLinks}, inbox=${stats.inboxNotes}, indexLines=${stats.indexLines}${ledgerSuffix})`,
  ];
  for (const error of report.errors) {
    lines.push(`  ERROR: ${error}`);
  }
  for (const warning of report.warnings) {
    lines.push(`  WARN: ${warning}`);
  }
  return lines.join('\n');
}

function appendCliErrors(lines: string[], errors: readonly string[], wikiRoot: string): void {
  if (errors.length === 0) return;
  lines.push(`Errors (${errors.length}):`);
  for (const error of errors) {
    lines.push(`  ERROR: ${error}`);
  }
  lines.push(`Hint: run "botmux wiki lint ${wikiRoot}" for full validation details.`);
}

function formatBuildIndexOutput(result: WikiBuildIndexResult, writeRequested: boolean): string {
  const errors = result.errors ?? [];
  if (!result.written) {
    if (writeRequested || errors.length > 0) {
      const lines = [
        writeRequested
          ? `Refused to overwrite Compiled Wiki L1 index: ${result.indexPath} (existing index.md preserved)`
          : `Compiled Wiki L1 index preview completed with validation errors (${result.lines} lines, ${result.bytes} bytes):`,
      ];
      appendCliErrors(lines, errors, result.root);
      return lines.join('\n');
    }
    return result.markdown.replace(/\n$/, '');
  }
  const lines = [
    `Built Compiled Wiki L1 index: ${result.indexPath} (${result.lines} lines, ${result.bytes} bytes)`,
    `Summary: formalPages=${result.formalPages}, aliases=${result.aliasEntries}, commitments=${result.commitmentEntries}, sharedLedgerEntities=${result.ledgerEntities}${result.truncated ? ' (truncated)' : ''}`,
  ];
  if (result.lint) {
    lines.push(
      `Lint: ${result.lint.ok ? 'PASS' : 'FAIL'} (${result.lint.errors.length} errors, ${result.lint.warnings.length} warnings)`,
    );
    for (const error of result.lint.errors) {
      lines.push(`  ERROR: ${error}`);
    }
    for (const warning of result.lint.warnings) {
      lines.push(`  WARN: ${warning}`);
    }
  }
  return lines.join('\n');
}

function buildOverlayLayerSpecs(wikiDir: string, overlays: readonly string[]): WikiOverlayLayerSpec[] {
  return [
    ...overlays.map((dir, idx) => ({
      id: `overlay-${idx + 1}`,
      role: 'base' as const,
      root: resolveWikiDir(dir),
    })),
    {
      id: 'primary',
      role: 'override' as const,
      root: wikiDir,
    },
  ];
}

function resolveErrorHintRoot(result: { root?: string; layers?: ReadonlyArray<{ root: string }> }): string {
  if (typeof result.root === 'string' && result.root.length > 0) return result.root;
  const primary = result.layers && result.layers.length > 0 ? result.layers[result.layers.length - 1] : undefined;
  return primary?.root ?? '<wikiDir>';
}

function formatQueryOutput(result: WikiOntologyQueryResult | WikiOverlayQueryResult): string {
  if (!result.present) {
    return 'root' in result
      ? `No relational ontology ledger found at ${result.root}/ledger/schema.yaml`
      : 'No relational ontology ledger found across configured overlay layers';
  }
  const layerSuffix = 'layers' in result ? `, layers=${result.layers.length}` : '';
  const lines = [
    `Ontology query "${result.query || '*'}" (${result.hits.length}/${result.totalMatched} hits${layerSuffix}${result.hiddenByPrincipal > 0 ? `, hidden=${result.hiddenByPrincipal}` : ''}):`,
  ];
  for (const hit of result.hits) {
    const e = hit.entity;
    const aliasStr = e.aliases.length > 0 ? ` [aliases: ${e.aliases.join(', ')}]` : '';
    const statusStr = e.status !== 'active' ? ` (${e.status}${e.supersededBy ? ` -> ${e.supersededBy}` : ''})` : '';
    const originStr = 'originLayerId' in e ? ` <${e.originLayerId}>` : '';
    lines.push(`- ${e.id} — ${e.title}${statusStr}${aliasStr}${originStr}`);
    if (e.fact) lines.push(`    ${e.fact}`);
    if (e.redactedFields.length > 0) {
      lines.push(`    [redacted props: ${e.redactedFields.join(', ')}]`);
    }
  }
  appendCliErrors(lines, result.errors, resolveErrorHintRoot(result));
  return lines.join('\n');
}

function formatGraphOutput(result: WikiOntologyGraphResult | WikiOverlayGraphResult): string {
  if (!result.present) {
    return 'root' in result
      ? `No relational ontology ledger found at ${result.root}/ledger/schema.yaml`
      : 'No relational ontology ledger found across configured overlay layers';
  }
  const layerSuffix = 'layers' in result ? `, layers=${result.layers.length}` : '';
  const lines = [
    `Ontology graph seed="${result.seedQuery}" (hops=${result.hops}, seeds=${result.seeds.length}, nodes=${result.nodes.length}, edges=${result.edges.length}${layerSuffix}${result.truncated ? ', truncated' : ''}):`,
  ];
  if (result.nodes.length === 0) {
    lines.push('  (no matching visible entities)');
  } else {
    lines.push('Nodes:');
    for (const node of result.nodes) {
      const factPart = node.fact ? ` — ${node.fact}` : '';
      const originStr = 'originLayerId' in node ? ` <${node.originLayerId}>` : '';
      lines.push(`  * ${node.id} (${node.title})${originStr}${factPart}`);
    }
    if (result.edges.length > 0) {
      lines.push('Edges:');
      for (const edge of result.edges) {
        const qual = edge.qualifier ? ` [${edge.qualifier}]` : '';
        lines.push(`  - ${edge.s} -[${edge.r}]-> ${edge.t}${qual}`);
      }
    }
  }
  appendCliErrors(lines, result.errors, resolveErrorHintRoot(result));
  return lines.join('\n');
}

function formatTraceOutput(result: WikiOntologyTraceResult | WikiOverlayTraceResult): string {
  const lines: string[] = [];
  if (result.resolvedKind === 'not_found') {
    lines.push(`Trace target not found: ${result.target}`);
  } else if (result.resolvedKind === 'denied') {
    lines.push(`Trace target denied by principal boundary: ${result.target}`);
  } else {
    lines.push(`Ontology trace (${result.resolvedKind}): ${result.target}`);
    if (result.entity) {
      lines.push(`  Entity: ${result.entity.id} — ${result.entity.title} (status=${result.entity.status}, classification=${result.entity.classification})`);
      if (result.entity.redactedFields.length > 0) {
        lines.push(`  Redacted props: ${result.entity.redactedFields.join(', ')}`);
      }
    }
    if (result.supersessionChain.length > 1) {
      lines.push(`  Supersession chain: ${result.supersessionChain.join(' -> ')}`);
    }
    if (result.page) {
      lines.push(`  Formal page: ${result.page.relPath} (exists=${result.page.exists}${result.page.updated ? `, updated=${result.page.updated}` : ''})`);
    }
    lines.push(`  Sources (${result.allSources.length}): ${result.allSources.length > 0 ? result.allSources.join(', ') : '(none)'}`);
    lines.push(`  Visible relations: ${result.relations.length}`);
  }
  appendCliErrors(lines, result.errors, resolveErrorHintRoot(result));
  return lines.join('\n');
}

function formatAuditOutput(report: WikiAuditReport): string {
  const s = report.summary;
  const lines = [
    `Wiki audit: ${report.ok ? 'PASS' : 'FAIL'} (healthScore=${report.healthScore}/100; pages=${s.formalPages}, bloated=${s.bloatedPages}, stale=${s.stalePages}, index=${s.indexLines}/${WIKI_L1_HARD_MAX_LINES} lines${s.ledgerPresent ? `, ledger=${s.ledgerEntities}e/${s.ledgerRelations}r, isolated=${s.isolatedEntities}` : ''})`,
  ];
  for (const finding of report.findings) {
    lines.push(`  [${finding.severity.toUpperCase()}] ${finding.code}: ${finding.message}`);
  }
  return lines.join('\n');
}

function formatForgetOutput(receipt: WikiTombstoneReceipt): string {
  const mode = receipt.dryRun ? 'DRY-RUN' : 'PURGED';
  return [
    `Atomic forget (${mode}): ${receipt.targetId} (found=${receipt.found}, reason=${receipt.reason})`,
    `  Stores: ${receipt.purgedStores.length > 0 ? receipt.purgedStores.join(', ') : '(none)'}`,
    `  Removed: entities=${receipt.removedEntities}, relations=${receipt.removedRelations}, inbox=${receipt.removedInboxFiles.length}${receipt.removedPage ? `, page=${receipt.removedPage}` : ''}, rebuiltIndex=${receipt.rebuiltIndex}`,
    `  Post-lint: ${receipt.lintOk ? 'PASS' : 'FAIL'} (${receipt.lintErrors.length} errors)`,
  ].join('\n');
}

export function executeWikiCommand(
  command: WikiCommand,
  opts?: Pick<WikiCommandRunOptions, 'isBlockedInSession' | 'now'>,
): WikiCommandExecutionResult {
  if (command.action === 'help') {
    return {
      exitCode: 0,
      data: { ok: true, usage: WIKI_USAGE },
      output: WIKI_USAGE,
      stream: 'stdout',
    };
  }

  if (opts?.isBlockedInSession && isMutatingWikiCommand(command)) {
    const data = { ok: false, error: WIKI_SESSION_BLOCKED_ERROR };
    return {
      exitCode: 2,
      data,
      output: command.json ? JSON.stringify(data) : WIKI_SESSION_BLOCKED_ERROR,
      stream: command.json ? 'stdout' : 'stderr',
    };
  }

  const wikiDir = resolveWikiDir(command.wikiDir);

  if (command.action === 'init') {
    const result = initCompiledWiki(wikiDir, {
      ...(command.template ? { template: command.template } : {}),
      overwrite: command.overwrite,
      ...(opts?.now ? { now: opts.now() } : {}),
    });
    const data = { ok: true, ...result };
    return {
      exitCode: 0,
      data,
      output: command.json ? JSON.stringify(data) : formatInitOutput(result),
      stream: 'stdout',
    };
  }

  if (command.action === 'inbox') {
    const input: WikiInboxNoteInput = {
      source: command.source,
      entity: command.entity,
      title: command.title,
      body: command.body,
      ...(command.kind ? { kind: command.kind } : {}),
      ...(command.refs.length > 0 ? { refs: command.refs } : {}),
      ...(command.confidence ? { confidence: command.confidence } : {}),
      ...(opts?.now ? { createdAt: opts.now().toISOString() } : {}),
    };
    const result = writeWikiInboxNote(wikiDir, input);
    const data = { ok: true, ...result };
    return {
      exitCode: 0,
      data,
      output: command.json ? JSON.stringify(data) : formatInboxOutput(result),
      stream: 'stdout',
    };
  }

  if (command.action === 'lint') {
    const report = lintCompiledWiki(wikiDir, {
      strictPrivacy: command.strictPrivacy,
    });
    const data = { ...report };
    return {
      exitCode: report.ok ? 0 : 1,
      data,
      output: command.json ? JSON.stringify(data) : formatLintOutput(report),
      stream: 'stdout',
    };
  }

  if (command.action === 'index') {
    const lines = renderWikiL1Index(wikiDir, {
      ...(command.maxLines !== undefined ? { maxLines: command.maxLines } : {}),
      ...(command.maxBytes !== undefined ? { maxBytes: command.maxBytes } : {}),
      ...(command.relevantEntities.length > 0 ? { relevantEntities: command.relevantEntities } : {}),
    });
    const data = { ok: true, wikiDir, lines, lineCount: lines.length };
    return {
      exitCode: 0,
      data,
      output: command.json ? JSON.stringify(data) : lines.join('\n'),
      stream: 'stdout',
    };
  }

  if (command.action === 'build-index') {
    const result = buildWikiL1IndexMarkdown(wikiDir, {
      write: command.write,
      ...(command.title ? { title: command.title } : {}),
      ...(command.maxLines !== undefined ? { maxLines: command.maxLines } : {}),
      ...(command.maxBytes !== undefined ? { maxBytes: command.maxBytes } : {}),
    });
    const buildErrors = result.errors ?? [];
    const ok =
      buildErrors.length === 0 &&
      (!command.write || (result.written && (result.lint ? result.lint.ok : true)));
    const data = { ok, ...result };
    return {
      exitCode: ok ? 0 : 1,
      data,
      output: command.json ? JSON.stringify(data) : formatBuildIndexOutput(result, command.write),
      stream: 'stdout',
    };
  }

  if (command.action === 'query') {
    const queryOpts = {
      ...(command.query ? { query: command.query } : {}),
      ...(command.type ? { type: command.type } : {}),
      ...(command.status ? { status: command.status } : {}),
      ...(command.principal ? { principal: command.principal } : {}),
      ...(command.limit !== undefined ? { limit: command.limit } : {}),
    };
    const result = command.overlays.length > 0
      ? queryWikiOverlay(buildOverlayLayerSpecs(wikiDir, command.overlays), queryOpts)
      : queryWikiOntology(wikiDir, queryOpts);
    const data = { ok: result.errors.length === 0, ...result };
    return {
      exitCode: result.errors.length === 0 ? 0 : 1,
      data,
      output: command.json ? JSON.stringify(data) : formatQueryOutput(result),
      stream: 'stdout',
    };
  }

  if (command.action === 'graph') {
    const graphOpts = {
      ...(command.hops !== undefined ? { hops: command.hops } : {}),
      ...(command.relationTypes.length > 0 ? { relationTypes: command.relationTypes } : {}),
      ...(command.principal ? { principal: command.principal } : {}),
      ...(command.maxNodes !== undefined ? { maxNodes: command.maxNodes } : {}),
      ...(command.maxEdges !== undefined ? { maxEdges: command.maxEdges } : {}),
    };
    const result = command.overlays.length > 0
      ? queryWikiOverlayGraph(buildOverlayLayerSpecs(wikiDir, command.overlays), command.seed, graphOpts)
      : queryWikiGraph(wikiDir, command.seed, graphOpts);
    const data = { ok: result.errors.length === 0, ...result };
    return {
      exitCode: result.errors.length === 0 ? 0 : 1,
      data,
      output: command.json ? JSON.stringify(data) : formatGraphOutput(result),
      stream: 'stdout',
    };
  }

  if (command.action === 'audit') {
    const report = auditCompiledWiki(wikiDir, {
      ...(command.maxPageLines !== undefined ? { maxPageLines: command.maxPageLines } : {}),
      ...(command.staleDays !== undefined ? { staleDays: command.staleDays } : {}),
      strictPrivacy: command.strictPrivacy,
      ...(opts?.now ? { now: opts.now() } : {}),
    });
    const data = { ...report };
    return {
      exitCode: report.ok ? 0 : 1,
      data,
      output: command.json ? JSON.stringify(data) : formatAuditOutput(report),
      stream: 'stdout',
    };
  }

  if (command.action === 'forget') {
    const receipt = atomicForgetWikiEntity(wikiDir, command.targetId, {
      reason: command.reason,
      dryRun: command.dryRun,
      deleteLinkedPage: command.deletePage,
      ...(opts?.now ? { now: opts.now() } : {}),
    });
    const ok = receipt.lintOk;
    const data = { ok, ...receipt };
    return {
      exitCode: ok ? 0 : 1,
      data,
      output: command.json ? JSON.stringify(data) : formatForgetOutput(receipt),
      stream: 'stdout',
    };
  }

  const traceOpts = {
    ...(command.principal ? { principal: command.principal } : {}),
  };
  const result = command.overlays.length > 0
    ? traceWikiOverlayProvenance(buildOverlayLayerSpecs(wikiDir, command.overlays), command.target, traceOpts)
    : traceWikiProvenance(wikiDir, command.target, traceOpts);
  const ok = (result.resolvedKind === 'entity' || result.resolvedKind === 'page') && result.errors.length === 0;
  const data = { ok, ...result };
  return {
    exitCode: ok ? 0 : 1,
    data,
    output: command.json ? JSON.stringify(data) : formatTraceOutput(result),
    stream: 'stdout',
  };
}

export async function runWikiCommand(
  args: readonly string[],
  opts?: WikiCommandRunOptions,
): Promise<number> {
  const out = opts?.stdout ?? ((line: string) => console.log(line));
  const err = opts?.stderr ?? ((line: string) => console.error(line));
  const jsonOutput = args.includes('--json');

  if (
    opts?.isBlockedInSession
    && isMutatingWikiArgs(args)
    && !args.includes('--help')
    && !args.includes('-h')
  ) {
    if (jsonOutput) {
      out(JSON.stringify({ ok: false, error: WIKI_SESSION_BLOCKED_ERROR }));
    } else {
      err(`botmux wiki: ${WIKI_SESSION_BLOCKED_ERROR}`);
    }
    return 2;
  }

  let command: WikiCommand;
  try {
    command = parseWikiCommandArgs(args);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (jsonOutput) {
      out(JSON.stringify({ ok: false, error: message }));
    } else {
      err(`botmux wiki: ${message}`);
    }
    return 2;
  }

  try {
    const result = executeWikiCommand(command, {
      isBlockedInSession: opts?.isBlockedInSession,
      now: opts?.now,
    });
    if (result.stream === 'stderr') {
      err(`botmux wiki: ${result.output}`);
    } else {
      out(result.output);
    }
    return result.exitCode;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (command.action !== 'help' && command.json) {
      out(JSON.stringify({ ok: false, error: message }));
    } else {
      err(`botmux wiki: ${message}`);
    }
    return 1;
  }
}
