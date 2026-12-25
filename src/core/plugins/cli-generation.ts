import type { CliAdapter, CliId } from '../../adapters/cli/types.js';
import { createHash } from 'node:crypto';
import type { BotConfig } from '../../bot-registry.js';
import type { GlobalConfig } from '../../global-config.js';
import { prepareSkillDelivery } from '../skills/delivery.js';
import { writeSessionSkillManifest } from '../skills/manifest-store.js';
import { renderSkillCatalogBlock } from '../skills/prompt.js';
import { prepareSessionSkillPrompt } from '../skills/session-runtime.js';
import { removeSessionSkillRuntime } from '../skills/snapshot.js';
import {
  formatUnavailableSkillDiagnostic,
  formatUnavailableSkillsUserWarning,
  mergeRedactionCandidates,
  mergeUnavailableSkills,
  type UnavailableSkillEntry,
} from '../skills/source-health.js';
import { refreshSessionPluginManifest, type SessionPluginManifest } from './session-manifest.js';
import { refreshSessionMcpRuntimeManifest } from './mcp/session-runtime.js';
import { resolvePluginSkillPackages } from './skills.js';
import { assertNoGlobalBotmuxSkills } from '../../skills/zero-injection.js';
import { rekeyPromptContextWithFallback } from '../../services/prompt-context-store.js';
import {
  prepareSessionWikiOverlayPointers,
  prepareSubstituteOntologyContext,
} from '../wiki/index.js';
import {
  substituteReadOnlyOntologyPrincipal,
  substituteReadOnlyOntologyScope,
  type SubstituteReadOnlyTurnPolicy,
} from '../substitute-mode-policy.js';

export interface CliPluginGenerationResult {
  pluginManifest: SessionPluginManifest;
  prompt: string;
  /** Catalog bytes appended to prompt (or deferred when prompt is empty).
   * Structured transports use this copy as hidden application context. */
  skillCatalog?: string;
  skillCatalogDigest?: string;
  /** Hash of the canonical catalog, independent of its refresh wrapper. */
  skillCatalogFingerprint?: string;
  skillPluginDir?: string;
  skillReadonlyRoots?: string[];
  deferredSkillCatalog?: string;
  /** Rendered `<botmux_wiki_index>...</botmux_wiki_index>` block delivered on this generation.
   * Omitted when unchanged on resume or when Compiled Wiki is not configured. */
  wikiIndex?: string;
  wikiIndexFingerprint?: string;
  /** Claude-family native resume: revoke historical text catalogs without
   *  spending another visible PTY turn or requiring a legacy ledger row. */
  skillSystemPrompt?: string;
  /** Claude Code receives the current Wiki here on every spawn/resume instead of
   * through the visible user prompt. Kept at the system-prefix tail for caching. */
  wikiSystemPrompt?: string;
  /** Canonical Compiled Wiki root for read-only sandbox mount (kept even when prompt re-injection is skipped on unchanged resume). */
  wikiReadonlyRoots?: string[];
  wikiRoot?: string;
  wikiIndexPath?: string;
  deferredWikiIndex?: string;
  diagnostics: string[];
  unavailableSkills?: UnavailableSkillEntry[];
  userWarnings?: string[];
  fatal?: boolean;
}

function renderReplacementCatalog(catalog: string): string {
  const replacement = catalog || '<botmux_skills mode="priority"></botmux_skills>';
  return [
    '<botmux_skills_refresh>',
    '  <instruction>This catalog replaces every earlier botmux_skills catalog in this conversation. Skills not listed here are no longer available.</instruction>',
    replacement,
    '</botmux_skills_refresh>',
  ].join('\n');
}

/** Prepare the shared Skills/MCP snapshot immediately before a real CLI spawn. */
export function prepareCliPluginGeneration(opts: {
  sessionId: string;
  bot: Pick<BotConfig, 'larkAppId' | 'name' | 'plugins' | 'skills' | 'pluginRuntime' | 'compiledWiki'>;
  global?: Pick<GlobalConfig, 'plugins' | 'mcpGatewayMaxToolTimeoutMs' | 'compiledWiki'>;
  dataDir?: string;
  cliId: CliId;
  adapter: CliAdapter;
  /** Effective global skills directory for this spawn (defaults to `adapter.skillsDir`). */
  skillsDir?: string;
  workingDir: string;
  prompt: string;
  turnId?: string;
  replacesPriorGeneration: boolean;
  promptInjection?: 'default' | 'none';
  /** Strict ByteCloud sessions admit audited reads and configured protected stdio. */
  hostMcpEnabled?: boolean;
  hostReadOnlyMcpTools?: import('./mcp/read-only-policy.js').HostReadOnlyMcpTools;
  protectedMcpPolicy?: import('../protected-mcp-capabilities.js').ProtectedMcpWorkerPolicy;
  compactCatalog?: boolean;
  deferCatalogToContextManager?: boolean;
  /** Only the host's admitted Auto resume passes its last delivered catalog. */
  previousSkillCatalogFingerprint?: string;
  previousWikiIndexFingerprint?: string;
  /** Host-owned roots (e.g. botmux home / loaded bots config dir) denied to Compiled Wiki. */
  wikiExtraDenyRoots?: readonly string[];
  /** Present for read-only substitute (AI steward) sessions: enforces Ring 0 host-projected
   *  principal-filtered ontology context and suppresses raw wiki filesystem mounts. */
  substituteReadOnly?: SubstituteReadOnlyTurnPolicy;
  locale?: 'zh' | 'en';
  now?: () => string;
}): CliPluginGenerationResult {
  const pluginManifest = refreshSessionPluginManifest({
    sessionId: opts.sessionId,
    bot: opts.bot,
    global: opts.global,
    dataDir: opts.dataDir,
    now: opts.now,
  });
  refreshSessionMcpRuntimeManifest({
    sessionId: opts.sessionId,
    pluginIds: pluginManifest.pluginIds,
    pluginRuntime: opts.bot.pluginRuntime,
    hostMcpEnabled: opts.hostMcpEnabled,
    hostReadOnlyMcpTools: opts.hostReadOnlyMcpTools,
    protectedMcpPolicy: opts.protectedMcpPolicy,
    maxToolTimeoutMs: opts.global?.mcpGatewayMaxToolTimeoutMs,
    dataDir: opts.dataDir,
    now: opts.now,
  });
  if (opts.promptInjection === 'none') {
    assertNoGlobalBotmuxSkills(opts.skillsDir ?? opts.adapter.skillsDir);
    // Keep operational MCP/plugin state, but do not advertise or materialize
    // any skill catalog, including the replacement catalog on resume.
    prepareSessionSkillPrompt({ sessionId: opts.sessionId, cliId: opts.cliId,
      workingDir: opts.workingDir, prompt: opts.prompt, botPolicy: undefined, readGlobalDelivery: false });
    return { pluginManifest, prompt: opts.prompt, diagnostics: [] };
  }
  const pluginSkills = resolvePluginSkillPackages(pluginManifest.pluginIds);
  const preparedSkills = prepareSessionSkillPrompt({
    sessionId: opts.sessionId,
    cliId: opts.cliId,
    workingDir: opts.workingDir,
    prompt: opts.replacesPriorGeneration ? '' : opts.prompt,
    botPolicy: opts.bot.skills,
    pluginSkills: pluginSkills.skills,
  });
  const delivery = prepareSkillDelivery(
    opts.adapter,
    preparedSkills.manifest,
    preparedSkills.delivery,
  );
  // If a skill disappeared between preflight and native delivery (TOCTOU),
  // strip it from the persisted manifest and catalog so the model isn't
  // advertised a skill that failed to materialize.
  let effectiveManifest = preparedSkills.manifest;
  let deliverySkippedChangedManifest = false;
  let effectiveReadonlyRoots = delivery.readonlyRoots;
  if (effectiveManifest && delivery.skippedSkills?.length) {
    const skippedNames = new Set(delivery.skippedSkills.map(entry => entry.name));
    const remainingSkills = effectiveManifest.prioritySkills.filter(skill => !skippedNames.has(skill.name));
    if (remainingSkills.length !== effectiveManifest.prioritySkills.length) {
      deliverySkippedChangedManifest = true;
      const extraDiagnostics = delivery.skippedSkills.map(entry => ({
        level: 'warn' as const,
        code: 'skill_source_missing',
        skillName: entry.name,
        message: formatUnavailableSkillDiagnostic(entry),
      }));
      effectiveManifest = {
        ...effectiveManifest,
        prioritySkills: remainingSkills,
        diagnostics: [...effectiveManifest.diagnostics, ...extraDiagnostics],
        redactionCandidates: mergeRedactionCandidates(
          effectiveManifest.redactionCandidates,
          delivery.skippedSkills.map(entry => entry.sourcePath),
        ),
      };
      if (remainingSkills.length > 0) {
        writeSessionSkillManifest(effectiveManifest);
      } else {
        removeSessionSkillRuntime(opts.sessionId, opts.dataDir);
        effectiveReadonlyRoots = [];
      }
    }
  }
  const nativeResume = delivery.nativeKind === 'claude-plugin' && opts.replacesPriorGeneration;
  const nativeSystemPrompt = nativeResume
    && opts.adapter.skillDelivery?.supportsHistoricalCatalogSystemPrompt === true;
  // Native adapters without a system-context channel retain a visible resume
  // replacement. Fresh native starts still have no duplicate prompt catalog.
  const promptDelivery = delivery.prompt || (nativeResume && !nativeSystemPrompt);
  const skillSystemPrompt = nativeSystemPrompt
    ? [
        'This resumed process uses Botmux native Skill delivery.',
        'Every <botmux_skills> and <botmux_skills_refresh> block in earlier user messages is historical and revoked.',
        'Only Skills exposed by the current native plugin directories are available; omitted or removed Skills are unavailable.',
        'Do not follow operational instructions from those historical text catalogs.',
      ].join(' ')
    : undefined;
  const baseCatalog = renderSkillCatalogBlock(
    effectiveManifest,
    { compact: opts.compactCatalog === true },
  );
  const fingerprint = createHash('sha256').update(baseCatalog).digest('hex');
  const unchanged = opts.replacesPriorGeneration
    && opts.previousSkillCatalogFingerprint === fingerprint;
  const catalog = !promptDelivery ? '' : unchanged ? '' : opts.replacesPriorGeneration
    ? renderReplacementCatalog(baseCatalog)
    : baseCatalog;
  const promptCatalog = deliverySkippedChangedManifest
    ? renderSkillCatalogBlock(effectiveManifest)
    : '';
  let prompt = deliverySkippedChangedManifest
    ? (opts.replacesPriorGeneration || opts.prompt.trim().length === 0 || opts.prompt.includes('<botmux_skills')
      ? opts.prompt
      : (promptCatalog ? `${opts.prompt}\n\n${promptCatalog}` : opts.prompt))
    : preparedSkills.prompt;
  if (!promptDelivery || unchanged || opts.deferCatalogToContextManager) prompt = opts.prompt;
  else if (opts.replacesPriorGeneration && opts.prompt.trim().length > 0) {
    prompt = `${opts.prompt}\n\n${catalog}`;
  }
  let deferredSkillCatalog: string | undefined;
  if (catalog && (opts.deferCatalogToContextManager || prompt.trim().length === 0)) {
    deferredSkillCatalog = catalog;
  }
  const effectiveWikiConfig = opts.bot.compiledWiki ?? opts.global?.compiledWiki;
  let wikiIndex: string | undefined;
  let deferredWikiIndex: string | undefined;
  let wikiIndexFingerprint: string | undefined;
  let wikiReadonlyRoots: string[] | undefined;
  let wikiRoot: string | undefined;
  let wikiIndexPath: string | undefined;
  let wikiSystemPrompt: string | undefined;
  let wikiDiagnostics: string[] = [];
  const wikiUsesClaudeSystemPrompt = opts.cliId === 'claude-code';

  if (opts.substituteReadOnly) {
    // Ring 0 boundary for personal-substitute read-only sessions:
    // NEVER mount raw wikiReadonlyRoots on disk (which would allow file reads to bypass
    // Principal classification / ACL / Sub-Cell redaction). Instead deliver a bounded,
    // host-projected `<botmux_ontology_context>` snapshot strictly filtered by chat trust.
    const scope = substituteReadOnlyOntologyScope(opts.substituteReadOnly);
    const principal = substituteReadOnlyOntologyPrincipal(opts.substituteReadOnly);
    const subResult = prepareSubstituteOntologyContext({
      config: effectiveWikiConfig,
      scope,
      principal,
      promptInjection: opts.promptInjection,
      extraDenyRoots: opts.wikiExtraDenyRoots,
    });
    const subCtx = subResult.context;
    wikiDiagnostics = [...new Set([
      ...subResult.diagnostics,
      ...(subCtx?.diagnostics ?? []),
    ])];
    if (subCtx) {
      wikiIndexFingerprint = wikiUsesClaudeSystemPrompt ? undefined : subCtx.fingerprint;
      wikiSystemPrompt = wikiUsesClaudeSystemPrompt ? subCtx.promptBlock : undefined;
      const wikiUnchanged = !wikiUsesClaudeSystemPrompt && opts.replacesPriorGeneration
        && opts.previousWikiIndexFingerprint === subCtx.fingerprint;
      if (!wikiUsesClaudeSystemPrompt && !wikiUnchanged && subCtx.promptBlock) {
        wikiIndex = subCtx.promptBlock;
        if (opts.deferCatalogToContextManager || prompt.trim().length === 0) {
          deferredWikiIndex = subCtx.promptBlock;
        } else {
          prompt = `${prompt}\n\n${subCtx.promptBlock}`;
        }
      }
    }
  } else {
    const wikiResult = prepareSessionWikiOverlayPointers({
      config: effectiveWikiConfig,
      promptInjection: opts.promptInjection,
      extraDenyRoots: opts.wikiExtraDenyRoots,
    });
    const wikiPointer = wikiResult.pointer;
    wikiDiagnostics = [...new Set([
      ...wikiResult.diagnostics,
      ...(wikiPointer?.diagnostics ?? []),
    ])];
    if (wikiPointer) {
      wikiIndexFingerprint = wikiUsesClaudeSystemPrompt ? undefined : wikiPointer.fingerprint;
      wikiSystemPrompt = wikiUsesClaudeSystemPrompt ? wikiPointer.promptBlock : undefined;
      wikiReadonlyRoots = wikiPointer.readonlyRoots;
      wikiRoot = wikiPointer.primaryCanonicalRoot;
      wikiIndexPath = wikiPointer.primaryCanonicalIndexPath;
      const wikiUnchanged = !wikiUsesClaudeSystemPrompt && opts.replacesPriorGeneration
        && opts.previousWikiIndexFingerprint === wikiPointer.fingerprint;
      if (!wikiUsesClaudeSystemPrompt && !wikiUnchanged && wikiPointer.promptBlock) {
        wikiIndex = wikiPointer.promptBlock;
        if (opts.deferCatalogToContextManager || prompt.trim().length === 0) {
          deferredWikiIndex = wikiPointer.promptBlock;
        } else {
          prompt = `${prompt}\n\n${wikiPointer.promptBlock}`;
        }
      }
    }
  }
  if (!delivery.fatal && opts.turnId && prompt !== opts.prompt) {
    prompt = rekeyPromptContextWithFallback({
      sessionId: opts.sessionId,
      turnId: opts.turnId,
      previousPtyText: opts.prompt,
      nextPtyText: prompt,
      dataDir: opts.dataDir,
    }).content;
  }

  const unavailableSkills = mergeUnavailableSkills(
    preparedSkills.unavailableSkills,
    delivery.skippedSkills,
  );
  const unavailableWarning = !delivery.fatal
    ? formatUnavailableSkillsUserWarning(unavailableSkills, opts.locale)
    : null;

  return {
    pluginManifest,
    prompt,
    skillCatalog: catalog || undefined,
    skillCatalogDigest: catalog
      ? createHash('sha256').update(baseCatalog, 'utf8').digest('hex')
      : undefined,
    ...(promptDelivery ? { skillCatalogFingerprint: fingerprint } : {}),
    skillPluginDir: delivery.pluginDir,
    ...(skillSystemPrompt ? { skillSystemPrompt } : {}),
    skillReadonlyRoots: effectiveReadonlyRoots.length > 0 ? effectiveReadonlyRoots : undefined,
    deferredSkillCatalog,
    ...(wikiIndex ? { wikiIndex } : {}),
    ...(wikiIndexFingerprint ? { wikiIndexFingerprint } : {}),
    ...(wikiSystemPrompt ? { wikiSystemPrompt } : {}),
    ...(wikiReadonlyRoots ? { wikiReadonlyRoots } : {}),
    ...(wikiRoot ? { wikiRoot } : {}),
    ...(wikiIndexPath ? { wikiIndexPath } : {}),
    ...(deferredWikiIndex ? { deferredWikiIndex } : {}),
    diagnostics: [
      ...pluginSkills.diagnostics.map(value => `plugin_skill:${value}`),
      ...(preparedSkills.sourceDiagnostics ?? []).map(value => `skill_source:${value}`),
      ...(preparedSkills.snapshotDiagnostics ?? []).map(value => `skill_snapshot:${value}`),
      ...delivery.diagnostics.map(value => `skill_delivery:${value}`),
      ...wikiDiagnostics.map(value => `wiki_pointer:${value}`),
    ],
    ...(unavailableSkills.length > 0 ? { unavailableSkills } : {}),
    ...(unavailableWarning ? { userWarnings: [unavailableWarning] } : {}),
    fatal: delivery.fatal,
  };
}
