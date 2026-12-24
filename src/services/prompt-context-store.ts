/**
 * prompt-context-store.ts
 *
 * Per-turn sidecar for UserPromptSubmit hook 注入（#794 P1 方向 B）。
 *
 * daemon 在把 user turn 写入 PTY **之前**，把该轮的 envelope（reminder/whiteboard）
 * 写到这里；`botmux user-prompt-hook` 子进程被 Claude Code 唤起时，经 daemon IPC
 * claim/pop 对应 envelope，以 additionalContext 注入为该轮 system-reminder。
 *
 * 为什么 claim/pop 在宿主侧 + turnId 权威绑定（review HIGH-1/HIGH-2 根治）：
 * - HIGH-1（同正文丢轮/串轮）：旧实现用 (fingerprint, nonce) FIFO，某轮 hook 没 claim
 *   时，下一轮的唯一一次 claim 会按 FIFO 拿到**上一轮的旧 envelope**，后续同正文轮
 *   全体错位。现改为 (sessionId, turnId, fingerprint) 权威绑定：每条 sidecar 带
 *   turnId，claim 时按 daemon 的权威 turnId（managedTurnOrigin.turnId）精确取，
 *   漏 claim 只孤儿化自己那条，不污染后续轮。
 * - HIGH-2（沙箱消费 no-op）：`prompt-ctx/<sid>` 在沙箱里是 read-only bind，hook
 *   子进程在沙箱内 unlink 必失败。消费（unlink）改到宿主 daemon 执行，沙箱内只读
 *   不写；也绝不把目录改可写（那会给沙箱里的模型伪造 sidecar 的能力）。
 * - paste 污染：全量 hash 失配时，前缀兜底**按 turnId 定域**扫描——每轮至多一条
 *   sidecar，不存在"多条同前缀碰撞"，0 或 1 条，确定。
 * - inline 检测：有权威 turnId 后不再需要脆弱的文本形状启发式。daemon 只返回
 *   当前 turnId 的 envelope，上一轮的 stale sidecar 永远不会被返回，天然无双注入。
 *
 * 为什么用文件而不是纯内存：daemon 重启后未消费的 sidecar 不丢（24h TTL 兜底）。
 * claim 走 daemon IPC，任何读失败/未命中 → undefined（调用方空输出，fail-open）。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../config.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { unwrapClaudePastedContent } from '../utils/prompt-display-strip.js';
import { CLAUDE_STRIPPED_INVISIBLE_RE, normaliseForFingerprint } from './claude-transcript.js';
import { sessionRulesIn } from './codex-session-rules.js';

/** sidecar 保留上限：超出按 mtime 淘汰最旧的。 */
const SIDECAR_MAX_FILES = 100;
/** sidecar 最长保留 24h（resume 后旧轮的 hook 不会重放，只有新轮才触发）。 */
const SIDECAR_TTL_MS = 24 * 60 * 60 * 1000;
/** 前缀兜底匹配长度：与 makeSubmitFingerprint 一致，足以覆盖 paste 污染前的完好区。 */
const PREFIX_FALLBACK_LEN = 30;

/** 写侧/台账身份归一化：去除 Claude PTY 写入会剥离的不可见字符并折叠空白。
 *  刻意**不**在这里解包 `<pasted_content>`：用户真正输入的字面包装元素是逻辑
 *  正文，写 sidecar、rekey 与 WrittenInputLedger 必须保留它和壳内正文的区分，
 *  否则字面包装轮会与普通壳内正文轮共享指纹，导致跨轮误归属、rejectDuplicate
 *  误判 duplicate。Claude 的传输壳只在 hook 读回侧由 buildHookPromptKeyCandidates 生成的
 *  unwrapped 候选覆盖，raw 候选始终保留原文身份。 */
function normalisePromptKeyText(text: string): string {
  return normaliseForFingerprint(text.replace(CLAUDE_STRIPPED_INVISIBLE_RE, ''));
}

function sessionDir(sessionId: string, dataDir = config.session.dataDir): string {
  return join(dataDir, 'prompt-ctx', sessionId);
}

/** 全量指纹：去除 Claude PTY 会剥离的不可见字符并 normalise 后 sha256（hex）。主键，无前缀碰撞。 */
export function fingerprintPromptText(text: string): string {
  return createHash('sha256').update(normalisePromptKeyText(text), 'utf8').digest('hex');
}

/** 前缀指纹：与全量指纹同口径归一化后取前 N 字符。仅用于 paste 污染时的兜底匹配。 */
export function prefixOf(text: string): string {
  return normalisePromptKeyText(text).slice(0, PREFIX_FALLBACK_LEN);
}

/** 一个方向的键身份：全量指纹 + 可选前缀兜底。 */
export interface PromptKeyCandidate {
  fingerprint: string;
  prefix?: string;
}

/**
 * Hook 读回侧的键候选，按优先级排序：
 * 1. raw：hook 收到的 prompt 原文身份。这是最强的直接匹配——若它精确命中某条
 *    写侧 sidecar，说明 hook 文本就是某轮写入的逻辑正文（包括用户自己输入的、
 *    开闭 id 一致的字面 `<pasted_content>` 元素），不得再把它当传输壳剥掉；
 * 2. unwrapped：仅当整段文本确实是 id 一致的 `<pasted_content>` 包装（解包后
 *    文本不同）时，追加「脱至多一层传输壳」后的身份，覆盖 Claude Code ≥2.1.33x
 *    给多行 bracketed paste 套 outer 壳、而 sidecar 按原始逻辑正文定键的形状。
 *
 * 消费方（daemon claim 与 worker 台账）按候选顺序做单次精确、唯一消歧：raw
 * 精确命中即定；raw 无命中才用后续候选。id 不一致/非完整锚定的字面元素不会产生
 * unwrapped 候选，与 #4765 的保守规则一致。
 */
export function buildHookPromptKeyCandidates(prompt: string): PromptKeyCandidate[] {
  const candidates: PromptKeyCandidate[] = [
    { fingerprint: fingerprintPromptText(prompt), prefix: prefixOf(prompt) },
  ];
  const unwrapped = unwrapClaudePastedContent(prompt);
  if (unwrapped !== prompt) {
    candidates.push({ fingerprint: fingerprintPromptText(unwrapped), prefix: prefixOf(unwrapped) });
  }
  return candidates;
}

/** 已消费 hook raw 身份的墓碑路径：放在 sidecar 目录下的 `.spent/` 子目录，
 *  不参与 sidecar 的精确/前缀扫描与淘汰（扫描只认 `*.json` sidecar 文件名），
 *  会话关闭 `removePromptContextDir` 递归删除整个目录时一并清除。 */
function spentHookMarkerPath(dir: string, rawFingerprint: string): string {
  return join(dir, '.spent', `${rawFingerprint}.json`);
}

/** 记录一个已成功 claim 的 hook raw 身份。best-effort：墓碑写失败只削弱重放
 *  防护，不影响已经完成的 envelope 投递与 sidecar 消费。墓碑落盘使重放防护在
 *  daemon 重启、内存状态丢失后仍然成立。 */
function recordSpentHookIdentity(dir: string, rawFingerprint: string): void {
  try {
    const spentDir = join(dir, '.spent');
    mkdirSync(spentDir, { recursive: true, mode: 0o700 });
    atomicWriteFileSync(spentHookMarkerPath(dir, rawFingerprint), JSON.stringify({
      version: 1,
      rawFingerprint,
      createdAt: Date.now(),
    }) + '\n', { mode: 0o600, followTargetSymlink: false });
  } catch { /* 墓碑失败不阻断 claim 主路径 */ }
}

/** turnId 文件名键：全量 sha256(turnId) hex。
 * 不用 lossy sanitize（非字母数字转 _）：两个近似 turnId（如 `turn/a` 与 `turn?a`）
 * 会撞同一文件名，后写覆盖前写，exact pop 又不回校验 payload → 跨轮串投。
 * 全量 hash 使碰撞密码学不可行；payload 另存 raw turnId 供回校验（defense-in-depth）。 */
function turnIdKey(turnId: string): string {
  return createHash('sha256').update(turnId, 'utf8').digest('hex');
}

export type PromptContextWriteResult = 'written' | 'duplicate' | 'failed';

/** Restore an envelope onto the visible prompt when its sidecar cannot be used. */
export function inlinePromptContext(content: string, envelope?: string): string {
  return envelope ? `${envelope}\n\n${content}` : content;
}

/**
 * daemon 侧：写 per-turn sidecar。调用方必须检查返回值：只有 `written` 才能
 * 安全发送去壳正文；`duplicate`（显式启用）与 `failed` 都必须回退 inline。
 * 原子写（tmp + rename），文件名带 turnId：(fingerprint, turnId) 唯一确定一条。
 */
export function writePromptContext(
  sessionId: string,
  turnId: string,
  ptyText: string,
  envelope: string,
  opts?: { rejectDuplicate?: boolean; dataDir?: string },
): PromptContextWriteResult {
  try {
    const dir = sessionDir(sessionId, opts?.dataDir);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const key = turnIdKey(turnId);
    const suffix = `.${key}.json`;
    const fingerprint = fingerprintPromptText(ptyText);
    const file = join(dir, `${fingerprint}${suffix}`);
    if (opts?.rejectDuplicate && readdirSync(dir).some(existing =>
      existing.startsWith(`${fingerprint}.`) && !existing.endsWith(suffix))) {
      return 'duplicate';
    }
    const payload = JSON.stringify({
      version: 3,
      envelope,
      prefix: prefixOf(ptyText),
      fingerprint,
      turnId,
      createdAt: Date.now(),
    }) + '\n';
    atomicWriteFileSync(file, payload, { mode: 0o600, followTargetSymlink: false });
    // Maintain the single-sidecar-per-turn invariant: remove any earlier file
    // for the same turnId (e.g. rebuild/retry with different text) after the
    // new sidecar has landed atomically.
    for (const existing of readdirSync(dir)) {
      if (!existing.endsWith(suffix)) continue;
      const existingFull = join(dir, existing);
      if (existingFull === file) continue;
      try { unlinkSync(existingFull); } catch { /* best-effort */ }
    }
    pruneSidecars(dir, file);
    return 'written';
  } catch {
    return 'failed';
  }
}

/**
 * daemon 侧：投递前正文被改写（共享背景在真正出队时按已覆盖来源做了减法）后，
 * 把该轮 sidecar 重新按最终 PTY 文本定键，否则 hook 按新文本的 hash/prefix
 * claim 为空，reminder/sender 随之丢失。精确命中旧指纹就改它；没有旧指纹时按
 * turnId 定域找到该轮唯一一条也改它。best-effort，不影响主路径。
 */
export function rekeyPromptContext(
  sessionId: string,
  turnId: string,
  previousPtyText: string,
  nextPtyText: string,
  dataDir?: string,
  extra: { typed?: true } = {},
): boolean {
  try {
    if (previousPtyText === nextPtyText) return false;
    const dir = sessionDir(sessionId, dataDir);
    if (!existsSync(dir)) return false;
    const key = turnIdKey(turnId);
    const suffix = `.${key}.json`;
    const nextFingerprint = fingerprintPromptText(nextPtyText);
    // Never create the same-fingerprint/different-turn ambiguity that the claim
    // path deliberately refuses. The caller can still inline the new turn.
    if (readdirSync(dir).some(file => file.startsWith(`${nextFingerprint}.`) && !file.endsWith(suffix))) {
      return false;
    }
    const exact = join(dir, `${fingerprintPromptText(previousPtyText)}${suffix}`);
    const candidates = existsSync(exact) ? [exact]
      : readdirSync(dir).filter((f) => f.endsWith(suffix)).map((f) => join(dir, f));
    if (candidates.length !== 1) return false;
    const parsed = JSON.parse(readFileSync(candidates[0], 'utf8'));
    if (typeof parsed?.envelope !== 'string' || parsed.turnId !== turnId) return false;
    const next = join(dir, `${nextFingerprint}${suffix}`);
    atomicWriteFileSync(next, JSON.stringify({
      ...parsed,
      ...extra,
      prefix: prefixOf(nextPtyText),
      fingerprint: nextFingerprint,
    }) + '\n', { mode: 0o600, followTargetSymlink: false });
    if (candidates[0] !== next) unlinkSync(candidates[0]);
    return true;
  } catch {
    return false;
  }
}

/** Key this turn's sidecar by the text about to be typed, whatever it is keyed by
 *  now: an earlier write of the same turn may have bound it to a different one.
 *  No-op without a sidecar; on failure the old key stays. `typed` tells the claim
 *  that this turn's own submit matches exactly: text sharing only the opening is
 *  another message (a recalled one, or this turn's superseded attempt). */
export function bindPromptContextToWrittenText(
  sessionId: string, turnId: string, writtenText: string, dataDir?: string,
): boolean {
  return rekeyPromptContext(sessionId, turnId, '', writtenText, dataDir, { typed: true });
}

/** Read the unique envelope without consuming it; ambiguity is a failure. */
function readPromptContextEnvelopeForTurn(sessionId: string, turnId: string, dataDir?: string): string | undefined {
  try {
    const dir = sessionDir(sessionId, dataDir);
    const suffix = `.${turnIdKey(turnId)}.json`;
    const candidates = readdirSync(dir).filter(file => file.endsWith(suffix));
    if (candidates.length !== 1) return undefined;
    const parsed = JSON.parse(readFileSync(join(dir, candidates[0]!), 'utf8'));
    return parsed?.turnId === turnId && typeof parsed?.envelope === 'string' && parsed.envelope
      ? parsed.envelope : undefined;
  } catch {
    return undefined;
  }
}

/** This turn's envelope if its hook is to deliver the session's fixed
 *  declarations. `typedBefore` is what an earlier call returned for the same
 *  input: the CLI it was typed into may have claimed the sidecar and died, and
 *  the text going into its replacement no longer holds the declarations. */
export function sessionRulesEnvelopeForTurn(
  sessionId: string, turnId: string, text: string, typedBefore?: string,
): string | undefined {
  const envelope = readPromptContextEnvelopeForTurn(sessionId, turnId);
  if (envelope !== undefined) return sessionRulesIn(envelope, sessionId) ? envelope : undefined;
  return typedBefore && writePromptContext(sessionId, turnId, text, typedBefore) === 'written' ? typedBefore : undefined;
}

/** The fixed declarations a sidecar (always this session's own) still holds. */
function sessionRulesInSidecar(file: string): string | undefined {
  try {
    return sessionRulesIn(String(JSON.parse(readFileSync(file, 'utf8'))?.envelope ?? ''));
  } catch { return undefined; } // damaged or concurrently consumed
}

/** A sidecar still holding the fixed declarations while a later turn is being
 *  claimed belongs to an opening whose hook never ran, and nothing repeats those
 *  declarations. Move them in front of the claimed envelope if the CLI can take
 *  both; otherwise leave them for the next turn. */
export function withUndeliveredSessionRules(
  sessionId: string,
  claimed: ClaimedPromptContext,
  fits: (envelope: string) => boolean,
): string {
  const { envelope } = claimed;
  if (sessionRulesIn(envelope, sessionId)) return envelope;
  try {
    const dir = sessionDir(sessionId);
    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.json')) continue;
      const rules = sessionRulesInSidecar(join(dir, file));
      if (!rules) continue;
      const combined = `${rules}\n\n${envelope}`;
      return fits(combined) ? popSidecar(join(dir, file), combined) ?? envelope : envelope;
    }
  } catch { /* the claimed envelope alone is still complete for its turn */ }
  return envelope;
}

/**
 * Rekey after a post-build rewrite, with a lossless fallback for callers that
 * are about to send `nextPtyText`. On any read/write/ambiguity failure, consume
 * no other turn's sidecar, remove this turn's stale file and return the same
 * envelope inline instead of letting a hook silently lose it.
 */
export function rekeyPromptContextWithFallback(input: {
  sessionId: string;
  turnId: string;
  previousPtyText: string;
  nextPtyText: string;
  dataDir?: string;
  /** Daemon payload copy, used if the sidecar is already missing. */
  hookEnvelope?: string;
}): { content: string; hookEnvelope?: string; rekeyed: boolean } {
  const { sessionId, turnId, previousPtyText, nextPtyText, dataDir } = input;
  const storedEnvelope = readPromptContextEnvelopeForTurn(sessionId, turnId, dataDir);
  const envelope = storedEnvelope ?? input.hookEnvelope;
  if (!envelope) return { content: nextPtyText, rekeyed: false };
  if (previousPtyText === nextPtyText && storedEnvelope) {
    return { content: nextPtyText, hookEnvelope: envelope, rekeyed: true };
  }
  if (rekeyPromptContext(sessionId, turnId, previousPtyText, nextPtyText, dataDir)) {
    return { content: nextPtyText, hookEnvelope: envelope, rekeyed: true };
  }
  // A missing/stale original file can still be rebuilt from the daemon payload.
  // Only a real write/duplicate failure requires the inline fallback.
  if (writePromptContext(sessionId, turnId, nextPtyText, envelope, { rejectDuplicate: true, dataDir }) === 'written') {
    return { content: nextPtyText, hookEnvelope: envelope, rekeyed: true };
  }
  removePromptContextForTurn(sessionId, turnId, dataDir);
  return { content: inlinePromptContext(nextPtyText, envelope), rekeyed: false };
}

/** 单轮领取保留给普通调用方；多轮 type-ahead 必须使用候选集 API。 */
export function claimPromptContext(
  sessionId: string,
  turnId: string,
  fingerprint: string,
  prefix?: string,
): string | undefined {
  return claimPromptContextAmongTurns(sessionId, [turnId], fingerprint, prefix)?.envelope;
}

export interface ClaimedPromptContext {
  turnId: string;
  envelope: string;
}

/**
 * 在「当前轮 + 全部排队轮」候选集里按 hook 键候选原子领取唯一匹配。
 * 候选按优先级（raw 在前、至多一层 unwrapped 在后）逐键消歧：
 * 1. 精确阶段：每个候选键在全部 turnId 的 `<fingerprint>.<turnId>.json` 中
 *    匹配；某键命中多条 → 歧义 fail-open、不消费；某键恰好一条 → pop 返回；
 *    该键 0 条才试下一候选键。
 * 2. 前缀兜底阶段：全部精确候选都未命中后，按候选顺序做 turnId 定域的前缀
 *    匹配，同样要求合计唯一。
 * 任何歧义都不消费 sidecar；扫描阶段绝不 pop，避免前序漏 claim 的旧轮被后续
 * 同正文 hook 错领（HIGH-1）。匹配成功由 popSidecar 先 unlink 再返回；
 * 未命中/损坏/不可读均不抛错。
 */
export function claimPromptContextAmongTurnsCandidates(
  sessionId: string,
  turnIds: readonly string[],
  keyCandidatesInput: readonly PromptKeyCandidate[],
): ClaimedPromptContext | undefined {
  try {
    const turns = [...new Set(turnIds.filter(turnId => typeof turnId === 'string' && turnId.length > 0))];
    if (turns.length === 0) return undefined;
    const keyCandidates = [...new Map(
      keyCandidatesInput
        .filter(c => c && typeof c.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(c.fingerprint))
        .map(c => [c.fingerprint, {
          fingerprint: c.fingerprint,
          ...(typeof c.prefix === 'string' && c.prefix ? { prefix: c.prefix } : {}),
        }]),
    ).values()];
    if (keyCandidates.length === 0) return undefined;
    const dir = sessionDir(sessionId);
    if (!existsSync(dir)) return undefined;

    // 候选[0]按契约是 hook 收到的 raw 原文身份。其墓碑表示该 raw 身份已成功
    // claim 过（墓碑持久在 sidecar 目录的 .spent/ 下，sidecar 消费后仍保留、
    // daemon 重启不丢、会话目录删除时一并清除）。
    const rawHookFingerprint = keyCandidates[0]!.fingerprint;
    const rawAlreadySpent = existsSync(spentHookMarkerPath(dir, rawHookFingerprint));
    // raw 身份已消费过（历史重放）时，只允许 raw 自身的精确/前缀匹配，禁止
    // 降级到 unwrapped 候选去认领主逻辑正文不同的其它在途轮。
    const allowUnwrappedCandidates = !rawAlreadySpent;

    const popMatch = (match: { full: string; turnId: string; envelope: string }): ClaimedPromptContext | undefined => {
      const envelope = popSidecar(match.full, match.envelope);
      if (envelope === undefined) return undefined;
      // 记录本次 hook raw 身份已消费（无论最终由哪个候选键命中），供后续重放识别。
      recordSpentHookIdentity(dir, rawHookFingerprint);
      return { turnId: match.turnId, envelope };
    };

    // Phase 1: exact fingerprint, candidate priority order.
    for (let candidateIndex = 0; candidateIndex < keyCandidates.length; candidateIndex += 1) {
      const candidate = keyCandidates[candidateIndex]!;
      if (candidateIndex > 0 && !allowUnwrappedCandidates) continue;
      const exactMatches: Array<{ full: string; turnId: string; envelope: string }> = [];
      for (const turnId of turns) {
        const full = join(dir, `${candidate.fingerprint}.${turnIdKey(turnId)}.json`);
        if (!existsSync(full)) continue;
        try {
          const parsed = JSON.parse(readFileSync(full, 'utf8'));
          if (typeof parsed?.envelope === 'string'
            && parsed.turnId === turnId
            && parsed.fingerprint === candidate.fingerprint) {
            exactMatches.push({ full, turnId, envelope: parsed.envelope });
          }
        } catch { /* 损坏/不符 → 落到前缀兜底或 miss */ }
      }
      if (exactMatches.length > 1) return undefined;
      if (exactMatches.length === 1) return popMatch(exactMatches[0]!);
    }

    // Phase 2: prefix fallback, candidate priority order.
    const candidateTurnSet = new Set(turns);
    for (let candidateIndex = 0; candidateIndex < keyCandidates.length; candidateIndex += 1) {
      const candidate = keyCandidates[candidateIndex]!;
      if (candidateIndex > 0 && !allowUnwrappedCandidates) continue;
      if (!candidate.prefix) continue;
      const matches = readdirSync(dir)
        .filter((f) => f.endsWith('.json'))
        .map((f) => {
          const full = join(dir, f);
          try {
            const parsed = JSON.parse(readFileSync(full, 'utf8'));
            return typeof parsed?.envelope === 'string'
              && typeof parsed?.turnId === 'string'
              && candidateTurnSet.has(parsed.turnId)
              && typeof parsed?.prefix === 'string'
              && parsed.prefix === candidate.prefix
              && !parsed.typed
              ? { full, turnId: parsed.turnId as string, envelope: parsed.envelope as string }
              : undefined;
          } catch { return undefined; }
        })
        .filter((m): m is { full: string; turnId: string; envelope: string } => !!m);
      if (matches.length > 1) return undefined;
      if (matches.length === 1) return popMatch(matches[0]!);
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** 单键兼容入口：等价于只带一个候选的候选集领取。 */
export function claimPromptContextAmongTurns(
  sessionId: string,
  turnIds: readonly string[],
  fingerprint: string,
  prefix?: string,
): ClaimedPromptContext | undefined {
  return claimPromptContextAmongTurnsCandidates(
    sessionId,
    turnIds,
    [{ fingerprint, ...(prefix ? { prefix } : {}) }],
  );
}

/** 原子消费：先 unlink（宿主侧，沙箱外）再返回 envelope。unlink 失败则不返回
 * （避免同一 envelope 被多次 claim）。 */
function popSidecar(file: string, envelope?: string): string | undefined {
  try {
    const parsed = envelope ?? JSON.parse(readFileSync(file, 'utf8'))?.envelope;
    if (typeof parsed !== 'string') return undefined;
    unlinkSync(file);
    return parsed;
  } catch {
    return undefined;
  }
}

/**
 * 淘汰过期/超量 sidecar。best-effort，任何异常静默。
 * currentFile 显式保护：刚写的文件即使 mtime 相同也不淘汰（review 阻断 3）。
 * 同 mtime 按文件名稳定排序，消除淘汰不确定性。
 */
function pruneSidecars(dir: string, currentFile: string): void {
  try {
    const now = Date.now();
    const files = readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => {
        const full = join(dir, f);
        return { f, full, mtime: statSync(full).mtimeMs };
      })
      .sort((a, b) => {
        // 新的在前；同 mtime 按文件名升序（确定性）
        if (b.mtime !== a.mtime) return b.mtime - a.mtime;
        return a.f < b.f ? -1 : a.f > b.f ? 1 : 0;
      });
    let kept = 0;
    for (const entry of files) {
      const isCurrent = entry.full === currentFile;
      const expired = now - entry.mtime > SIDECAR_TTL_MS;
      const overLimit = kept >= SIDECAR_MAX_FILES;
      // Declarations nobody received yet wait for the next turn, however late.
      if (!isCurrent && (expired || overLimit) && !sessionRulesInSidecar(entry.full)) {
        try { unlinkSync(entry.full); } catch { /* */ }
      } else {
        kept++;
      }
    }
  } catch { /* best-effort */ }
}

/** 删除一个已失效 queued turn 的全部 sidecar；不影响其它轮次。 */
export function removePromptContextForTurn(sessionId: string, turnId: string, dataDir?: string): void {
  try {
    const dir = sessionDir(sessionId, dataDir);
    if (!existsSync(dir)) return;
    const suffix = `.${turnIdKey(turnId)}.json`;
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(suffix)) continue;
      try { unlinkSync(join(dir, file)); } catch { /* best-effort */ }
    }
  } catch { /* best-effort */ }
}

/**
 * 会话关闭时删除整个 sidecar 目录（与 turn-sends marker 同生命周期）。
 * best-effort：目录不存在/权限问题都静默，避免影响关闭主路径。
 */
export function removePromptContextDir(sessionId: string): void {
  try {
    rmSync(sessionDir(sessionId), { recursive: true, force: true });
  } catch { /* best-effort */ }
}
