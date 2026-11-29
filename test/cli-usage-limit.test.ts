import { describe, expect, it } from 'vitest';
import {
  detectCliUsageLimit,
  detectScreenUsageLimit,
  isActiveWorkRuntimeStatus,
  HARD_RATE_LIMIT_COOLDOWN_MS,
  usageLimitStateKey,
  structuredRateLimitState,
  isTransientRateLimit,
  structuredCodexLimitState,
  isStructuredRateLimitAuthoritative,
} from '../src/utils/cli-usage-limit.js';
import { createClaudeCodeAdapter } from '../src/adapters/cli/claude-code.js';
import { createGeniusAdapter } from '../src/adapters/cli/genius.js';
import { createCodexAdapter } from '../src/adapters/cli/codex.js';
import { createGrokAdapter } from '../src/adapters/cli/grok.js';
import { createTraexAdapter } from '../src/adapters/cli/traex.js';
import { createPiAdapter } from '../src/adapters/cli/pi.js';

describe('detectCliUsageLimit', () => {
  it('detects Codex usage limit output with a concrete retry time', () => {
    const result = detectCliUsageLimit(
      "You've hit your usage limit. Upgrade to Pro, visit https://chatgpt.com/codex/settings/usage or try again at 10:36 PM.",
      new Date(2026, 4, 19, 22, 0),
    );

    expect(result.limited).toBe(true);
    if (!result.limited) return;
    expect(result.kind).toBe('usage');
    expect(result.retryLabel).toBe('10:36 PM');
    expect(new Date(result.retryAtMs).getHours()).toBe(22);
    expect(new Date(result.retryAtMs).getMinutes()).toBe(36);
    expect(result.retryReady).toBe(false);
  });

  it('detects Codex usage limit output when the TUI wraps the retry phrase', () => {
    const result = detectCliUsageLimit(
      "You've hit your usage limit. Upgrade to Pro, visit https://chatgpt.com/codex/settings/usage or try\nagain at 3:08 PM.",
      new Date(2026, 4, 19, 14, 56),
    );

    expect(result.limited).toBe(true);
    if (!result.limited) return;
    expect(result.kind).toBe('usage');
    expect(result.retryLabel).toBe('3:08 PM');
    expect(new Date(result.retryAtMs).getHours()).toBe(15);
    expect(new Date(result.retryAtMs).getMinutes()).toBe(8);
    expect(result.retryReady).toBe(false);
  });

  it('detects Claude limit output with a reset time', () => {
    const result = detectCliUsageLimit(
      "You've hit your limit · resets 6:20pm (Asia/Calcutta)",
      new Date(2026, 4, 19, 17, 30),
    );

    expect(result.limited).toBe(true);
    if (!result.limited) return;
    expect(result.kind).toBe('usage');
    expect(result.retryLabel).toBe('6:20pm');
    expect(new Date(result.retryAtMs).getHours()).toBe(18);
    expect(new Date(result.retryAtMs).getMinutes()).toBe(20);
    expect(result.retryReady).toBe(false);
  });

  it('detects blocking rate-limit output with a concrete retry time', () => {
    const result = detectCliUsageLimit(
      'Rate limit exceeded. Try again at 10:36 PM.',
      new Date(2026, 4, 19, 17, 30),
    );

    expect(result.limited).toBe(true);
    if (!result.limited) return;
    expect(result.kind).toBe('rate');
    expect(result.retryLabel).toBe('10:36 PM');
  });

  it('detects 429 Too Many Requests without a wall-clock retry time', () => {
    const now = new Date(2026, 4, 19, 17, 30, 12);
    const result = detectCliUsageLimit(
      'stream disconnected before completion: exceeded retry limit, last status: 429 Too Many Requests, request id: req_abc123',
      now,
    );

    expect(result.limited).toBe(true);
    if (!result.limited) return;
    expect(result.kind).toBe('rate');
    expect(result.retryLabel).toBe('5-10 min');
    expect(result.retryReady).toBe(false);
    const bucketStart = Math.floor(now.getTime() / HARD_RATE_LIMIT_COOLDOWN_MS) * HARD_RATE_LIMIT_COOLDOWN_MS;
    expect(result.retryAtMs).toBe(bucketStart + 2 * HARD_RATE_LIMIT_COOLDOWN_MS);
  });

  it('detects exceeded retry limit text without an explicit 429 token', () => {
    const now = new Date(2026, 4, 19, 17, 30, 12);
    const result = detectCliUsageLimit(
      'Error: exceeded retry limit while contacting the model API',
      now,
    );

    expect(result.limited).toBe(true);
    if (!result.limited) return;
    expect(result.kind).toBe('rate');
    expect(result.retryLabel).toBe('5-10 min');
    expect(result.retryReady).toBe(false);
  });

  it('detects the provider 429 JSON envelope Pi prints (MiMo v2.6 Flash)', () => {
    // Real screen from a MiMo v2.6 Flash session over Pi, 2026-11-29:
    //   Error: 429: {"code":"429","message":"Too many requests","type":"limitation"}
    //   Retry failed after 3 attempts: 429: {"code":"429",...}
    // None of the earlier patterns matched it — there is no `status:` word, it
    // is not the full "429 Too Many Requests" phrase, and Pi says "Retry failed
    // after N attempts" rather than "exceeded retry limit" — so the turn failed
    // silently, never entered the hard-429 cooldown, and the conversation
    // stopped accepting work.
    const now = new Date(2026, 4, 19, 17, 30, 12);
    const result = detectCliUsageLimit(
      'Error: 429: {"code":"429","message":"Too many requests","type":"limitation"}\n'
        + 'Retry failed after 3 attempts: 429: {"code":"429","message":"Too many requests","type":"limitation"}',
      now,
    );

    expect(result.limited).toBe(true);
    if (!result.limited) return;
    expect(result.kind).toBe('rate');
    expect(result.retryLabel).toBe('5-10 min');
    expect(result.retryReady).toBe(false);
    const bucketStart = Math.floor(now.getTime() / HARD_RATE_LIMIT_COOLDOWN_MS) * HARD_RATE_LIMIT_COOLDOWN_MS;
    expect(result.retryAtMs).toBe(bucketStart + 2 * HARD_RATE_LIMIT_COOLDOWN_MS);
  });

  it('keeps hard 429 fallback state key stable across screen ticks in the same bucket', () => {
    const text = 'exceeded retry limit, last status: 429 Too Many Requests, request id: req_stable';
    const a = detectCliUsageLimit(text, new Date(2026, 4, 19, 17, 30, 0));
    const b = detectCliUsageLimit(text, new Date(2026, 4, 19, 17, 32, 45));

    expect(a.limited).toBe(true);
    expect(b.limited).toBe(true);
    if (!a.limited || !b.limited) return;
    expect(usageLimitStateKey(a)).toBe(usageLimitStateKey(b));
  });

  it('does not flag a bare standalone 429 token without rate-limit context', () => {
    // 429 as a port number / log line / HTTP access line — the exact
    // false-positive the tightened patterns must reject. Passes the cheap
    // gate (which still contains bare 429) but matches no final pattern.
    for (const text of [
      'GET /api/users 429 in 12ms',
      'listening on port 4290',
      'req_id 429 completed',
    ]) {
      const result = detectCliUsageLimit(text, new Date(2026, 4, 19, 17, 30));
      expect(result.limited, `should not flag: ${text}`).toBe(false);
    }
  });

  it('does not flag a 429 mapping key or bare status number as an error envelope', () => {
    // The envelope pattern must require the provider's `code` field AND an
    // error-context prefix on the same line, otherwise ordinary code/output
    // trips it: a dict keyed by status, a branch on the status, a log summary,
    // or a JS Error constructed around an envelope-shaped object.
    for (const text of [
      'if (res.status === 429) { return retry(); }',
      'const byStatus = {429: {count: 12}, 500: {count: 3}}',
      'status 429: grouped by route',
      // The inner `code: 429` field alone is not enough — a real status map can
      // carry it. Only the line's `error:` / retry-exhaustion prefix proves a
      // provider envelope rather than agent-printed code or tool output.
      'const byStatus = {429: {code: 429, message: "Too many requests"}};',
      'console.log({429: {code: 429}});',
      'throw new Error(`429: {code: 429}`);',
    ]) {
      const result = detectCliUsageLimit(text, new Date(2026, 4, 19, 17, 30));
      expect(result.limited, `should not flag: ${text}`).toBe(false);
    }
  });

  it('does not flag an error label that is not the first token of its line', () => {
    // The `error:` / retry label must sit at the logical line start. Otherwise
    // an identifier containing the token, or a string literal, anchors a match
    // against an envelope-shaped object on the same line. Verified on both the
    // pure classifier and the parked-screen path (working + output quiescent).
    const now = new Date(2026, 4, 19, 17, 30);
    const texts = [
      'const error: StatusMap = {429: {code: 429}};',
      'const parseError: StatusMap = {429: {code: 429}};',
      'console.log("error:", {429: {code: 429}});',
      // A different first token on the line is not the provider's Error label.
      'HTTPError: 429: {"code":"429","message":"Too many requests"}',
      // Line-start object property: the brace right after the label separates it
      // from the provider's `Error: <status>: {envelope}` shape.
      '  error: {429: {code: 429}}',
      // The label on a previous line must not pair with an envelope below it.
      'Error: something else happened\n429: {"code":"429"}',
    ];
    for (const text of texts) {
      expect(detectCliUsageLimit(text, now).limited, `pure: ${text}`).toBe(false);
      expect(detectScreenUsageLimit(text, 'idle', now).limited, `idle: ${text}`).toBe(false);
      expect(
        detectScreenUsageLimit(text, 'working', now, { outputActive: false }).limited,
        `parked: ${text}`,
      ).toBe(false);
    }
  });

  it('does not flag a 429 that is only a suffix of a longer number or identifier', () => {
    // The outer status 429 keeps its word boundary. `1429:` / `x429:` must not
    // match even after a valid Error/Retry label — a regression that appeared
    // when the boundary was dropped while adding the label anchor.
    const now = new Date(2026, 4, 19, 17, 30);
    const texts = [
      'Error: 1429: {"code":"429","message":"not HTTP 429"}',
      'Error: x429: {"code":429}',
      'Retry failed after 3 attempts: 1429: {"code":"429"}',
      'Retry failed after 3 attempts: x429: {"code":"429"}',
    ];
    for (const text of texts) {
      expect(detectCliUsageLimit(text, now).limited, `should not flag: ${text}`).toBe(false);
    }
  });

  it('detects the envelope on either the Error line or the retry-exhaustion line alone', () => {
    const now = new Date(2026, 4, 19, 17, 30, 12);
    // Each prefix must anchor a match by itself: Pi prints the envelope twice,
    // but a viewport may retain only one of the two lines.
    const retryLine = 'Retry failed after 3 attempts: 429: {"code":"429","message":"Too many requests"}';
    const retryResult = detectCliUsageLimit(retryLine, now);
    expect(retryResult.limited).toBe(true);
    if (retryResult.limited) {
      expect(retryResult.kind).toBe('rate');
      expect(retryResult.retryLabel).toBe('5-10 min');
    }
    // The prefix stays on the same line as `429: {`; whitespace inside the
    // object (including a line break before `code`) still belongs to it.
    const pretty = 'Error: 429: {\n  "code": "429",\n  "message": "Too many requests"\n}';
    const prettyResult = detectCliUsageLimit(pretty, now);
    expect(prettyResult.limited).toBe(true);
    if (prettyResult.limited) expect(prettyResult.kind).toBe('rate');
  });

  it('does not flag documentation/code output that mentions "Too Many Requests"', () => {
    // Agent command output frequently prints this phrase as prose/code, e.g.
    // "return an alert like `Too Many Requests`". Without 429/status context
    // it must not be treated as a live rate limit.
    const result = detectCliUsageLimit(
      'the endpoint may return an alert like `Too Many Requests`; treat that as retryable',
      new Date(2026, 4, 19, 17, 30),
    );
    expect(result.limited).toBe(false);
  });

  describe('suppressRateKind (structured-authoritative CLIs)', () => {
    const now = new Date(2026, 4, 19, 17, 30);

    it('suppresses a screen-scan rate verdict when a real rate limit phrase is on screen', () => {
      // Claude family has an authoritative transcript rate_limit signal, so the
      // screen scanner must NOT also flag rate — otherwise a dev editing
      // rate-limit code / the model quoting an error produces a false limit.
      const text = 'stream disconnected: exceeded retry limit, last status: 429 Too Many Requests';
      expect(detectCliUsageLimit(text, now).limited).toBe(true); // default (Codex etc.) still flags
      expect(detectCliUsageLimit(text, now, { suppressRateKind: true }).limited).toBe(false);
    });

    it('suppresses the exact dev-screen false positive that produced a bogus card', () => {
      // Real reported FP: developer viewing rate-limit test fixtures on screen.
      const devScreen = [
        "  it('detects 429 Too Many Requests without a wall-clock retry time', () => {",
        "    'exceeded retry limit, last status: 429 Too Many Requests'",
        "  \"You've hit your session limit · resets 10:40pm\"",
      ].join('\n');
      expect(detectCliUsageLimit(devScreen, now, { suppressRateKind: true }).limited).toBe(false);
    });

    it('still detects a genuine usage/quota limit even when rate is suppressed', () => {
      // usage (quota) has no structured equivalent yet, so it must survive.
      const result = detectCliUsageLimit(
        "You've hit your usage limit. Try again at 10:36 PM.",
        now,
        { suppressRateKind: true },
      );
      expect(result.limited).toBe(true);
      if (!result.limited) return;
      expect(result.kind).toBe('usage');
    });
  });

  describe('structuredRateLimitState', () => {
    it('parses a wall-clock retry time from the record text when present', () => {
      // Claude Code rate_limit records usually carry a human clock, e.g.
      // "You've hit your session limit · resets 10:40pm".
      const now = new Date(2026, 4, 19, 21, 0, 0); // 9:00 PM
      const state = structuredRateLimitState(
        "You've hit your session limit · resets 10:40pm (America/Los_Angeles)",
        now,
      );
      expect(state.limited).toBe(true);
      expect(state.kind).toBe('rate');
      expect(state.retryLabel).toBe('10:40pm');
      expect(state.retryReady).toBe(false);
    });

    it('falls back to the bucketed cooldown when the text carries no time', () => {
      const now = new Date(2026, 4, 19, 17, 30, 12);
      const state = structuredRateLimitState(
        "You've reached your Fable 5 limit. Run /usage-credits to continue",
        now,
      );
      expect(state.limited).toBe(true);
      expect(state.kind).toBe('rate');
      expect(state.retryLabel).toBe('5-10 min');
      const bucketStart = Math.floor(now.getTime() / HARD_RATE_LIMIT_COOLDOWN_MS) * HARD_RATE_LIMIT_COOLDOWN_MS;
      expect(state.retryAtMs).toBe(bucketStart + 2 * HARD_RATE_LIMIT_COOLDOWN_MS);
    });

    it('produces a stable state key across ticks in the same cooldown bucket (no-time case)', () => {
      const a = structuredRateLimitState('', new Date(2026, 4, 19, 17, 30, 0));
      const b = structuredRateLimitState('', new Date(2026, 4, 19, 17, 32, 45));
      expect(a.limited && b.limited).toBe(true);
      if (!a.limited || !b.limited) return;
      expect(usageLimitStateKey(a)).toBe(usageLimitStateKey(b));
    });

    it('flips to retry-ready once the parsed retry time has passed', () => {
      const state = structuredRateLimitState(
        "You've hit your session limit · resets 10:40pm",
        new Date(2026, 4, 19, 23, 0, 0), // 11:00 PM, past 10:40pm
      );
      expect(state.limited).toBe(true);
      expect(state.retryReady).toBe(true);
    });
  });

  it('marks a detected limit as retry-ready once the retry time has passed', () => {
    const result = detectCliUsageLimit(
      "You've hit your usage limit. Try again at 10:36 PM.",
      new Date(2026, 4, 19, 22, 40),
    );

    expect(result.limited).toBe(true);
    if (!result.limited) return;
    expect(result.retryReady).toBe(true);
  });

  it('rolls AM retry times to the next day when current time is already afternoon', () => {
    const result = detectCliUsageLimit(
      "You've hit your usage limit. Try again at 12:11 AM.",
      new Date(2026, 4, 19, 23, 0),
    );

    expect(result.limited).toBe(true);
    if (!result.limited) return;
    const retryAt = new Date(result.retryAtMs);
    expect(retryAt.getDate()).toBe(20);
    expect(retryAt.getHours()).toBe(0);
    expect(retryAt.getMinutes()).toBe(11);
  });

  it('does not treat low-quota warnings as a blocking usage limit', () => {
    const result = detectCliUsageLimit(
      'Heads up, you have less than 5% of your 5h limit left. Run /status for a breakdown.',
      new Date(2026, 4, 19, 17, 30),
    );

    expect(result.limited).toBe(false);
  });

  it('does not treat approaching-rate-limit model suggestions as blocking', () => {
    const result = detectCliUsageLimit(
      'Approaching rate limits\nSwitch to gpt-5.4-mini for lower credit usage?',
      new Date(2026, 4, 19, 17, 30),
    );

    expect(result.limited).toBe(false);
  });

  it('does not treat approaching-rate-limit text as blocking even when a time is present', () => {
    const result = detectCliUsageLimit(
      'Approaching rate limits. Try again at 10:36 PM if needed.',
      new Date(2026, 4, 19, 17, 30),
    );

    expect(result.limited).toBe(false);
  });

  it('does not treat generic retry-later text as limited without a concrete time', () => {
    const result = detectCliUsageLimit(
      "You've hit your usage limit. Try again later.",
      new Date(2026, 4, 19, 17, 30),
    );

    expect(result.limited).toBe(false);
  });

  it('does not treat documentation-like usage-limit text as blocking', () => {
    const result = detectCliUsageLimit(
      'Document that usage limits reset at midnight in the README.',
      new Date(2026, 4, 19, 17, 30),
    );

    expect(result.limited).toBe(false);
  });
});

describe('isStructuredRateLimitAuthoritative — structured-emit CLIs only, not all reliableTurnTerminal', () => {
  // This is the predicate the worker's structuredRateLimitAuthoritative()
  // delegates to. Testing it directly (not the raw adapter fields) means a
  // regression that re-broadens the gate to reliableTurnTerminal — which would
  // wrongly suppress screen-rate for grok/traex/pi — turns this red.
  it('is true for the Claude family (they publish structured limited events)', () => {
    expect(isStructuredRateLimitAuthoritative(createClaudeCodeAdapter('/bin/claude'))).toBe(true);
    expect(isStructuredRateLimitAuthoritative(createGeniusAdapter('/bin/genius'))).toBe(true);
  });
  it('is true for codex (maybeEmitCodexStructuredRateLimit publishes limited from codex_rate_limited)', () => {
    expect(isStructuredRateLimitAuthoritative(createCodexAdapter('/bin/codex'))).toBe(true);
  });
  it('is false for codexBridgeQueue CLIs with no structured limited emit (keep screen scan)', () => {
    expect(isStructuredRateLimitAuthoritative(createGrokAdapter('/bin/grok'))).toBe(false);
    expect(isStructuredRateLimitAuthoritative(createTraexAdapter('/bin/traex'))).toBe(false);
    expect(isStructuredRateLimitAuthoritative(createPiAdapter('/bin/pi'))).toBe(false);
  });
  it('is false for null/undefined adapter', () => {
    expect(isStructuredRateLimitAuthoritative(null)).toBe(false);
    expect(isStructuredRateLimitAuthoritative(undefined)).toBe(false);
    expect(isStructuredRateLimitAuthoritative({})).toBe(false);
  });
});

describe('isActiveWorkRuntimeStatus', () => {
  it('is true only for working/analyzing', () => {
    expect(isActiveWorkRuntimeStatus('working')).toBe(true);
    expect(isActiveWorkRuntimeStatus('analyzing')).toBe(true);
    for (const s of ['idle', 'stalled', 'limited', 'starting', '', undefined, null]) {
      expect(isActiveWorkRuntimeStatus(s)).toBe(false);
    }
  });
});

describe('detectScreenUsageLimit — runtime-status gate (误报根治)', () => {
  const now = new Date(2026, 4, 19, 17, 30);
  // The exact false-positive class from the 2026-08 reports: the CLI's own
  // output (model answer / tool output quoting a business 429) sitting on
  // screen while the CLI is still actively working.
  const business429Screen = [
    'TOS 返回 429 Too Many Requests，排查结论：',
    'status: 429 是服务端限流，不是 LLM 侧限额',
    'exceeded retry limit 后已降级处理',
  ].join('\n');

  it('suppresses the verdict while the CLI is working', () => {
    expect(detectScreenUsageLimit(business429Screen, 'working', now).limited).toBe(false);
  });

  it('suppresses the verdict while the CLI is analyzing', () => {
    expect(detectScreenUsageLimit(business429Screen, 'analyzing', now).limited).toBe(false);
  });

  it('still detects a genuine block when the CLI is idle', () => {
    const result = detectScreenUsageLimit(business429Screen, 'idle', now);
    expect(result.limited).toBe(true);
    if (!result.limited) return;
    expect(result.kind).toBe('rate');
    expect(result.retryLabel).toBe('5-10 min');
  });

  it('does not suppress for stalled sessions (a stalled CLI may be genuinely blocked)', () => {
    expect(detectScreenUsageLimit(business429Screen, 'stalled', now).limited).toBe(true);
  });

  it('treats an undefined status as non-working (detection proceeds)', () => {
    expect(detectScreenUsageLimit(business429Screen, undefined, now).limited).toBe(true);
  });

  it('suppresses usage-quota text on a working screen too', () => {
    const text = "You've hit your usage limit. Try again at 10:36 PM.";
    // The pure text classifier still flags it (no status context there);
    // the screen-frame gate is what prevents the false positive.
    expect(detectCliUsageLimit(text, now).limited).toBe(true);
    expect(detectScreenUsageLimit(text, 'working', now).limited).toBe(false);
  });

  it('keeps suppressRateKind semantics on top of the status gate', () => {
    // Claude family: rate suppressed even when idle; usage still detected.
    expect(detectScreenUsageLimit(business429Screen, 'idle', now, { suppressRateKind: true }).limited).toBe(false);
    const usage = detectScreenUsageLimit(
      "You've hit your usage limit. Try again at 10:36 PM.",
      'idle',
      now,
      { suppressRateKind: true },
    );
    expect(usage.limited).toBe(true);
  });

  it('working + outputActive=false still detects a blocking 429 (non-structured CLI parked at error screen)', () => {
    // A non-structured CLI (codex/grok/traex/pi) whose rate-limit error screen
    // does not render its configured ready prompt never transitions the idle
    // detector to idle, so the projected status stays `working` forever (only
    // Codex App projects `stalled`). `working` alone does not prove output is
    // progressing — with outputActive=false (PTY quiescent) the gate must not
    // suppress, or a genuine blocking 429 is hidden indefinitely and the limit
    // card / backoff path never runs.
    const result = detectScreenUsageLimit(business429Screen, 'working', now, { outputActive: false });
    expect(result.limited).toBe(true);
    if (!result.limited) return;
    expect(result.kind).toBe('rate');
    expect(result.retryLabel).toBe('5-10 min');
  });

  it('working + outputActive=true keeps suppressing (output progressing = CLI own output)', () => {
    expect(detectScreenUsageLimit(business429Screen, 'working', now, { outputActive: true }).limited).toBe(false);
  });

  it('analyzing + outputActive=false also detects', () => {
    expect(detectScreenUsageLimit(business429Screen, 'analyzing', now, { outputActive: false }).limited).toBe(true);
  });

  it('omitting outputActive keeps the conservative suppress-on-working default', () => {
    expect(detectScreenUsageLimit(business429Screen, 'working', now).limited).toBe(false);
  });
});

describe('isTransientRateLimit', () => {
  const now = new Date('2026-11-24T10:00:00');
  it('marks a rate limit without a provider reset time as transient', () => {
    expect(isTransientRateLimit(structuredRateLimitState('', now))).toBe(true);
    expect(isTransientRateLimit(structuredCodexLimitState('429 Too Many Requests', 'rate', now))).toBe(true);
  });
  it('treats a stated reset time or a usage quota as exhausted', () => {
    expect(isTransientRateLimit(structuredRateLimitState("You've hit your session limit · resets 10:40pm", now))).toBe(false);
    expect(isTransientRateLimit(structuredCodexLimitState('', 'usage', now))).toBe(false);
  });
});
