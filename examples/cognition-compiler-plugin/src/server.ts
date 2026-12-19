import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync, realpathSync, unlinkSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyMicroFeedbackToState,
  computeShadowPrecision,
  getBudgetOverview,
  setTrustLevelWithAudit,
} from './budget.js';
import { scanBusinessReposReadOnly } from './business-repos.js';
import { CompileBusyError, runSingleWriterCompile } from './compiler.js';
import {
  createCompilerDriver,
  isBusinessProposalKind,
  isBusinessTarget,
  isHashFallbackBusinessTarget,
  isValidBusinessTargetPath,
  normalizeProposalTargetPath,
  validateUnifiedDiffTarget,
  type CompilerDriver,
  type CompilerDriverInput,
  type MockCompilerHandlerOutput,
} from './compiler-drivers.js';
import { resolveTokenForRequest, resolveTokens } from './config.js';
import { buildDigestPreview, selectDigestLoops } from './digest.js';
import { loadEvalBridge, type EvalBridgeHandle } from './eval-bridge.js';
import {
  assertLoopbackBindHost,
  countLines,
  extractBearerToken,
  isAllowedLoopbackHostHeader,
  isAllowedLoopbackOrigin,
  isPlainRecord,
  readBoundedFileNoFollow,
  resolveSafePath,
  safeJsonParse,
  sanitizeSingleLine,
  scrubText,
  scrubValue,
  SecurityError,
  sha256Hex,
  timingSafeTokenEqual,
  tryLstat,
  validateSafeFilenameId,
  validateSafeId,
} from './security.js';
import { PluginStorage } from './storage.js';
import {
  exportTraceBundle,
  filterTraces,
  isProtectedTraceRecord,
  loadAllTraces,
  scanIncrementalTraces,
  toTraceListItem,
  verifyAndImportTraceBundle,
} from './traces.js';
import {
  ACCEPTED_OBSERVATION_SOURCES,
  ACTIVE_OPEN_LOOP_STATUSES,
  MICRO_FEEDBACK_VERDICTS,
  PLUGIN_ID,
  PLUGIN_VERSION,
  TRUST_LEVELS,
  type EvalSnapshotInput,
  type FeedbackIdempotencyRecord,
  type MicroFeedbackVerdict,
  type OpenLoopRecord,
  type PluginCognitionHealthSnapshot,
  type PluginConfig,
  type ResolvedTokens,
  type TrustLevel,
  type WikiConfig,
} from './types.js';
import {
  buildWikiSummary,
  getWikiDiff,
  getWikiHeadShortSha,
  getWikiHistory,
  readWikiPage,
  readWikiTree,
  RevertLintFailedError,
  revertWikiCommit,
  runBotmuxWikiLint,
  writeWikiInboxNoteSafe,
  type WikiLintRunner,
} from './wiki-ops.js';

const BODY_CAP_OBSERVATIONS = 64 * 1024;
const BODY_CAP_CARD_ACTIONS = 256 * 1024;
const BODY_CAP_API_DEFAULT = 256 * 1024;
const BODY_CAP_TRACE_IMPORT = 16 * 1024 * 1024;
const BODY_TIMEOUT_DEFAULT_MS = 15_000;
const BODY_TIMEOUT_IMPORT_MS = 60_000;
const MAX_BODY_CHUNKS_DEFAULT = 4_096;
const MAX_BODY_CHUNKS_IMPORT = 16_384;
const MAX_CONCURRENT_TRACE_IMPORTS = 2;
const MAX_STATIC_ASSET_BYTES = 16 * 1024 * 1024;

const ACCEPTED_SOURCES_SET = new Set<string>(ACCEPTED_OBSERVATION_SOURCES);
const VALID_VERDICTS_SET = new Set<string>(MICRO_FEEDBACK_VERDICTS);
const VALID_TRUST_SET = new Set<string>(TRUST_LEVELS);
const ACTIVE_STATUS_SET = new Set<string>(ACTIVE_OPEN_LOOP_STATUSES);
const ALLOWED_FETCH_SITES = new Set<string>(['same-origin', 'same-site', 'none']);

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

const CSP_HEADER = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
].join('; ');

function setSecurityHeaders(res: ServerResponse, noStore: boolean): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', CSP_HEADER);
  if (noStore) {
    res.setHeader('Cache-Control', 'no-store');
  }
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown, close = false): void {
  if (res.writableEnded) return;
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  setSecurityHeaders(res, true);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', String(payload.byteLength));
  if (close) {
    res.setHeader('Connection', 'close');
    const killTimer = setTimeout(() => {
      try { res.socket?.destroy(); } catch { /* ignore */ }
    }, 100);
    killTimer.unref();
    res.end(payload, () => {
      clearTimeout(killTimer);
      try { res.socket?.destroy(); } catch { /* ignore */ }
    });
    return;
  }
  res.end(payload);
}

function sendApiOk(res: ServerResponse, data: unknown, statusCode = 200): void {
  sendJson(res, statusCode, { ok: true, data });
}

function sendApiError(res: ServerResponse, statusCode: number, code: string, error: string, close = false): void {
  sendJson(res, statusCode, { ok: false, error, code }, close);
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
  opts: { timeoutMs?: number; maxChunks?: number } = {},
): Promise<unknown> {
  const timeoutMs = opts.timeoutMs ?? BODY_TIMEOUT_DEFAULT_MS;
  const maxChunks = opts.maxChunks ?? MAX_BODY_CHUNKS_DEFAULT;
  const clHeader = req.headers['content-length'];
  if (clHeader !== undefined) {
    const rawCl = Array.isArray(clHeader) ? clHeader[0] : clHeader;
    if (!rawCl || !/^\d+$/.test(rawCl.trim())) {
      throw new SecurityError('invalid_content_length', 'Invalid Content-Length header', 400);
    }
    const declared = Number(rawCl.trim());
    if (!Number.isSafeInteger(declared) || declared > maxBytes) {
      throw new SecurityError('payload_too_large', `Request body exceeds ${maxBytes} bytes`, 413);
    }
  }

  return new Promise<unknown>((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let chunkCount = 0;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
    };

    const fail = (err: SecurityError) => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      cleanup();
      req.pause();
      rejectPromise(err);
    };

    const timer = setTimeout(() => {
      fail(new SecurityError('request_timeout', `Request body read timed out (${timeoutMs}ms)`, 408));
    }, timeoutMs);
    timer.unref();

    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      chunkCount += 1;
      if (chunkCount > maxChunks) {
        fail(new SecurityError('too_many_chunks', `Request body exceeded ${maxChunks} chunks`, 413));
        return;
      }
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      total += buf.byteLength;
      if (total > maxBytes) {
        fail(new SecurityError('payload_too_large', `Request body exceeds ${maxBytes} bytes`, 413));
        return;
      }
      chunks.push(buf);
      if (chunks.length >= 64) {
        const merged = Buffer.concat(chunks, total);
        chunks.length = 0;
        chunks.push(merged);
      }
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (total === 0) {
        resolvePromise({});
        return;
      }
      const raw = (chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total)).toString('utf8');
      chunks.length = 0;
      try {
        resolvePromise(safeJsonParse(raw));
      } catch (err) {
        rejectPromise(err);
      }
    };

    const onError = () => {
      fail(new SecurityError('request_read_error', 'Failed to read request body', 400));
    };

    const onAborted = () => {
      fail(new SecurityError('request_aborted', 'Request was aborted by client', 400));
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

function resolveWebRoot(config: PluginConfig): string | undefined {
  const thisDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    config.webDir,
    resolve(thisDir, '../web'),
    resolve(thisDir, '../../web'),
  ].filter((p): p is string => Boolean(p));

  for (const candidate of candidates) {
    const st = tryLstat(candidate);
    if (st && st.isDirectory() && !st.isSymbolicLink() && existsSync(join(candidate, 'index.html'))) {
      try {
        return realpathSync(candidate);
      } catch {
        continue;
      }
    }
  }
  return undefined;
}

function safeDecodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new SecurityError('invalid_url_encoding', 'Malformed URL path encoding', 400);
  }
}

export interface CreateServerOptions {
  config: PluginConfig;
  storage?: PluginStorage;
  tokens?: ResolvedTokens;
  lintRunner?: WikiLintRunner;
  compilerDriver?: CompilerDriver;
  mockCompilerHandler?: (input: CompilerDriverInput) => MockCompilerHandlerOutput | Promise<MockCompilerHandlerOutput>;
  evalBridge?: EvalBridgeHandle;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}

export interface CognitionServerHandle {
  readonly server: Server;
  readonly storage: PluginStorage;
  readonly host: '127.0.0.1';
  port: number;
  start(): Promise<{ host: '127.0.0.1'; port: number }>;
  stop(): Promise<void>;
}

export async function createCognitionServer(opts: CreateServerOptions): Promise<CognitionServerHandle> {
  const config = opts.config;
  const bindHost = assertLoopbackBindHost(config.host);
  const env = opts.env ?? process.env;
  const nowFn = opts.now ?? (() => new Date());
  const startedAtMs = Date.now();
  const storage = opts.storage ?? new PluginStorage(config.stateDir, config.budget.trustLevel);
  const cachedTokens = opts.tokens ?? resolveTokens(config, env);
  const evalBridge = opts.evalBridge ?? await loadEvalBridge({
    evalDir: config.evalDir,
    stateDir: config.stateDir,
    evalModulePath: config.evalModulePath,
    thresholds: config.evalThresholds,
  });
  const driver = opts.compilerDriver ?? createCompilerDriver(config.compiler, opts.mockCompilerHandler);

  let boundPort = config.port;
  let scheduleTimer: NodeJS.Timeout | undefined;
  let activeTraceImports = 0;

  const findWiki = (wikiId: string): WikiConfig => {
    const safeId = validateSafeFilenameId(wikiId, 'wiki_id');
    const found = config.wikis.find((w) => w.id === safeId);
    if (!found) {
      throw new SecurityError('wiki_not_found', `Wiki "${safeId}" not found`, 404);
    }
    return found;
  };

  const runLintAndPersist = (wiki: WikiConfig) => {
    const report = runBotmuxWikiLint(wiki, config.botmuxBin, config.botmuxArgs, opts.lintRunner);
    const nowIso = nowFn().toISOString();
    storage.updateState((st) => {
      const prev = st.wikiStatus[wiki.id];
      st.wikiStatus[wiki.id] = {
        ...(prev?.lastCompiledAt ? { lastCompiledAt: prev.lastCompiledAt } : {}),
        lastLintAt: nowIso,
        lintStatus: report.ok ? 'pass' : 'fail',
        lintErrorCount: report.errors.length,
        lintWarningCount: report.warnings.length,
      };
    });
    return report;
  };

  const buildTelemetrySnapshot = (): PluginCognitionHealthSnapshot => {
    const now = nowFn();
    const state = storage.loadState();
    const loops = storage.loadOpenLoops();
    const budget = getBudgetOverview(state, config.budget, now);
    const byStatus = { watching: 0, nudged: 0, waiting_human: 0, escalated: 0 };
    let totalActive = 0;
    let overdueCount = 0;
    const nowMs = now.getTime();
    const activeLoops: OpenLoopRecord[] = [];

    for (const loop of loops) {
      if (!ACTIVE_STATUS_SET.has(loop.status)) continue;
      totalActive += 1;
      byStatus[loop.status as keyof typeof byStatus] += 1;
      activeLoops.push(loop);
      if (loop.dueAt) {
        const dueMs = Date.parse(loop.dueAt);
        if (Number.isFinite(dueMs) && dueMs <= nowMs) overdueCount += 1;
      }
    }

    const topItems = selectDigestLoops(activeLoops, 3, now)
      .concat(activeLoops.filter((l) => !selectDigestLoops(activeLoops, 3, now).some((t) => t.loopId === l.loopId)))
      .slice(0, 20)
      .map((l) => ({
        loopId: l.loopId,
        kind: l.kind,
        title: sanitizeSingleLine(scrubText(l.title, { salt: storage.redactionSalt, stripHostPaths: true }), 140),
        status: l.status,
        ...(l.dueAt ? { dueAt: l.dueAt } : {}),
      }));

    const wikiSummaries = config.wikis.map((w) => buildWikiSummary(w, state));
    let lintStatus: 'pass' | 'fail' | 'unknown' = 'unknown';
    if (wikiSummaries.some((w) => w.lintStatus === 'fail')) lintStatus = 'fail';
    else if (wikiSummaries.some((w) => w.lintStatus === 'pass')) lintStatus = 'pass';

    let lintErrorCount = 0;
    let indexLines = 0;
    let indexBytes = 0;
    let pendingInboxNotes = 0;
    let lastCompiledAt: string | undefined;
    let revision: string | undefined;
    for (const w of wikiSummaries) {
      lintErrorCount += w.lintErrorCount;
      indexLines += w.indexLines;
      indexBytes += w.indexBytes;
      pendingInboxNotes += w.pendingInboxNotes;
      if (w.lastCompiledAt && (!lastCompiledAt || w.lastCompiledAt > lastCompiledAt)) {
        lastCompiledAt = w.lastCompiledAt;
        revision = w.revision;
      } else if (!revision && w.revision) {
        revision = w.revision;
      }
    }

    const recentFeedback = storage.loadFeedbackLog(7, nowMs);
    const shadow = computeShadowPrecision(recentFeedback);

    return {
      schemaVersion: 1,
      observedAt: nowMs,
      trustLevel: state.trustLevel,
      openLoops: {
        totalActive,
        byStatus,
        overdueCount,
        topItems,
      },
      wikiHealth: {
        lintStatus,
        lintErrorCount,
        indexLines,
        indexBytes,
        pendingInboxNotes,
        ...(lastCompiledAt ? { lastCompiledAt } : {}),
        ...(revision ? { revision } : {}),
      },
      shadowMetrics: {
        windowDays: 7,
        ...(shadow.precisionRate !== undefined ? { precisionRate: shadow.precisionRate } : {}),
        quietDayFalseNudges: shadow.quietDayFalseNudges,
        dailyBudgetUsed: budget.nudgesUsedToday,
        dailyBudgetLimit: budget.dailyNudgeCap,
      },
      presence: {
        mode: budget.inQuietHours ? 'away' : 'available',
        deferringNudges: budget.inQuietHours || state.trustLevel === 'L0',
        deferredCount: state.deferredCount,
        updatedAt: now.toISOString(),
      },
      observationStream: {
        eventsIngested: state.observations.eventsIngested,
        eventsDeduplicated: state.observations.eventsDeduplicated,
        droppedReported: state.observations.droppedReported,
        ...(state.observations.lastDeliveryAt ? { lastDeliveryAt: state.observations.lastDeliveryAt } : {}),
      },
    };
  };

  const getWikiPrivacyDomain = (wiki: WikiConfig): 'personal' | 'team' =>
    wiki.template === 'personal' ? 'personal' : 'team';

  const assertWikiMatchesLoopPrivacy = (
    wiki: WikiConfig,
    loop: OpenLoopRecord | undefined,
    expectedDomain?: string,
  ): void => {
    const wikiDomain = getWikiPrivacyDomain(wiki);
    if (loop?.privacyDomain && loop.privacyDomain !== wikiDomain) {
      throw new SecurityError(
        'privacy_domain_mismatch',
        `Wiki "${wiki.id}" (${wikiDomain}) does not match loop privacyDomain (${loop.privacyDomain})`,
        400,
      );
    }
    if (expectedDomain && expectedDomain !== wikiDomain) {
      throw new SecurityError(
        'privacy_domain_mismatch',
        `Wiki "${wiki.id}" (${wikiDomain}) does not match recorded transaction privacyDomain (${expectedDomain})`,
        400,
      );
    }
  };

  const resolveCorrectionTargetWiki = (
    loop: OpenLoopRecord | undefined,
    explicitTargetWikiId: string | undefined,
  ): WikiConfig => {
    const cleanExplicit = explicitTargetWikiId?.trim() ? validateSafeFilenameId(explicitTargetWikiId.trim(), 'wiki_id') : undefined;
    if (loop?.wikiId) {
      if (cleanExplicit && cleanExplicit !== loop.wikiId) {
        throw new SecurityError(
          'wiki_mismatch',
          `Corrected feedback for loop "${loop.loopId}" must write back to its origin wiki "${loop.wikiId}"`,
          400,
        );
      }
      const bound = config.wikis.find((w) => w.id === loop.wikiId);
      if (bound) {
        assertWikiMatchesLoopPrivacy(bound, loop);
        return bound;
      }
      if (!cleanExplicit) {
        throw new SecurityError(
          'missing_loop_wiki',
          `Origin wiki "${loop.wikiId}" is not configured; provide targetWikiId explicitly`,
          400,
        );
      }
    }
    if (!cleanExplicit) {
      throw new SecurityError(
        'missing_loop_wiki',
        'Loop has no bound wikiId; refusing automatic correction write-back without explicit targetWikiId',
        400,
      );
    }
    const candidate = findWiki(cleanExplicit);
    assertWikiMatchesLoopPrivacy(candidate, loop);
    return candidate;
  };

  const applyFeedback = (input: {
    targetId: string;
    verdict: MicroFeedbackVerdict;
    source: 'card_action' | 'console';
    idempotencyKey?: string;
    snoozeMinutes?: number;
    correctionText?: string;
    targetWikiId?: string;
  }) => storage.withStateLock(() => {
    const now = nowFn();
    const nowIso = now.toISOString();
    const state = storage.loadState();
    if (!state.feedbackTransactions) state.feedbackTransactions = {};
    const loops = storage.loadOpenLoops();
    const loop = loops.find((l) => l.loopId === input.targetId);
    const trimmedCorrection = input.correctionText?.trim() || undefined;
    const needsInbox = input.verdict === 'corrected' && Boolean(trimmedCorrection);

    const txKey = input.idempotencyKey?.trim() || undefined;
    if (txKey) {
      const existingTx = state.feedbackTransactions[txKey];
      if (existingTx?.status === 'applied' || (!existingTx && state.processedFeedbackKeys.includes(txKey))) {
        return {
          duplicate: true,
          verdict: existingTx?.verdict ?? input.verdict,
          trustLevel: existingTx?.resultTrustLevel ?? state.trustLevel,
          downgraded: false,
          loop: undefined,
        };
      }

      let tx: FeedbackIdempotencyRecord;
      if (existingTx && existingTx.status === 'pending') {
        tx = existingTx;
      } else {
        const targetWiki = needsInbox ? resolveCorrectionTargetWiki(loop, input.targetWikiId) : undefined;
        tx = {
          status: 'pending',
          targetId: input.targetId,
          verdict: input.verdict,
          source: input.source,
          createdAt: nowIso,
          updatedAt: nowIso,
          stateApplied: false,
          logAppended: false,
          inboxWritten: false,
          ...(targetWiki
            ? {
                inboxWikiId: targetWiki.id,
                inboxPrivacyDomain: loop?.privacyDomain ?? getWikiPrivacyDomain(targetWiki),
                inboxFilename: `fb-${sha256Hex(txKey).slice(0, 16)}.md`,
              }
            : {}),
          ...(input.snoozeMinutes !== undefined ? { snoozeMinutes: input.snoozeMinutes } : {}),
          ...(trimmedCorrection ? { correctionText: trimmedCorrection } : {}),
        };
        state.feedbackTransactions[txKey] = tx;
        storage.saveState(state);
      }

      if (!tx.stateApplied) {
        const result = applyMicroFeedbackToState({
          state,
          policy: config.budget,
          loop,
          verdict: tx.verdict,
          snoozeMinutes: tx.snoozeMinutes,
          now,
        });
        if (loop) {
          storage.saveOpenLoops(loops);
        }
        tx.stateApplied = true;
        tx.resultTrustLevel = result.newTrustLevel;
        tx.resultDowngraded = result.downgraded;
        tx.resultConsecutiveNoisy = state.consecutiveNoisy;
        tx.updatedAt = nowIso;
        storage.saveState(state);
      }

      if (!tx.logAppended) {
        storage.appendFeedbackLog({
          ts: nowIso,
          targetId: tx.targetId,
          verdict: tx.verdict,
          source: tx.source,
          idempotencyKey: txKey,
          ...(tx.snoozeMinutes !== undefined ? { snoozeMinutes: tx.snoozeMinutes } : {}),
          hasCorrection: Boolean(tx.correctionText),
          trustLevelAfter: tx.resultTrustLevel ?? state.trustLevel,
          consecutiveNoisyAfter: tx.resultConsecutiveNoisy ?? state.consecutiveNoisy,
        });
        tx.logAppended = true;
        tx.updatedAt = nowIso;
        storage.saveState(state);
      }

      if (tx.inboxWikiId && tx.correctionText && !tx.inboxWritten) {
        const targetWiki = findWiki(tx.inboxWikiId);
        const txLoop = loops.find((l) => l.loopId === tx.targetId) ?? loop;
        assertWikiMatchesLoopPrivacy(targetWiki, txLoop, tx.inboxPrivacyDomain);
        // Propagate inbox write errors so the transaction stays `pending` and can be safely compensated on retry.
        writeWikiInboxNoteSafe(
          targetWiki,
          {
            source: tx.source === 'card_action' ? 'micro-feedback' : 'console-feedback',
            entity: loop?.entities[0] || tx.targetId,
            title: `Correction for ${loop?.title || tx.targetId}`,
            body: tx.correctionText,
            kind: 'corrected',
            confidence: 'high',
            ref: tx.targetId,
            deterministicFilename: tx.inboxFilename ?? `fb-${sha256Hex(txKey).slice(0, 16)}.md`,
          },
          storage.redactionSalt,
        );
        tx.inboxWritten = true;
        tx.updatedAt = nowIso;
        storage.saveState(state);
      }

      tx.status = 'applied';
      tx.appliedAt = nowIso;
      tx.updatedAt = nowIso;
      if (!state.processedFeedbackKeys.includes(txKey)) {
        state.processedFeedbackKeys.push(txKey);
      }
      storage.saveState(state);

      return {
        duplicate: false,
        verdict: tx.verdict,
        trustLevel: tx.resultTrustLevel ?? state.trustLevel,
        downgraded: tx.resultDowngraded ?? false,
        consecutiveNoisy: tx.resultConsecutiveNoisy ?? state.consecutiveNoisy,
        loop,
      };
    }

    const targetWiki = needsInbox ? resolveCorrectionTargetWiki(loop, input.targetWikiId) : undefined;
    const result = applyMicroFeedbackToState({
      state,
      policy: config.budget,
      loop,
      verdict: input.verdict,
      snoozeMinutes: input.snoozeMinutes,
      now,
    });

    if (loop) {
      storage.saveOpenLoops(loops);
    }
    storage.saveState(state);

    storage.appendFeedbackLog({
      ts: nowIso,
      targetId: input.targetId,
      verdict: input.verdict,
      source: input.source,
      ...(input.snoozeMinutes !== undefined ? { snoozeMinutes: input.snoozeMinutes } : {}),
      hasCorrection: Boolean(trimmedCorrection),
      trustLevelAfter: state.trustLevel,
      consecutiveNoisyAfter: state.consecutiveNoisy,
    });

    if (targetWiki && trimmedCorrection) {
      writeWikiInboxNoteSafe(
        targetWiki,
        {
          source: input.source === 'card_action' ? 'micro-feedback' : 'console-feedback',
          entity: loop?.entities[0] || input.targetId,
          title: `Correction for ${loop?.title || input.targetId}`,
          body: trimmedCorrection,
          kind: 'corrected',
          confidence: 'high',
          ref: input.targetId,
        },
        storage.redactionSalt,
      );
    }

    return {
      duplicate: false,
      verdict: input.verdict,
      trustLevel: result.newTrustLevel,
      downgraded: result.downgraded,
      consecutiveNoisy: state.consecutiveNoisy,
      loop,
    };
  });

  const requireBearer = (req: IncomingMessage, kind: 'observationsToken' | 'cardActionToken' | 'telemetryToken'): void => {
    const expected = resolveTokenForRequest(kind, config, cachedTokens, env);
    if (!expected) {
      throw new SecurityError('token_not_configured', 'Endpoint authentication token is not configured', 401);
    }
    const provided = extractBearerToken(req.headers.authorization);
    if (!timingSafeTokenEqual(provided, expected)) {
      throw new SecurityError('unauthorized', 'Invalid or missing Bearer token', 401);
    }
  };

  const requireConsoleOriginGuard = (req: IncomingMessage): void => {
    const secFetchSite = req.headers['sec-fetch-site'];
    if (secFetchSite !== undefined) {
      if (typeof secFetchSite !== 'string') {
        throw new SecurityError('forbidden_origin', 'Invalid multi-value Sec-Fetch-Site header', 403);
      }
      const normalized = secFetchSite.trim().toLowerCase();
      if (
        !normalized
        || normalized.includes(',')
        || normalized.includes('cross-site')
        || !ALLOWED_FETCH_SITES.has(normalized)
      ) {
        throw new SecurityError('forbidden_origin', 'Cross-site or non-canonical Sec-Fetch-Site header is forbidden', 403);
      }
    }
    if (!isAllowedLoopbackOrigin(req.headers.origin, boundPort, req.headers.host)) {
      throw new SecurityError('forbidden_origin', 'Origin must match loopback request Host and port', 403);
    }
  };

  const requireConsoleToken = (req: IncomingMessage): void => {
    const expected = resolveTokenForRequest('consoleToken', config, cachedTokens, env);
    if (!expected) {
      throw new SecurityError('auth_not_configured', 'Console token is not configured', 401);
    }
    const rawHeader = req.headers['x-console-token'];
    const provided = typeof rawHeader === 'string' ? rawHeader.trim() : undefined;
    if (!timingSafeTokenEqual(provided, expected)) {
      throw new SecurityError('unauthorized', 'Invalid or missing X-Console-Token', 401);
    }
  };

  const buildWikiEvalSnapshot = (wiki?: WikiConfig): EvalSnapshotInput => {
    const traces = loadAllTraces({
      traceDirs: config.traceDirs,
      traceHubDir: config.traceHubDir,
      salt: storage.redactionSalt,
      redact: true,
    });
    const { skillContents } = scanBusinessReposReadOnly(config.businessRepos, traces, nowFn());
    const skills = skillContents.map((s) => ({
      name: s.name,
      bytes: s.bytes,
      content: s.content,
    }));

    if (!wiki) {
      return { indexLines: 0, pages: [], skills };
    }
    try {
      const tree = readWikiTree(wiki);
      const pages = tree.pages.map((p) => {
        try {
          const full = readWikiPage(wiki, p.path);
          return { path: p.path, title: p.title, summary: p.summary, content: full.content };
        } catch {
          return { path: p.path, title: p.title, summary: p.summary, content: '' };
        }
      });
      return {
        indexLines: countLines(tree.indexMd),
        pages,
        skills,
      };
    } catch {
      return { indexLines: 0, pages: [], skills };
    }
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase();
    if (!isAllowedLoopbackHostHeader(req.headers.host, boundPort > 0 ? boundPort : undefined)) {
      sendApiError(res, 403, 'forbidden_host', 'Non-loopback Host header is rejected');
      return;
    }

    const rawReqUrl = req.url ?? '/';
    const rawPathOnly = rawReqUrl.split('?')[0] ?? '/';
    if (/(?:^|\/)(?:\.\.|%2e%2e|%2e\.|\.%2e)(?:\/|$)/i.test(rawPathOnly)) {
      sendApiError(res, 403, 'path_traversal', 'Path traversal segment is forbidden');
      return;
    }

    let url: URL;
    try {
      url = new URL(rawReqUrl, `http://127.0.0.1:${boundPort || 80}`);
    } catch {
      sendApiError(res, 400, 'invalid_url', 'Malformed request URL');
      return;
    }
    const rawPathname = url.pathname;
    if (rawPathname.includes('\0') || rawPathname.includes('\\')) {
      sendApiError(res, 400, 'invalid_path', 'Invalid characters in request path');
      return;
    }
    const pathname = rawPathname;

    // ---- Upstream Endpoints (CONTRACT.md Section 2.5) ----
    if (pathname === '/health' && method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        pluginId: PLUGIN_ID,
        version: PLUGIN_VERSION,
        uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000),
      });
      return;
    }

    if (pathname === '/favicon.ico' && (method === 'GET' || method === 'HEAD')) {
      setSecurityHeaders(res, true);
      res.statusCode = 204;
      res.end();
      return;
    }

    if (pathname === '/observations' && method === 'POST') {
      requireBearer(req, 'observationsToken');
      const body = await readJsonBody(req, BODY_CAP_OBSERVATIONS);
      if (!isPlainRecord(body) || body.schemaVersion !== 1 || !Array.isArray(body.events)) {
        sendApiError(res, 400, 'invalid_observation_envelope', 'Expected schemaVersion=1 and events array');
        return;
      }
      const dropped = typeof body.droppedSinceLastDelivery === 'number' && Number.isFinite(body.droppedSinceLastDelivery)
        ? Math.max(0, Math.floor(body.droppedSinceLastDelivery))
        : 0;

      const validEvents: Array<{
        eventId: string;
        source: string;
        kind: string;
        state: string;
        textPreview?: string;
        ts: string;
      }> = [];
      for (const ev of body.events) {
        if (!isPlainRecord(ev)) continue;
        if (typeof ev.eventId !== 'string' || !ev.eventId.trim() || ev.eventId.length > 256) continue;
        if (typeof ev.source !== 'string' || !ACCEPTED_SOURCES_SET.has(ev.source)) continue;
        validEvents.push({
          eventId: ev.eventId.trim(),
          source: ev.source,
          kind: typeof ev.kind === 'string' ? sanitizeSingleLine(ev.kind, 64) : 'info',
          state: typeof ev.state === 'string' ? sanitizeSingleLine(ev.state, 32) : 'info',
          ...(typeof ev.textPreview === 'string' ? { textPreview: sanitizeSingleLine(scrubText(ev.textPreview, { salt: storage.redactionSalt, stripHostPaths: true }), 512) } : {}),
          ts: typeof ev.ts === 'string' ? ev.ts : nowFn().toISOString(),
        });
      }

      // Deduplicate by eventId within the batch BEFORE counting and creating failed OpenLoops (P1-04).
      const uniqueById = new Map<string, (typeof validEvents)[number]>();
      let inBatchDupes = 0;
      for (const ev of validEvents) {
        if (uniqueById.has(ev.eventId)) {
          inBatchDupes += 1;
          continue;
        }
        uniqueById.set(ev.eventId, ev);
      }
      const uniqueEvents = [...uniqueById.values()];
      const nowIso = nowFn().toISOString();

      const { ingested, deduplicated } = storage.withStateLock(() => {
        const { newIds, duplicateCount: persistedDupes } = storage.getUnseenObservationIds(
          uniqueEvents.map((e) => e.eventId),
        );
        const newIdSet = new Set(newIds);
        const totalDupes = inBatchDupes + persistedDupes;

        // Create deterministic failed OpenLoops BEFORE marking dedup so replay after crash recovers cleanly without duplicates.
        const failedNew = uniqueEvents.filter((e) => newIdSet.has(e.eventId) && e.state === 'failed');
        if (failedNew.length > 0) {
          storage.updateOpenLoops((loops) => {
            const existingIds = new Set(loops.map((l) => l.loopId));
            for (const ev of failedNew.slice(0, 5)) {
              const loopId = `loop-obs-${sha256Hex(ev.eventId).slice(0, 12)}`;
              if (existingIds.has(loopId)) continue;
              existingIds.add(loopId);
              loops.unshift({
                schemaVersion: 1,
                loopId,
                privacyDomain: 'restricted',
                kind: 'watch',
                title: sanitizeSingleLine(ev.textPreview || `Failed ${ev.source} (${ev.kind})`, 160),
                entities: [],
                status: 'watching',
                openedAt: nowIso,
                updatedAt: nowIso,
                lastEvidenceAt: ev.ts,
                evidenceRefs: [`obs:${ev.source}:${ev.eventId.slice(0, 48)}`],
              });
            }
          });
        }

        storage.markObservationEvents(newIds);
        storage.updateState((st) => {
          st.observations.eventsIngested += newIds.length;
          st.observations.eventsDeduplicated += totalDupes;
          st.observations.droppedReported += dropped;
          st.observations.lastDeliveryAt = nowIso;
        });

        return { ingested: newIds.length, deduplicated: totalDupes };
      });

      sendJson(res, 200, { ok: true, ingested, deduplicated });
      return;
    }

    if (pathname === '/card-actions' && method === 'POST') {
      requireBearer(req, 'cardActionToken');
      const body = await readJsonBody(req, BODY_CAP_CARD_ACTIONS);
      if (!isPlainRecord(body) || !isPlainRecord(body.microFeedback)) {
        sendApiError(res, 400, 'invalid_card_action', 'Expected microFeedback payload');
        return;
      }
      const mf = body.microFeedback;
      if (mf.schemaVersion !== 1 || typeof mf.verdict !== 'string' || !VALID_VERDICTS_SET.has(mf.verdict)) {
        sendApiError(res, 400, 'invalid_micro_feedback', 'Invalid microFeedback schemaVersion or verdict');
        return;
      }
      const targetId = validateSafeId(mf.targetId, 'target_id');
      const idempotencyKey = typeof mf.idempotencyKey === 'string' && mf.idempotencyKey.trim()
        ? sanitizeSingleLine(mf.idempotencyKey, 128)
        : undefined;
      if (!idempotencyKey) {
        sendApiError(res, 400, 'invalid_idempotency_key', 'microFeedback.idempotencyKey is required');
        return;
      }
      const snoozeMinutes = typeof mf.snoozeMinutes === 'number' && Number.isInteger(mf.snoozeMinutes) && mf.snoozeMinutes >= 5 && mf.snoozeMinutes <= 10080
        ? mf.snoozeMinutes
        : undefined;
      const correctionText = typeof mf.correctionText === 'string'
        ? sanitizeSingleLine(scrubText(mf.correctionText, { salt: storage.redactionSalt, stripHostPaths: true }), 1000)
        : undefined;

      const outcome = applyFeedback({
        targetId,
        verdict: mf.verdict as MicroFeedbackVerdict,
        source: 'card_action',
        idempotencyKey,
        snoozeMinutes,
        correctionText,
      });

      // Include schemaVersion: 1 + optional ack so Botmux parsePluginCardActionResponse accepts it alongside CONTRACT.md 2.5 fields.
      sendJson(res, 200, {
        schemaVersion: 1,
        ok: true,
        duplicate: outcome.duplicate,
        verdict: outcome.verdict,
        ack: {
          toast: {
            type: outcome.duplicate ? 'info' : 'success',
            content: outcome.duplicate ? '已记录该反馈' : `已记录反馈：${outcome.verdict}`,
          },
        },
      });
      return;
    }

    if (pathname === '/telemetry' && method === 'GET') {
      requireBearer(req, 'telemetryToken');
      sendJson(res, 200, buildTelemetrySnapshot());
      return;
    }

    // ---- Console REST API (CONTRACT.md Section 3, 28 endpoints) ----
    if (pathname.startsWith('/api/')) {
      if (method !== 'GET' && method !== 'POST' && method !== 'HEAD') {
        sendApiError(res, 405, 'method_not_allowed', 'Method not allowed');
        return;
      }
      requireConsoleOriginGuard(req);
      if (method === 'POST' || config.auth?.requireForReads === true) {
        requireConsoleToken(req);
      }

      // 28. POST /api/auth/verify
      if (pathname === '/api/auth/verify' && method === 'POST') {
        sendApiOk(res, { valid: true });
        return;
      }

      // 1. GET /api/overview
      if (pathname === '/api/overview' && method === 'GET') {
        const now = nowFn();
        const state = storage.loadState();
        const wikis = config.wikis.map((w) => buildWikiSummary(w, state));
        const loops = storage.loadOpenLoops();
        const loopByStatus: Record<string, number> = {
          watching: 0,
          nudged: 0,
          waiting_human: 0,
          escalated: 0,
          resolved: 0,
          dismissed: 0,
        };
        let totalActive = 0;
        let overdueCount = 0;
        const nowMs = now.getTime();
        for (const l of loops) {
          loopByStatus[l.status] = (loopByStatus[l.status] ?? 0) + 1;
          if (ACTIVE_STATUS_SET.has(l.status)) {
            totalActive += 1;
            if (l.dueAt && Date.parse(l.dueAt) <= nowMs) overdueCount += 1;
          }
        }
        const proposals = storage.loadProposals();
        const propCounts = { pending: 0, approved: 0, rejected: 0 };
        for (const p of proposals) {
          if (p.status in propCounts) propCounts[p.status] += 1;
        }
        const traces = loadAllTraces({
          traceDirs: config.traceDirs,
          traceHubDir: config.traceHubDir,
          salt: storage.redactionSalt,
          redact: true,
        });
        let oncall = 0;
        let general = 0;
        let unknown = 0;
        for (const t of traces) {
          if (t.mode === 'general') general += 1;
          else if (t.mode === 'oncall') oncall += 1;
          else unknown += 1;
        }
        const evalRuns = evalBridge.engine.listRuns();
        const recentRuns = storage.loadCompilerRuns().slice(0, 20);
        const status = wikis.some((w) => w.lintStatus === 'fail') ? 'degraded' : 'healthy';

        sendApiOk(res, {
          status,
          authRequiredForWrites: true,
          authRequiredForReads: config.auth?.requireForReads === true,
          trustLevel: state.trustLevel,
          attentionBudget: getBudgetOverview(state, config.budget, now),
          wikis,
          openLoops: { totalActive, byStatus: loopByStatus, overdueCount },
          proposals: propCounts,
          traces: {
            total: traces.length,
            oncall,
            general,
            unknown,
            ...(state.traces.lastIngestedAt ? { lastIngestedAt: state.traces.lastIngestedAt } : {}),
          },
          observations: { ...state.observations },
          latestEval: evalRuns[0] ?? null,
          recentRuns,
        });
        return;
      }

      // 2. GET /api/wikis
      if (pathname === '/api/wikis' && method === 'GET') {
        const state = storage.loadState();
        sendApiOk(res, config.wikis.map((w) => buildWikiSummary(w, state)));
        return;
      }

      // Wiki sub-routes: /api/wikis/:wikiId/(tree|page|history|diff|rollback|lint|inbox)
      const wikiMatch = /^\/api\/wikis\/([^/]+)\/(tree|page|history|diff|rollback|lint|inbox)$/.exec(pathname);
      if (wikiMatch) {
        const wikiId = safeDecodeSegment(wikiMatch[1]!);
        const action = wikiMatch[2]!;
        const wiki = findWiki(wikiId);

        // 3. GET /api/wikis/:wikiId/tree
        if (action === 'tree' && method === 'GET') {
          const lint = runLintAndPersist(wiki);
          const tree = readWikiTree(wiki, lint);
          const sOpts = { salt: storage.redactionSalt, redactImIds: true, stripHostPaths: true };
          sendApiOk(res, {
            ...tree,
            indexMd: scrubText(tree.indexMd, sOpts),
            schemaMd: scrubText(tree.schemaMd, sOpts),
            logMd: scrubText(tree.logMd, sOpts),
            pages: tree.pages.map((p) => ({
              ...p,
              title: scrubText(p.title, sOpts),
              summary: scrubText(p.summary, sOpts),
              sources: p.sources.map((s) => scrubText(s, sOpts)),
            })),
            inbox: tree.inbox.map((n) => ({
              ...n,
              ...(n.title ? { title: scrubText(n.title, sOpts) } : {}),
              content: scrubText(n.content, sOpts),
            })),
          });
          return;
        }

        // 4. GET /api/wikis/:wikiId/page?path=...
        if (action === 'page' && method === 'GET') {
          const pagePath = url.searchParams.get('path') ?? '';
          const page = readWikiPage(wiki, pagePath);
          const sOpts = { salt: storage.redactionSalt, redactImIds: true, stripHostPaths: true };
          sendApiOk(res, {
            ...page,
            content: scrubText(page.content, sOpts),
            frontmatter: scrubValue(page.frontmatter, sOpts),
          });
          return;
        }

        // 5. GET /api/wikis/:wikiId/history?limit=20
        if (action === 'history' && method === 'GET') {
          const limitRaw = Number(url.searchParams.get('limit') ?? '20');
          const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(100, Math.floor(limitRaw)) : 20;
          sendApiOk(res, { commits: getWikiHistory(wiki, limit) });
          return;
        }

        // 6. GET /api/wikis/:wikiId/diff?sha=<sha>
        if (action === 'diff' && method === 'GET') {
          const sha = url.searchParams.get('sha') ?? '';
          const diffData = getWikiDiff(wiki, sha, storage.redactionSalt);
          const sOpts = { salt: storage.redactionSalt, redactImIds: true, stripHostPaths: true };
          sendApiOk(res, {
            sha: diffData.sha,
            message: scrubText(diffData.message, sOpts),
            diff: scrubText(diffData.diff, sOpts),
          });
          return;
        }

        // 7. POST /api/wikis/:wikiId/rollback
        if (action === 'rollback' && method === 'POST') {
          const body = await readJsonBody(req, BODY_CAP_API_DEFAULT);
          if (!isPlainRecord(body)) {
            sendApiError(res, 400, 'invalid_body', 'Expected JSON object');
            return;
          }
          const result = revertWikiCommit(
            wiki,
            body.sha,
            (w) => runBotmuxWikiLint(w, config.botmuxBin, config.botmuxArgs, opts.lintRunner),
            { locksDir: storage.locksDir(), stateDir: storage.stateDir },
          );
          const nowIso = nowFn().toISOString();
          storage.updateState((st) => {
            const prev = st.wikiStatus[wiki.id];
            st.wikiStatus[wiki.id] = {
              ...(prev?.lastCompiledAt ? { lastCompiledAt: prev.lastCompiledAt } : {}),
              lastLintAt: nowIso,
              lintStatus: result.lint.ok ? 'pass' : 'fail',
              lintErrorCount: result.lint.errors.length,
              lintWarningCount: result.lint.warnings.length,
            };
          });
          sendApiOk(res, result);
          return;
        }

        // 8. POST /api/wikis/:wikiId/lint
        if (action === 'lint' && method === 'POST') {
          const lint = runLintAndPersist(wiki);
          sendApiOk(res, { lint: { ok: lint.ok, errors: lint.errors, warnings: lint.warnings, stats: lint.stats } });
          return;
        }

        // 9. POST /api/wikis/:wikiId/inbox
        if (action === 'inbox' && method === 'POST') {
          const body = await readJsonBody(req, BODY_CAP_API_DEFAULT);
          if (!isPlainRecord(body)) {
            sendApiError(res, 400, 'invalid_body', 'Expected JSON object');
            return;
          }
          const written = writeWikiInboxNoteSafe(
            wiki,
            {
              source: typeof body.source === 'string' ? body.source : '',
              entity: typeof body.entity === 'string' ? body.entity : '',
              title: typeof body.title === 'string' ? body.title : '',
              body: typeof body.body === 'string' ? body.body : '',
              kind: typeof body.kind === 'string' ? body.kind : undefined,
              confidence: typeof body.confidence === 'string' ? body.confidence : undefined,
              ref: typeof body.ref === 'string' ? body.ref : undefined,
            },
            storage.redactionSalt,
          );
          sendApiOk(res, { filename: written.filename });
          return;
        }
      }

      // 10. POST /api/compile
      if (pathname === '/api/compile' && method === 'POST') {
        const body = await readJsonBody(req, BODY_CAP_API_DEFAULT);
        const rec = isPlainRecord(body) ? body : {};
        const targetWiki = typeof rec.wikiId === 'string' && rec.wikiId.trim()
          ? findWiki(rec.wikiId.trim())
          : config.wikis[0];
        if (!targetWiki) {
          sendApiError(res, 400, 'no_wiki_configured', 'No wiki is configured');
          return;
        }
        const dryRun = rec.dryRun === true;
        const scanTraces = rec.scanTraces !== false;
        let newTraces: ReturnType<typeof loadAllTraces> = [];
        let nextTraceCursor;
        let traceKeysById: Record<string, string> | undefined;
        if (scanTraces) {
          const scanned = scanIncrementalTraces({
            traceDirs: config.traceDirs,
            traceHubDir: config.traceHubDir,
            cursor: storage.loadTraceCursor(targetWiki.id),
            salt: storage.redactionSalt,
            allowedModes: targetWiki.traceModes,
          });
          newTraces = scanned.newTraces;
          nextTraceCursor = scanned.nextCursor;
          traceKeysById = scanned.traceKeysById;
        }
        const allowedRepoSet = new Set(
          targetWiki.template === 'team' ? (targetWiki.allowedBusinessRepos ?? []) : [],
        );
        const scopedRepos = config.businessRepos.filter((r) => allowedRepoSet.has(r.name));
        let businessRepoSummaries: ReturnType<typeof scanBusinessReposReadOnly>['snapshots'] = [];
        let businessSkillContents: ReturnType<typeof scanBusinessReposReadOnly>['skillContents'] = [];
        if (scopedRepos.length > 0) {
          const oncallTraces = loadAllTraces({
            traceDirs: config.traceDirs,
            traceHubDir: config.traceHubDir,
            salt: storage.redactionSalt,
            redact: true,
          }).filter((t) => t.mode === 'oncall' && t.scope !== 'p2p');
          const scannedRepos = scanBusinessReposReadOnly(scopedRepos, oncallTraces, nowFn());
          businessRepoSummaries = scannedRepos.snapshots;
          businessSkillContents = scannedRepos.skillContents;
        }
        const summary = await runSingleWriterCompile({
          wiki: targetWiki,
          storage,
          driver,
          botmuxBin: config.botmuxBin,
          botmuxArgs: config.botmuxArgs,
          lintRunner: opts.lintRunner,
          newTraces,
          traceKeysById,
          nextTraceCursor,
          businessRepoSummaries,
          businessRepoConfigs: scopedRepos,
          businessSkillContents,
          dryRun,
          now: nowFn(),
        });
        sendApiOk(res, summary);
        return;
      }

      // 11. GET /api/traces
      if (pathname === '/api/traces' && method === 'GET') {
        const all = loadAllTraces({
          traceDirs: config.traceDirs,
          traceHubDir: config.traceHubDir,
          salt: storage.redactionSalt,
          redact: true,
        });
        const filtered = filterTraces(all, {
          mode: url.searchParams.get('mode') ?? undefined,
          status: url.searchParams.get('status') ?? undefined,
          skill: url.searchParams.get('skill') ?? undefined,
          contributor: url.searchParams.get('contributor') ?? undefined,
          q: url.searchParams.get('q') ?? undefined,
        });
        const limitRaw = Number(url.searchParams.get('limit') ?? '50');
        const offsetRaw = Number(url.searchParams.get('offset') ?? '0');
        const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(200, Math.floor(limitRaw)) : 50;
        const offset = Number.isFinite(offsetRaw) && offsetRaw >= 0 ? Math.floor(offsetRaw) : 0;
        sendApiOk(res, {
          total: filtered.length,
          items: filtered.slice(offset, offset + limit).map(toTraceListItem),
        });
        return;
      }

      // 13. GET /api/traces/analytics (must precede /api/traces/:traceId)
      if (pathname === '/api/traces/analytics' && method === 'GET') {
        const all = loadAllTraces({
          traceDirs: config.traceDirs,
          traceHubDir: config.traceHubDir,
          salt: storage.redactionSalt,
          redact: true,
        });
        const feedback = storage.loadFeedbackLog().map((f) => ({ verdict: f.verdict }));
        sendApiOk(res, evalBridge.engine.computeAnalytics(all, feedback));
        return;
      }

      // 14. POST /api/traces/export
      if (pathname === '/api/traces/export' && method === 'POST') {
        const body = await readJsonBody(req, BODY_CAP_API_DEFAULT);
        const rec = isPlainRecord(body) ? body : {};
        if (rec.redact === false) {
          sendApiError(res, 400, 'redaction_required', 'HTTP trace export always requires redaction');
          return;
        }
        const bundle = exportTraceBundle({
          traceDirs: config.traceDirs,
          traceHubDir: config.traceHubDir,
          mode: typeof rec.mode === 'string' ? rec.mode : undefined,
          since: typeof rec.since === 'string' ? rec.since : undefined,
          contributor: typeof rec.contributor === 'string' ? rec.contributor : undefined,
          redact: true,
          keepNames: false,
          now: nowFn(),
        });
        sendApiOk(res, bundle);
        return;
      }

      // 15. POST /api/traces/import (16 MiB cap, 60s timeout, bounded concurrency)
      if (pathname === '/api/traces/import' && method === 'POST') {
        if (activeTraceImports >= MAX_CONCURRENT_TRACE_IMPORTS) {
          sendApiError(res, 429, 'too_many_requests', 'Too many concurrent trace imports; retry shortly', true);
          return;
        }
        activeTraceImports += 1;
        try {
          const body = await readJsonBody(req, BODY_CAP_TRACE_IMPORT, {
            timeoutMs: BODY_TIMEOUT_IMPORT_MS,
            maxChunks: MAX_BODY_CHUNKS_IMPORT,
          });
          const result = verifyAndImportTraceBundle({
            bundle: body,
            hubDir: config.traceHubDir,
            salt: storage.redactionSalt,
            requireRedacted: config.requireRedactedImport === true,
          });
          if (result.imported > 0) {
            storage.updateState((st) => {
              st.traces.lastIngestedAt = nowFn().toISOString();
            });
          }
          sendApiOk(res, result);
          return;
        } finally {
          activeTraceImports -= 1;
        }
      }

      // 16. POST /api/traces/:traceId/distill-eval
      const distillMatch = /^\/api\/traces\/([^/]+)\/distill-eval$/.exec(pathname);
      if (distillMatch && method === 'POST') {
        const traceId = validateSafeFilenameId(safeDecodeSegment(distillMatch[1]!), 'trace_id');
        const all = loadAllTraces({
          traceDirs: config.traceDirs,
          traceHubDir: config.traceHubDir,
          salt: storage.redactionSalt,
          redact: true,
          includeProtected: true,
        });
        const trace = all.find((t) => t.traceId === traceId);
        if (!trace) {
          sendApiError(res, 404, 'trace_not_found', `Trace "${traceId}" not found`);
          return;
        }
        if (isProtectedTraceRecord(trace)) {
          sendApiError(res, 403, 'protected_trace_forbidden', 'Protected or restricted traces cannot be distilled into eval cases');
          return;
        }
        const evalCase = evalBridge.engine.distillCase(trace);
        evalBridge.engine.saveCase(evalCase);
        sendApiOk(res, { evalCase });
        return;
      }

      // 12. GET /api/traces/:traceId
      const traceIdMatch = /^\/api\/traces\/([^/]+)$/.exec(pathname);
      if (traceIdMatch && method === 'GET') {
        const traceId = validateSafeFilenameId(safeDecodeSegment(traceIdMatch[1]!), 'trace_id');
        const all = loadAllTraces({
          traceDirs: config.traceDirs,
          traceHubDir: config.traceHubDir,
          salt: storage.redactionSalt,
          redact: true,
        });
        const trace = all.find((t) => t.traceId === traceId);
        if (!trace) {
          sendApiError(res, 404, 'trace_not_found', `Trace "${traceId}" not found`);
          return;
        }
        sendApiOk(res, trace);
        return;
      }

      // 17. GET /api/loops?status=
      if (pathname === '/api/loops' && method === 'GET') {
        const statusFilter = url.searchParams.get('status')?.trim() ?? '';
        const loops = storage.loadOpenLoops();
        const filtered = statusFilter && statusFilter !== 'all'
          ? statusFilter === 'active'
            ? loops.filter((l) => ACTIVE_STATUS_SET.has(l.status))
            : loops.filter((l) => l.status === statusFilter)
          : loops;
        sendApiOk(res, { items: filtered });
        return;
      }

      // 18. POST /api/loops/:loopId/feedback
      const loopFbMatch = /^\/api\/loops\/([^/]+)\/feedback$/.exec(pathname);
      if (loopFbMatch && method === 'POST') {
        const loopId = validateSafeId(safeDecodeSegment(loopFbMatch[1]!), 'loop_id');
        const body = await readJsonBody(req, BODY_CAP_API_DEFAULT);
        if (!isPlainRecord(body) || typeof body.verdict !== 'string' || !VALID_VERDICTS_SET.has(body.verdict)) {
          sendApiError(res, 400, 'invalid_verdict', 'verdict must be accepted, snoozed, dismissed_noisy, or corrected');
          return;
        }
        const loops = storage.loadOpenLoops();
        if (!loops.some((l) => l.loopId === loopId)) {
          sendApiError(res, 404, 'loop_not_found', `OpenLoop "${loopId}" not found`);
          return;
        }
        const snoozeMinutes = body.snoozeMinutes !== undefined
          ? (typeof body.snoozeMinutes === 'number' && Number.isInteger(body.snoozeMinutes) && body.snoozeMinutes >= 5 && body.snoozeMinutes <= 10080
              ? body.snoozeMinutes
              : (() => { throw new SecurityError('invalid_snooze_minutes', 'snoozeMinutes must be 5..10080', 400); })())
          : undefined;
        const correctionText = typeof body.correctionText === 'string'
          ? sanitizeSingleLine(scrubText(body.correctionText, { salt: storage.redactionSalt, stripHostPaths: true }), 1000)
          : undefined;
        const targetWikiId = typeof body.targetWikiId === 'string' && body.targetWikiId.trim()
          ? validateSafeFilenameId(body.targetWikiId.trim(), 'wiki_id')
          : undefined;
        const idempotencyKey = typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()
          ? sanitizeSingleLine(body.idempotencyKey, 128)
          : undefined;
        const outcome = applyFeedback({
          targetId: loopId,
          verdict: body.verdict as MicroFeedbackVerdict,
          source: 'console',
          ...(idempotencyKey ? { idempotencyKey } : {}),
          snoozeMinutes,
          correctionText,
          ...(targetWikiId ? { targetWikiId } : {}),
        });
        sendApiOk(res, outcome);
        return;
      }

      // 19. GET /api/digest/preview
      if (pathname === '/api/digest/preview' && method === 'GET') {
        const state = storage.loadState();
        const loops = storage.loadOpenLoops();
        sendApiOk(res, buildDigestPreview({
          state,
          policy: config.budget,
          loops,
          salt: storage.redactionSalt,
          now: nowFn(),
        }));
        return;
      }

      // 20. GET /api/proposals?status=&kind=
      if (pathname === '/api/proposals' && method === 'GET') {
        const statusFilter = url.searchParams.get('status')?.trim() ?? '';
        const kindFilter = url.searchParams.get('kind')?.trim() ?? '';
        let items = storage.loadProposals();
        if (statusFilter && statusFilter !== 'all') {
          items = items.filter((p) => p.status === statusFilter);
        }
        if (kindFilter && kindFilter !== 'all') {
          items = items.filter((p) => p.kind === kindFilter);
        }
        sendApiOk(res, { items });
        return;
      }

      // 21. POST /api/proposals/:proposalId/decision
      const propMatch = /^\/api\/proposals\/([^/]+)\/decision$/.exec(pathname);
      if (propMatch && method === 'POST') {
        const proposalId = validateSafeFilenameId(safeDecodeSegment(propMatch[1]!), 'proposal_id');
        const body = await readJsonBody(req, BODY_CAP_API_DEFAULT);
        if (!isPlainRecord(body) || (body.decision !== 'approved' && body.decision !== 'rejected')) {
          sendApiError(res, 400, 'invalid_decision', 'decision must be approved or rejected');
          return;
        }
        // Only allow pending -> approved | rejected transitions; approving exports the scrubbed,
        // target-verified patch inside stateDir/patches/ and cleans it up if persisting proposals.json fails.
        const updatedProposal = storage.withStateLock(() => {
          const proposals = storage.loadProposals();
          const proposal = proposals.find((p) => p.proposalId === proposalId);
          if (!proposal) {
            throw new SecurityError('proposal_not_found', `Proposal "${proposalId}" not found`, 404);
          }
          if (proposal.status !== 'pending') {
            throw new SecurityError(
              'proposal_already_decided',
              `Proposal "${proposalId}" is already ${proposal.status} and cannot transition to ${body.decision}`,
              409,
            );
          }

          let writtenPatchAbs: string | undefined;
          let stalePatchAbs: string | undefined;
          if (body.decision === 'approved') {
            if (isBusinessTarget(proposal)) {
              if (!isBusinessProposalKind(proposal.kind)) {
                throw new SecurityError(
                  'proposal_kind_repo_mismatch',
                  `Proposal kind "${proposal.kind}" cannot target business repo "${proposal.repoName ?? ''}"`,
                  403,
                );
              }
              const originWiki = proposal.wikiId
                ? config.wikis.find((w) => w.id === proposal.wikiId)
                : undefined;
              if (!originWiki) {
                throw new SecurityError(
                  'proposal_wiki_invalid',
                  `Proposal origin wiki "${proposal.wikiId ?? ''}" is no longer configured`,
                  409,
                );
              }
              if (originWiki.template !== 'team' || proposal.privacyDomain !== 'team') {
                throw new SecurityError(
                  'proposal_privacy_violation',
                  'Business proposal can only be approved when origin wiki is team and privacyDomain is team',
                  403,
                );
              }
              const repoName = typeof proposal.repoName === 'string' ? proposal.repoName.trim() : '';
              const repoConfig = repoName
                ? config.businessRepos.find((r) => r.name === repoName)
                : undefined;
              if (
                !repoName
                || !originWiki.allowedBusinessRepos?.includes(repoName)
                || !repoConfig
              ) {
                throw new SecurityError(
                  'proposal_repo_not_allowed',
                  `Business repo "${proposal.repoName ?? ''}" is not allowed for wiki "${originWiki.id}"`,
                  403,
                );
              }
              if (!isValidBusinessTargetPath(proposal.kind, proposal.targetPath, repoConfig)) {
                throw new SecurityError(
                  'proposal_target_invalid',
                  `Target path "${proposal.targetPath}" does not match business proposal kind "${proposal.kind}"`,
                  400,
                );
              }
              const normalizedTarget = normalizeProposalTargetPath(proposal.targetPath);
              if (isHashFallbackBusinessTarget(normalizedTarget)) {
                let existsInRepo = false;
                try {
                  const resolved = resolveSafePath(repoConfig.root, normalizedTarget, { mustExist: true });
                  const st = tryLstat(resolved.absPath);
                  existsInRepo = Boolean(st && st.isFile() && !st.isSymbolicLink());
                } catch {
                  existsInRepo = false;
                }
                if (!existsInRepo) {
                  throw new SecurityError(
                    'proposal_hash_slug_forbidden',
                    `New business target "${proposal.targetPath}" cannot use a hash-fallback slug`,
                    400,
                  );
                }
              }
            }

            const scrubbedDiff = scrubText(proposal.diff, { salt: storage.redactionSalt, redactImIds: true, stripHostPaths: true });
            if (!validateUnifiedDiffTarget(scrubbedDiff, proposal.targetPath)) {
              throw new SecurityError('invalid_proposal_diff', 'Proposal diff header does not strictly match targetPath', 400);
            }
            const patchRel = storage.writeProposalPatch(proposal.proposalId, scrubbedDiff);
            writtenPatchAbs = resolveSafePath(storage.patchesDir(), patchRel.replace(/^patches\//, ''), { mustExist: false }).absPath;
            proposal.diff = scrubbedDiff;
            proposal.patchPath = patchRel;
          } else if (proposal.patchPath) {
            try {
              stalePatchAbs = resolveSafePath(storage.patchesDir(), proposal.patchPath.replace(/^patches\//, ''), { mustExist: false }).absPath;
            } catch {
              stalePatchAbs = undefined;
            }
            delete proposal.patchPath;
          }

          proposal.status = body.decision as 'approved' | 'rejected';
          proposal.reviewedAt = nowFn().toISOString();
          if (typeof body.note === 'string' && body.note.trim()) {
            proposal.reviewNote = sanitizeSingleLine(scrubText(body.note, { salt: storage.redactionSalt, stripHostPaths: true }), 500);
          }

          try {
            storage.saveProposals(proposals);
          } catch (saveErr) {
            if (writtenPatchAbs) {
              try {
                const st = tryLstat(writtenPatchAbs);
                if (st && st.isFile() && !st.isSymbolicLink()) {
                  unlinkSync(writtenPatchAbs);
                }
              } catch {
                // Best-effort cleanup of orphan patch on state persistence failure.
              }
            }
            throw saveErr;
          }

          if (stalePatchAbs) {
            try {
              const st = tryLstat(stalePatchAbs);
              if (st && st.isFile() && !st.isSymbolicLink()) {
                unlinkSync(stalePatchAbs);
              }
            } catch {
              // Ignore best-effort removal of stale patch.
            }
          }
          return proposal;
        });
        sendApiOk(res, updatedProposal);
        return;
      }

      // 22. GET /api/business-repos
      if (pathname === '/api/business-repos' && method === 'GET') {
        const traces = loadAllTraces({
          traceDirs: config.traceDirs,
          traceHubDir: config.traceHubDir,
          salt: storage.redactionSalt,
          redact: true,
        });
        const { snapshots } = scanBusinessReposReadOnly(config.businessRepos, traces, nowFn());
        sendApiOk(res, { repos: snapshots });
        return;
      }

      // 23. POST /api/settings/trust-level
      if (pathname === '/api/settings/trust-level' && method === 'POST') {
        const body = await readJsonBody(req, BODY_CAP_API_DEFAULT);
        if (!isPlainRecord(body) || typeof body.trustLevel !== 'string' || !VALID_TRUST_SET.has(body.trustLevel)) {
          sendApiError(res, 400, 'invalid_trust_level', 'trustLevel must be L0, L1, L2, or L3');
          return;
        }
        const nextLevel = body.trustLevel as TrustLevel;
        let change!: ReturnType<typeof setTrustLevelWithAudit>;
        const state = storage.updateState((st) => {
          change = setTrustLevelWithAudit(st, nextLevel, 'console_setting', nowFn());
        });
        sendApiOk(res, {
          trustLevel: state.trustLevel,
          previousTrustLevel: change.previousTrustLevel,
          consecutiveNoisy: state.consecutiveNoisy,
          resetNoisy: change.resetNoisy,
        });
        return;
      }

      // 24. GET /api/eval/cases
      if (pathname === '/api/eval/cases' && method === 'GET') {
        sendApiOk(res, { cases: evalBridge.engine.listCases() });
        return;
      }

      // 25. GET /api/eval/runs
      if (pathname === '/api/eval/runs' && method === 'GET') {
        sendApiOk(res, { runs: evalBridge.engine.listRuns() });
        return;
      }

      // 26. GET /api/eval/runs/:runId
      const evalRunMatch = /^\/api\/eval\/runs\/([^/]+)$/.exec(pathname);
      if (evalRunMatch && method === 'GET') {
        const runId = validateSafeFilenameId(safeDecodeSegment(evalRunMatch[1]!), 'run_id');
        const run = evalBridge.engine.getRun(runId);
        if (!run) {
          sendApiError(res, 404, 'eval_run_not_found', `Eval run "${runId}" not found`);
          return;
        }
        sendApiOk(res, run);
        return;
      }

      // 27. POST /api/eval/run
      if (pathname === '/api/eval/run' && method === 'POST') {
        const body = await readJsonBody(req, BODY_CAP_API_DEFAULT);
        const rec = isPlainRecord(body) ? body : {};
        const wiki = typeof rec.wikiId === 'string' && rec.wikiId.trim()
          ? findWiki(rec.wikiId.trim())
          : config.wikis[0];
        const headSha = wiki ? getWikiHeadShortSha(wiki) : undefined;
        const baselineLabel = 'empty-wiki';
        const candidateLabel = headSha ? `current-wiki (${headSha})` : 'current-wiki';
        let cases = evalBridge.engine.listCases();
        if (Array.isArray(rec.caseIds)) {
          const wanted = new Set(rec.caseIds.filter((id): id is string => typeof id === 'string'));
          cases = cases.filter((c) => wanted.has(c.caseId));
        }
        const candidateSnapshot = buildWikiEvalSnapshot(wiki);
        const baselineSnapshot: EvalSnapshotInput = {
          indexLines: 0,
          pages: [],
          skills: candidateSnapshot.skills,
        };
        const feedback = storage.loadFeedbackLog(30, nowFn().getTime());
        const { noisyRate } = computeShadowPrecision(feedback);
        const result = evalBridge.engine.runBenchmark({
          baselineLabel,
          candidateLabel,
          ...(wiki ? { wikiId: wiki.id } : {}),
          cases,
          baselineSnapshot,
          candidateSnapshot,
          noisyRate,
          skillsCompared: false,
        });
        sendApiOk(res, result);
        return;
      }

      sendApiError(res, 404, 'not_found', 'API endpoint not found');
      return;
    }

    // ---- Static web/ hosting ----
    if (method !== 'GET' && method !== 'HEAD') {
      sendApiError(res, 405, 'method_not_allowed', 'Method not allowed');
      return;
    }
    const webRoot = resolveWebRoot(config);
    if (!webRoot) {
      sendApiError(res, 404, 'not_found', 'Web UI assets are not installed');
      return;
    }

    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(pathname);
    } catch {
      sendApiError(res, 400, 'invalid_url_encoding', 'Malformed URL path');
      return;
    }
    const rel = decodedPath === '/' ? 'index.html' : decodedPath;
    let target: { absPath: string; relPath: string } | undefined;
    try {
      const candidate = resolveSafePath(webRoot, rel, { allowLeadingSlash: true, mustExist: true });
      const st = tryLstat(candidate.absPath);
      if (st && st.isFile() && !st.isSymbolicLink()) {
        target = candidate;
      }
    } catch (err) {
      if (err instanceof SecurityError && (err.code === 'path_traversal' || err.code === 'symlink_rejected' || err.code === 'symlink_escape' || err.code === 'dotfile_forbidden' || err.code === 'invalid_path')) {
        sendApiError(res, err.statusCode, err.code, err.message);
        return;
      }
      // SPA fallback only for extensionless routes.
      if (!extname(decodedPath)) {
        try {
          const fallback = resolveSafePath(webRoot, 'index.html', { mustExist: true });
          const st = tryLstat(fallback.absPath);
          if (st && st.isFile() && !st.isSymbolicLink()) {
            target = fallback;
          }
        } catch {
          target = undefined;
        }
      }
    }

    if (!target) {
      sendApiError(res, 404, 'not_found', 'Asset not found');
      return;
    }

    const bytes = readBoundedFileNoFollow(target.absPath, MAX_STATIC_ASSET_BYTES);
    const ext = extname(target.relPath).toLowerCase();
    const contentType = CONTENT_TYPES[ext] ?? 'application/octet-stream';
    setSecurityHeaders(res, ext === '.html');
    res.statusCode = 200;
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Length', String(bytes.byteLength));
    if (method === 'HEAD') {
      res.end();
    } else {
      res.end(bytes);
    }
  };

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch((err: unknown) => {
      if (err instanceof RevertLintFailedError) {
        sendJson(res, 422, { ok: false, error: err.message, code: err.code, lint: err.lint });
        return;
      }
      if (err instanceof CompileBusyError) {
        sendApiError(res, 409, err.code, err.message);
        return;
      }
      if (err instanceof SecurityError) {
        const shouldClose = err.statusCode === 413 || err.statusCode === 408 || err.statusCode === 429;
        sendApiError(res, err.statusCode, err.code, err.message, shouldClose);
        return;
      }
      sendApiError(res, 500, 'internal_error', 'Internal server error');
    });
  });

  const runScheduledCompile = async () => {
    if (config.wikis.length === 0) return;
    try {
      const allOncallTraces = loadAllTraces({
        traceDirs: config.traceDirs,
        traceHubDir: config.traceHubDir,
        salt: storage.redactionSalt,
        redact: true,
      }).filter((t) => t.mode === 'oncall' && t.scope !== 'p2p');
      const { snapshots, skillContents } = scanBusinessReposReadOnly(config.businessRepos, allOncallTraces, nowFn());
      for (const wiki of config.wikis) {
        try {
          const scanned = scanIncrementalTraces({
            traceDirs: config.traceDirs,
            traceHubDir: config.traceHubDir,
            cursor: storage.loadTraceCursor(wiki.id),
            salt: storage.redactionSalt,
            allowedModes: wiki.traceModes,
          });
          const allowedRepoSet = new Set(wiki.template === 'team' ? (wiki.allowedBusinessRepos ?? []) : []);
          await runSingleWriterCompile({
            wiki,
            storage,
            driver,
            botmuxBin: config.botmuxBin,
            botmuxArgs: config.botmuxArgs,
            lintRunner: opts.lintRunner,
            newTraces: scanned.newTraces,
            traceKeysById: scanned.traceKeysById,
            nextTraceCursor: scanned.nextCursor,
            businessRepoSummaries: snapshots.filter((s) => allowedRepoSet.has(s.name)),
            businessRepoConfigs: config.businessRepos.filter((r) => allowedRepoSet.has(r.name)),
            businessSkillContents: skillContents.filter((sc) => allowedRepoSet.has(sc.repoName)),
            now: nowFn(),
          });
        } catch {
          // Skip busy or failing wiki in background cycle.
        }
      }
    } catch {
      // Never crash the server from a scheduled compile tick.
    }
  };

  return {
    server,
    storage,
    host: bindHost,
    get port() {
      return boundPort;
    },
    set port(v: number) {
      boundPort = v;
    },
    start() {
      return new Promise((resolvePromise, rejectPromise) => {
        server.once('error', rejectPromise);
        server.listen(config.port, bindHost, () => {
          server.off('error', rejectPromise);
          const addr = server.address();
          if (addr && typeof addr === 'object') {
            boundPort = addr.port;
          }
          if (config.compiler.schedule?.enabled) {
            const intervalMs = Math.max(5, config.compiler.schedule.intervalMinutes) * 60_000;
            scheduleTimer = setInterval(() => {
              void runScheduledCompile();
            }, intervalMs);
            scheduleTimer.unref();
          }
          resolvePromise({ host: bindHost, port: boundPort });
        });
      });
    },
    stop() {
      if (scheduleTimer) {
        clearInterval(scheduleTimer);
        scheduleTimer = undefined;
      }
      return new Promise((resolvePromise, rejectPromise) => {
        if (!server.listening) {
          resolvePromise();
          return;
        }
        server.close((err) => (err ? rejectPromise(err) : resolvePromise()));
      });
    },
  };
}
