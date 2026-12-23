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
  STATED_RESET_EXHAUSTED_MIN_WAIT_MS,
} from '../src/utils/cli-usage-limit.js';
import { createClaudeCodeAdapter } from '../src/adapters/cli/claude-code.js';
import { createGeniusAdapter } from '../src/adapters/cli/genius.js';
import { createCodexAppAdapter } from '../src/adapters/cli/codex-app.js';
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

  it('matches quota/limit reached/exceeded when whitespace is a tab or repeated spaces', () => {
    // Antigravity's native/composer gates accept `[ \\t]+` between the noun and
    // the verb; the shared detector must classify the same shape end to end.
    const now = new Date('2026-12-11T10:00:00Z');
    for (const text of [
      'Third-party quota\treached. Please switch. Resets in 1h00m00s.',
      'Third-party quota  reached. Please switch. Resets in 1h00m00s.',
      'individual limit\texceeded. Resets in 2h00m00s.',
    ]) {
      const result = detectCliUsageLimit(text, now);
      expect(result.limited, text).toBe(true);
      if (result.limited) expect(result.kind).toBe('usage');
    }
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

    // A gateway 429 for an exhausted account states a dated reset days away
    // (#4483). Without a parsed time it fell back to the transient 5-10 min
    // cooldown and the fallback chain retried the same CLI for ~16 minutes.
    const gatewayQuotaText = 'quota usage limit has been reached; an account becomes available again at 2026-12-05 17:03 UTC (in 2d4h)';

    it('parses a dated UTC reset timestamp from the record text', () => {
      const now = new Date(Date.UTC(2026, 11, 3, 12, 51, 0));
      const state = structuredRateLimitState(gatewayQuotaText, now);
      expect(state.kind).toBe('rate');
      expect(state.retryAtMs).toBe(Date.UTC(2026, 11, 5, 17, 3, 0));
      expect(state.retryLabel).toBe('2026-12-05 17:03 UTC');
      expect(state.retryReady).toBe(false);
    });

    it('parses an ISO 8601 reset timestamp with an explicit zone', () => {
      const now = new Date(Date.UTC(2026, 11, 3, 12, 0, 0));
      const z = structuredRateLimitState('Rate limit exceeded, resets at 2026-12-05T17:03:00Z', now);
      expect(z.retryAtMs).toBe(Date.UTC(2026, 11, 5, 17, 3, 0));
      const offset = structuredRateLimitState('usage limit reached until 2026-12-05T17:03:00+08:00', now);
      expect(offset.retryAtMs).toBe(Date.UTC(2026, 11, 5, 9, 3, 0));
    });

    it('parses a relative reset duration when no timestamp is given', () => {
      const now = new Date(Date.UTC(2026, 11, 3, 12, 0, 0));
      const paren = structuredRateLimitState('quota usage limit has been reached (in 2d4h)', now);
      expect(paren.retryAtMs).toBe(now.getTime() + (2 * 24 + 4) * 3_600_000);
      expect(paren.retryLabel).toBe('2d4h');
      const resets = structuredRateLimitState('Weekly limit reached · resets in 3h20m', now);
      expect(resets.retryAtMs).toBe(now.getTime() + (3 * 60 + 20) * 60_000);
    });

    it('ignores a timestamp that has no zone or is not a reset time', () => {
      const now = new Date(Date.UTC(2026, 11, 3, 12, 0, 0));
      expect(structuredRateLimitState('rate limited at 2026-12-05 17:03', now).retryLabel).toBe('5-10 min');
      expect(structuredRateLimitState('request 2026-12-05T17:03:00Z was rate limited', now).retryLabel).toBe('5-10 min');
    });

    it('ignores a dated reset that has already passed', () => {
      // The issue's own wording, read after its date: the trailing "(in 2d4h)"
      // restates that passed timestamp and must not count as a fresh reset.
      const state = structuredRateLimitState(gatewayQuotaText, new Date(Date.UTC(2026, 11, 5, 17, 4, 0)));
      expect(state.retryLabel).toBe('5-10 min');
    });

    it('applies a negative zone offset', () => {
      const now = new Date(Date.UTC(2026, 11, 3, 12, 0, 0));
      const state = structuredRateLimitState('quota reached, available again at 2026-12-05T17:03:00-05:00', now);
      expect(state.retryAtMs).toBe(Date.UTC(2026, 11, 5, 22, 3, 0));
    });

    it('rejects an impossible date or zone offset', () => {
      const now = new Date(Date.UTC(2026, 0, 3, 12, 0, 0));
      expect(structuredRateLimitState('quota reached until 2026-02-31 17:03 UTC', now).retryLabel).toBe('5-10 min');
      expect(structuredRateLimitState('quota reached until 2026-02-05T17:03:00+99:99', now).retryLabel).toBe('5-10 min');
      expect(structuredRateLimitState('quota reached until 2026-02-05 17:03 UTC+8', now).retryLabel).toBe('5-10 min');
      expect(structuredRateLimitState('quota reached until 2026-02-05 17:03 GMT-05:00', now).retryLabel).toBe('5-10 min');
      expect(structuredRateLimitState('quota reached until 2026-02-05 17:03 zone 4', now).retryLabel).toBe('5-10 min');
      expect(structuredRateLimitState('quota reached until 2026-02-05 17:03 Zurich time', now).retryLabel).toBe('5-10 min');
      expect(structuredRateLimitState('quota reached until 2026-02-05 17:03 UTC:00', now).retryLabel).toBe('5-10 min');
    });

    it('skips an earlier timestamp that is not the reset', () => {
      const now = new Date(Date.UTC(2026, 11, 3, 12, 0, 0));
      // A colon right after the zone still ends the timestamp.
      const colon = structuredRateLimitState('quota reached until 2026-12-05 17:03 UTC: retry later', now);
      expect(colon.retryAtMs).toBe(Date.UTC(2026, 11, 5, 17, 3, 0));
      const twoStamps = structuredRateLimitState(
        'request rejected at 2026-12-03 10:00 UTC; quota reached, available again at 2026-12-05 17:03 UTC (in 2d4h)', now);
      expect(twoStamps.retryAtMs).toBe(Date.UTC(2026, 11, 5, 17, 3, 0));
      // A worded relative reset counts even right after a timestamp.
      const wordedAfterStamp = structuredRateLimitState('rejected at 2026-12-03 10:00 UTC\nresets in 3h', now);
      expect(wordedAfterStamp.retryAtMs).toBe(now.getTime() + 3 * 3_600_000);
      expect(isTransientRateLimit(wordedAfterStamp)).toBe(false);
      // A relative duration not attached to a timestamp is its own candidate.
      const stampThenRelative = structuredRateLimitState('failed at 2026-12-03 10:00 UTC, quota reached (in 2d4h)', now);
      expect(stampThenRelative.retryAtMs).toBe(now.getTime() + (2 * 24 + 4) * 3_600_000);
    });

    it('takes the earliest upcoming reset, not a later unrelated timestamp', () => {
      const now = new Date(Date.UTC(2026, 11, 3, 12, 0, 0));
      const state = structuredRateLimitState('rate limited (in 30s); token valid until 2027-01-01T00:00:00Z', now);
      expect(isTransientRateLimit(state)).toBe(true);
    });

    it('reads "try again in" and "available again in" durations', () => {
      const now = new Date(Date.UTC(2026, 11, 3, 12, 0, 0));
      const tryAgain = structuredRateLimitState('quota reached, try again in 2d4h', now);
      expect(tryAgain.retryAtMs).toBe(now.getTime() + (2 * 24 + 4) * 3_600_000);
      const availableAgain = structuredRateLimitState('quota reached; available again in 2d4h.', now);
      expect(availableAgain.retryAtMs).toBe(now.getTime() + (2 * 24 + 4) * 3_600_000);
    });

    it('ignores unrelated future timestamps that share a reset preposition', () => {
      const now = new Date('2026-12-05T12:00:00Z');
      // A token-validity stamp using "until" is not a rate-limit reset: without
      // context gating it became the candidate and flipped the chain to switch.
      const token = structuredRateLimitState('rate limit exceeded; token valid until 2026-12-06T00:00:00Z', now);
      expect(token.retryLabel).toBe('5-10 min');
      expect(isTransientRateLimit(token)).toBe(true);
      const expiry = structuredRateLimitState('rate limited; session expires after 2026-12-08T00:00:00Z', now);
      expect(expiry.retryLabel).toBe('5-10 min');
      expect(isTransientRateLimit(expiry)).toBe(true);
      const requestStamp = structuredRateLimitState('request rejected at 2026-12-06T00:00:00Z; rate limit', now);
      expect(requestStamp.retryLabel).toBe('5-10 min');
      expect(isTransientRateLimit(requestStamp)).toBe(true);
    });

    it('accepts dated resets phrased with reset vocabulary as a positive control', () => {
      const now = new Date('2026-12-05T12:00:00Z');
      const returns = structuredRateLimitState('quota exhausted; your access returns at 2026-12-10T00:00:00Z', now);
      expect(returns.retryAtMs).toBe(Date.UTC(2026, 11, 10, 0, 0));
      expect(isTransientRateLimit(returns)).toBe(false);
      const cooling = structuredRateLimitState('rate limit reached; cooling down until 2026-12-06T00:00:00Z', now);
      expect(cooling.retryAtMs).toBe(Date.UTC(2026, 11, 6, 0, 0));
      expect(isTransientRateLimit(cooling)).toBe(false);
    });

    it('anchors relative durations to the failure record time, not a late read', () => {
      const eventAt = Date.parse('2026-12-05T12:00:00Z');
      const readAt = new Date('2026-12-05T12:01:00Z');
      // "try again in 30m" written at 12:00 names a 12:30 reset. A one-minute
      // late drain leaves 29m to the reset, under the 30m exhausted threshold,
      // so the limit stays transient instead of switching immediately.
      const boundary = structuredRateLimitState('try again in 30m', readAt, eventAt);
      expect(boundary.retryLabel).toBe('5-10 min');
      expect(isTransientRateLimit(boundary)).toBe(true);
      // A longer hint keeps its event-anchored deadline (12:31, not the
      // read-time 12:32) and clears the threshold measured from decision time.
      const longer = structuredRateLimitState('try again in 31m', readAt, eventAt);
      expect(longer.retryAtMs).toBe(Date.parse('2026-12-05T12:31:00Z'));
      expect(isTransientRateLimit(longer)).toBe(false);
      // Read at the event clock, the exact 30m boundary counts as exhausted.
      const onTime = structuredRateLimitState('try again in 30m', new Date(eventAt), eventAt);
      expect(onTime.retryAtMs).toBe(Date.parse('2026-12-05T12:30:00Z'));
      expect(isTransientRateLimit(onTime)).toBe(false);
      // No explicit event time keeps the old contract: anchor at the read clock.
      const defaultAnchor = structuredRateLimitState('try again in 30m', readAt);
      expect(defaultAnchor.retryAtMs).toBe(readAt.getTime() + 30 * 60_000);
      expect(isTransientRateLimit(defaultAnchor)).toBe(false);
      // The Codex wrapper forwards the event anchor as its fourth argument.
      const codexLate = structuredCodexLimitState('try again in 30m', 'rate', readAt, eventAt);
      expect(isTransientRateLimit(codexLate)).toBe(true);
    });

    it('counts an adjacent parenthesized duration when the dated stamp is invalid', () => {
      const now = new Date(Date.UTC(2026, 0, 3, 12, 0, 0));
      // The impossible date is rejected as a dated candidate and must not
      // register its endpoint to suppress the well-formed "(in 2d4h)".
      const state = structuredRateLimitState('quota reached until 2026-02-31 17:03 UTC (in 2d4h)', now);
      expect(state.retryLabel).toBe('2d4h');
      expect(state.retryAtMs).toBe(now.getTime() + (2 * 24 + 4) * 3_600_000);
      expect(isTransientRateLimit(state)).toBe(false);
    });

    it('closes comma-clause, bare-again and bare-parenthesis context bypasses', () => {
      const now = new Date('2026-12-05T12:00:00Z');
      // A comma separates the generic "try again later" clause from the
      // unrelated "session expires after …" timestamp.
      const commaExpiry = structuredRateLimitState(
        'try again later, session expires after 2026-12-10T00:00:00Z', now);
      expect(commaExpiry.retryLabel).toBe('5-10 min');
      expect(isTransientRateLimit(commaExpiry)).toBe(true);
      // "reset later" in the earlier comma clause must not launder
      // "token valid until …" in the governing clause.
      const commaToken = structuredRateLimitState(
        'reset later, token valid until 2026-12-10T00:00:00Z', now);
      expect(commaToken.retryLabel).toBe('5-10 min');
      expect(isTransientRateLimit(commaToken)).toBe(true);
      // Bare "again" in "request rejected again at …" is not a reset phrase.
      const rejectedAgain = structuredRateLimitState(
        'request rejected again at 2026-12-10T00:00:00Z; rate limit', now);
      expect(rejectedAgain.retryLabel).toBe('5-10 min');
      expect(isTransientRateLimit(rejectedAgain)).toBe(true);
      // A bare "(in …)" next to token-expiry wording is a validity duration.
      const parenTokenExpiry = structuredRateLimitState(
        'rate limit exceeded; token expires (in 2d4h)', now);
      expect(parenTokenExpiry.retryLabel).toBe('5-10 min');
      expect(isTransientRateLimit(parenTokenExpiry)).toBe(true);
      // Positive controls: bare parentheticals in genuine limit clauses count.
      const quotaParen = structuredRateLimitState(
        'quota usage limit has been reached (in 2d4h)', now);
      expect(quotaParen.retryLabel).toBe('2d4h');
      expect(isTransientRateLimit(quotaParen)).toBe(false);
      const rateParenLong = structuredRateLimitState('rate limit exceeded (in 5h)', now);
      expect(rateParenLong.retryLabel).toBe('5h');
      expect(isTransientRateLimit(rateParenLong)).toBe(false);
      const tryAgainParen = structuredRateLimitState('try again (in 5h)', now);
      expect(tryAgainParen.retryLabel).toBe('5h');
      expect(isTransientRateLimit(tryAgainParen)).toBe(false);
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
  it('ignores printed 429s even on a quiet Codex App screen, while retaining quota banners', () => {
    const suppressRateKind = isStructuredRateLimitAuthoritative(createCodexAppAdapter('/bin/codex'));
    expect(detectScreenUsageLimit('HTTP 429 Too Many Requests', 'idle', undefined, { suppressRateKind }).limited).toBe(false);
    expect(detectScreenUsageLimit("You've hit your usage limit, try again at 9:00 AM", 'idle', undefined, { suppressRateKind }).limited).toBe(true);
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
  it('keeps a short stated reset transient so the chain retries before switching', () => {
    // AsterGate's per-minute pool limit, verbatim.
    const perMinute = 'the account pool serving this request is at its requests-per-minute limit; it resets at 18:48 UTC (in 30s)';
    expect(isTransientRateLimit(structuredRateLimitState(perMinute, now))).toBe(true);
    expect(isTransientRateLimit(structuredRateLimitState('rate limit reached (in 2m)', now))).toBe(true);
    expect(isTransientRateLimit(structuredRateLimitState('rate limit reached, resets in 45s', now))).toBe(true);
    expect(isTransientRateLimit(structuredCodexLimitState(perMinute, 'rate', now))).toBe(true);
  });
  it('treats a stated reset longer than the same-CLI retries as exhausted', () => {
    const later = (ms: number) => `rate limit reached, resets in ${Math.round(ms / 60_000)}m`;
    expect(isTransientRateLimit(structuredRateLimitState(later(STATED_RESET_EXHAUSTED_MIN_WAIT_MS + 60_000), now))).toBe(false);
    expect(isTransientRateLimit(structuredRateLimitState(later(STATED_RESET_EXHAUSTED_MIN_WAIT_MS - 60_000), now))).toBe(true);
    expect(isTransientRateLimit(structuredRateLimitState('rate limit reached, try again in 2m', now))).toBe(true);
  });
  it('switches only for a stated reset at least 30 minutes away', () => {
    expect(isTransientRateLimit(structuredRateLimitState('rate limit reached (in 20m)', now))).toBe(true);
    expect(isTransientRateLimit(structuredRateLimitState('rate limit reached (in 30m)', now))).toBe(false);
    expect(isTransientRateLimit(structuredRateLimitState('rate limit reached (in 31m)', now))).toBe(false);
    // AsterGate's daily pool limit: hours away, so the chain switches at once.
    const daily = 'the account pool serving this request has used up its daily request allowance; it resets at 00:00 UTC (in 5h13m)';
    expect(isTransientRateLimit(structuredRateLimitState(daily, now))).toBe(false);
  });
  it('treats a gateway quota 429 that resets days later as exhausted (#4483)', () => {
    const text = 'quota usage limit has been reached; an account becomes available again at 2026-12-05 17:03 UTC (in 2d4h)';
    expect(isTransientRateLimit(structuredRateLimitState(text, now))).toBe(false);
    expect(isTransientRateLimit(structuredCodexLimitState(text, 'rate', now))).toBe(false);
  });
});
