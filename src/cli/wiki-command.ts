import { homedir } from 'node:os';
import { resolve } from 'node:path';
import {
  WIKI_INBOX_KINDS,
  WIKI_L1_HARD_MAX_BYTES,
  WIKI_L1_HARD_MAX_LINES,
  WIKI_TEMPLATES,
  initCompiledWiki,
  lintCompiledWiki,
  renderWikiL1Index,
  writeWikiInboxNote,
  type WikiInboxKind,
  type WikiInboxNoteInput,
  type WikiInboxNoteResult,
  type WikiInitResult,
  type WikiLintReport,
  type WikiTemplateId,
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

const WIKI_USAGE = [
  'usage: botmux wiki init <dir> [--template personal|team|research] [--overwrite] [--json]',
  '       botmux wiki inbox <dir> --source <src> --entity <entity> --title <title> --body <text>',
  '         [--kind entity|topic|decision|preference|pattern|human_feedback|corrected]',
  '         [--ref <ref>] [--confidence low|medium|high] [--json]',
  '       botmux wiki lint <dir> [--no-strict-privacy] [--json]',
  '       botmux wiki index <dir> [--entity <e>] [--max-lines <n>] [--max-bytes <n>] [--json]',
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
]);

const FREE_TEXT_VALUE_FLAGS = new Set([
  '--body',
  '--title',
  '--ref',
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

function isMutatingWikiAction(action: string | undefined): boolean {
  return action === 'init' || action === 'inbox';
}

export function parseWikiCommandArgs(args: readonly string[]): WikiCommand {
  if (args.length === 0) {
    return { action: 'help' };
  }
  const action = args[0];
  if (action === '--help' || action === '-h' || action === 'help') {
    return { action: 'help' };
  }
  if (action !== 'init' && action !== 'inbox' && action !== 'lint' && action !== 'index') {
    throw new Error(`unknown wiki subcommand: ${action}\n${WIKI_USAGE}`);
  }

  let json = false;
  let template: WikiTemplateId | undefined;
  let overwrite = false;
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
    if (raw === '--no-strict-privacy') {
      if (action !== 'lint') throw new Error('--no-strict-privacy is only valid for lint');
      strictPrivacy = false;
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
          if (action !== 'inbox') throw new Error('--title is only valid for inbox');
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
          if (action !== 'index') throw new Error('--max-lines is only valid for index');
          maxLines = parsePositiveInt(value, '--max-lines', 1, WIKI_L1_HARD_MAX_LINES);
          break;
        }
        case '--max-bytes': {
          if (action !== 'index') throw new Error('--max-bytes is only valid for index');
          maxBytes = parsePositiveInt(value, '--max-bytes', 32, WIKI_L1_HARD_MAX_BYTES);
          break;
        }
      }
      continue;
    }

    positional.push(raw);
  }

  if (positional.length === 0) {
    throw new Error(`${action} requires <dir>`);
  }
  if (positional.length > 1) {
    throw new Error(`unexpected positional argument: ${positional[1]}`);
  }
  const wikiDir = validateSingleLine(positional[0]!, '<dir>', MAX_DIR_CHARS);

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

  return {
    action: 'index',
    wikiDir,
    relevantEntities: indexEntities,
    ...(maxLines !== undefined ? { maxLines } : {}),
    ...(maxBytes !== undefined ? { maxBytes } : {}),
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
  const lines: string[] = [
    `Wiki lint: ${report.ok ? 'PASS' : 'FAIL'} `
      + `(${report.errors.length} errors, ${report.warnings.length} warnings; `
      + `pages=${stats.formalPages}, links=${stats.indexedLinks}, inbox=${stats.inboxNotes}, indexLines=${stats.indexLines})`,
  ];
  for (const error of report.errors) {
    lines.push(`  ERROR: ${error}`);
  }
  for (const warning of report.warnings) {
    lines.push(`  WARN: ${warning}`);
  }
  return lines.join('\n');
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

  if (opts?.isBlockedInSession && isMutatingWikiAction(command.action)) {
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

export async function runWikiCommand(
  args: readonly string[],
  opts?: WikiCommandRunOptions,
): Promise<number> {
  const out = opts?.stdout ?? ((line: string) => console.log(line));
  const err = opts?.stderr ?? ((line: string) => console.error(line));
  const jsonOutput = args.includes('--json');

  if (
    opts?.isBlockedInSession
    && isMutatingWikiAction(args[0])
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
