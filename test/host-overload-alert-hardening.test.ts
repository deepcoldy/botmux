import { describe, expect, it } from 'vitest';
import {
  evaluateOverload,
  formatOverloadAlert,
  buildOverloadAlertCard,
  buildOverloadRecoveredCard,
  buildOverloadExpiredCard,
  withOverloadResult,
  initialOverloadCardState,
  computeOverloadThresholds,
  isValidEnterLoadRatio,
  isValidEnterMemUsedFrac,
  isOverloadAlertTarget,
  OVERLOAD_ACTION_CLEAN_STOPPED,
  OVERLOAD_ACTION_RESTART_BROWSER,
  DEFAULT_OVERLOAD_THRESHOLDS,
  INITIAL_OVERLOAD_STATE,
  type HostReading,
  type OverloadAlertAction,
  type OverloadCardBrowser,
  type OverloadCardState,
  type OverloadState,
  type OverloadThresholds,
} from '../src/core/host-overload-alert.js';
import {
  TURN_REPLY_CARD_MAX_BYTES,
  turnReplyCardRequestBytes,
} from '../src/im/lark/turn-reply-card-size.js';
import { evaluateHostPressure } from '../src/core/host-pressure-reclaim.js';
import { normalizeGlobalConfig } from '../src/global-config.js';

const GB = 1024 * 1024 * 1024;

function thresholds(overrides: Partial<OverloadThresholds> = {}): OverloadThresholds {
  return { cpuCount: 10, ...DEFAULT_OVERLOAD_THRESHOLDS, ...overrides };
}

function healthy(overrides: Partial<HostReading> = {}): HostReading {
  return { load15: 3, memTotalBytes: 16 * GB, memFreeBytes: 12 * GB, ...overrides };
}

const failureCard = (st: OverloadCardState, target: string, detail: string, host?: string): string =>
  buildOverloadAlertCard(withOverloadResult(st, { key: 'k', status: 'failed', target, detail }), host);

describe('evaluateOverload — wall-clock rollback and non-finite timestamp resilience', () => {
  it('fails open on backward clock jump on healthy→overloaded edge and resets future anchor', () => {
    const prev: OverloadState = { overloaded: false, lastEnteredAlertAt: 10_000_000 };
    const { nextState, action } = evaluateOverload(
      prev,
      healthy({ load15: 20 }),
      thresholds({ minReAlertMs: 15 * 60_000 }),
      1_000_000,
    );
    expect(nextState.overloaded).toBe(true);
    expect(nextState.enterAnnounced).toBe(true);
    expect(nextState.lastEnteredAlertAt).toBe(1_000_000);
    expect(action?.kind).toBe('entered');
    expect(action?.reasons).toEqual(['load']);
  });

  it('triggers cross-window renotify immediately when clock rolls back during a silent episode', () => {
    const prev: OverloadState = {
      overloaded: true,
      lastEnteredAlertAt: 10_000_000,
      enterAnnounced: false,
      episodeReasons: ['load'],
    };
    const { nextState, action } = evaluateOverload(
      prev,
      healthy({ load15: 12 }),
      thresholds({ minReAlertMs: 15 * 60_000 }),
      1_000_000,
    );
    expect(nextState.overloaded).toBe(true);
    expect(nextState.enterAnnounced).toBe(true);
    expect(nextState.lastEnteredAlertAt).toBe(1_000_000);
    expect(action?.kind).toBe('entered');
    expect(action?.reasons).toEqual(['load']);
  });

  it('clears future anchor on recovery after clock rollback while keeping recovery unthrottled', () => {
    const prev: OverloadState = { overloaded: true, lastEnteredAlertAt: 10_000_000 };
    const recovered = evaluateOverload(prev, healthy({ load15: 5 }), thresholds(), 1_000_000);
    expect(recovered.nextState.overloaded).toBe(false);
    expect(recovered.nextState.lastEnteredAlertAt).toBe(0);
    expect(recovered.action?.kind).toBe('recovered');

    // Next real overload after recovery must alert immediately instead of being stuck on 10_000_000.
    const nextEnter = evaluateOverload(recovered.nextState, healthy({ load15: 20 }), thresholds(), 1_030_000);
    expect(nextEnter.action?.kind).toBe('entered');
    expect(nextEnter.nextState.lastEnteredAlertAt).toBe(1_030_000);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -5_000])(
    'never pollutes lastEnteredAlertAt when now is %s',
    (badNow) => {
      // Initial enter: fires alert but never writes badNow into lastEnteredAlertAt.
      const first = evaluateOverload(INITIAL_OVERLOAD_STATE, healthy({ load15: 20 }), thresholds(), badNow);
      expect(first.action?.kind).toBe('entered');
      expect(first.nextState.lastEnteredAlertAt).toBe(0);

      // With an existing valid anchor, badNow preserves the anchor and suppresses re-alerts instead of spamming.
      const anchored: OverloadState = { overloaded: false, lastEnteredAlertAt: 50_000 };
      const second = evaluateOverload(anchored, healthy({ load15: 20 }), thresholds(), badNow);
      expect(second.nextState.lastEnteredAlertAt).toBe(50_000);
      expect(second.action).toBeUndefined();
      expect(second.nextState.enterAnnounced).toBe(false);
    },
  );

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -100])(
    'self-heals corrupted prev.lastEnteredAlertAt (%s) to zero',
    (badLast) => {
      const prev: OverloadState = { overloaded: false, lastEnteredAlertAt: badLast };
      const entered = evaluateOverload(prev, healthy({ load15: 20 }), thresholds(), 5_000);
      expect(entered.action?.kind).toBe('entered');
      expect(entered.nextState.lastEnteredAlertAt).toBe(5_000);
    },
  );

  it('normalizes non-finite and negative minReAlertMs defensively', () => {
    const anchored: OverloadState = { overloaded: false, lastEnteredAlertAt: 1_000 };
    // NaN/Infinity falls back to DEFAULT_OVERLOAD_THRESHOLDS.minReAlertMs (15m) → suppressed at +5m.
    const nanWindow = evaluateOverload(
      anchored,
      healthy({ load15: 20 }),
      thresholds({ minReAlertMs: Number.NaN }),
      1_000 + 5 * 60_000,
    );
    expect(nanWindow.action).toBeUndefined();

    // Negative minReAlertMs clamps to 0 → immediate alert allowed.
    const negWindow = evaluateOverload(
      anchored,
      healthy({ load15: 20 }),
      thresholds({ minReAlertMs: -10_000 }),
      2_000,
    );
    expect(negWindow.action?.kind).toBe('entered');
  });
});

describe('evaluateOverload — corrupted NaN/Infinity readings and malformed PSI', () => {
  it('holds the overloaded episode on invalid memory bytes instead of a false recovery, then recovers on valid data', () => {
    const overloaded: OverloadState = { overloaded: true, lastEnteredAlertAt: 1_000, enterAnnounced: true };
    const badMem: HostReading = { load15: 1, memTotalBytes: Number.NaN, memFreeBytes: 1 };
    const r1 = evaluateOverload(overloaded, badMem, thresholds(), 2_000);
    expect(r1.nextState.overloaded).toBe(true);
    expect(r1.action).toBeUndefined();
    expect(r1.nextState.lastEnteredAlertAt).toBe(1_000);

    const r2 = evaluateOverload(overloaded, { ...badMem, memTotalBytes: Number.POSITIVE_INFINITY }, thresholds(), 3_000);
    expect(r2.nextState.overloaded).toBe(true);
    expect(r2.action).toBeUndefined();

    // The unknown sample must not permanently deadlock: a valid healthy read recovers.
    const recovered = evaluateOverload(r1.nextState, healthy({ load15: 1 }), thresholds(), 4_000);
    expect(recovered.nextState.overloaded).toBe(false);
    expect(recovered.action?.kind).toBe('recovered');
  });

  it('falls back to finite memFreeBytes when memAvailableBytes is NaN', () => {
    const reading: HostReading = {
      load15: 2,
      memTotalBytes: 16 * GB,
      memFreeBytes: 1 * GB, // 93.75% used
      memAvailableBytes: Number.NaN,
    };
    const res = evaluateOverload(INITIAL_OVERLOAD_STATE, reading, thresholds(), 1_000);
    expect(res.action?.kind).toBe('entered');
    expect(res.action?.reasons).toEqual(['memory']);
    expect(res.action?.metrics.memUsedFrac).toBeCloseTo(15 / 16, 6);
  });

  it('treats non-finite load15/swap/cpuPct as unknown (hold, no false enter or recovery edge)', () => {
    const badReading: HostReading = {
      load15: Number.NaN,
      memTotalBytes: 16 * GB,
      memFreeBytes: 12 * GB,
      swapTotalBytes: Number.NaN,
      swapUsedBytes: Number.POSITIVE_INFINITY,
      cpuPct: Number.NaN,
    };
    const t = thresholds({ enterCpuPct: 85, exitCpuPct: 70 });

    // Healthy state does not false-alert on NaN/Infinity dimensions.
    const stayHealthy = evaluateOverload(INITIAL_OVERLOAD_STATE, badReading, t, 1_000);
    expect(stayHealthy.nextState.overloaded).toBe(false);
    expect(stayHealthy.action).toBeUndefined();

    // Overloaded state HOLDS on the corrupt sample instead of emitting a false
    // recovered edge (which would reset reclaim strikes and arm the cooldown).
    const overloaded: OverloadState = { overloaded: true, lastEnteredAlertAt: 1_000, enterAnnounced: true };
    const held = evaluateOverload(overloaded, badReading, t, 2_000);
    expect(held.nextState.overloaded).toBe(true);
    expect(held.action).toBeUndefined();
    expect(held.nextState.lastEnteredAlertAt).toBe(1_000);

    // A valid healthy sample still clears the episode.
    const recovered = evaluateOverload(held.nextState, healthy({ load15: 1 }), t, 3_000);
    expect(recovered.nextState.overloaded).toBe(false);
    expect(recovered.action?.kind).toBe('recovered');
  });

  it('ignores malformed PSI objects (NaN/Infinity/negative) without setting hadMemoryPsi latch', () => {
    const badPsis = [
      { someAvg60: Number.NaN, fullAvg60: Number.NaN },
      { someAvg60: Number.POSITIVE_INFINITY, fullAvg60: 0 },
      { someAvg60: -1, fullAvg60: 0 },
    ];
    for (const memoryPsi of badPsis) {
      // Healthy reading with malformed PSI must not latch hadMemoryPsi.
      const calm = evaluateOverload(
        INITIAL_OVERLOAD_STATE,
        healthy({ memoryPsi }),
        thresholds(),
        1_000,
      );
      expect(calm.nextState.hadMemoryPsi).toBeFalsy();

      // High memory usage with malformed PSI treats PSI as absent (usage-only fallback still triggers).
      const highMem = evaluateOverload(
        INITIAL_OVERLOAD_STATE,
        healthy({ memFreeBytes: 0.5 * GB, memoryPsi }),
        thresholds(),
        2_000,
      );
      expect(highMem.action?.kind).toBe('entered');
      expect(highMem.action?.reasons).toEqual(['memory']);
      expect(highMem.action?.metrics.memoryPsi).toBeUndefined();
      expect(highMem.nextState.hadMemoryPsi).toBe(false);
    }
  });
});

describe('threshold validation and strict hysteresis invariants', () => {
  it('keeps the released positive-finite range (config layer consistency) and derives strict exits for degenerate values', () => {
    // The released config/Dashboard range was any finite positive ratio /
    // mem fraction in (0,1]; tightening it would silently make saved values
    // fall back to defaults, so the runtime shares that exact range.
    expect(isValidEnterLoadRatio(1e-7)).toBe(true);
    expect(isValidEnterLoadRatio(10_000_000)).toBe(true);
    expect(isValidEnterLoadRatio(5e-324)).toBe(true);
    expect(isValidEnterLoadRatio(1e308)).toBe(true);
    expect(isValidEnterLoadRatio(0)).toBe(false);
    expect(isValidEnterLoadRatio(-1)).toBe(false);
    expect(isValidEnterLoadRatio(Number.NaN)).toBe(false);
    expect(isValidEnterMemUsedFrac(1e-7)).toBe(true);
    expect(isValidEnterMemUsedFrac(5e-324)).toBe(true);
    expect(isValidEnterMemUsedFrac(0)).toBe(false);
    expect(isValidEnterMemUsedFrac(1.01)).toBe(false);

    const t = computeOverloadThresholds({
      cpuCount: Number.POSITIVE_INFINITY,
      env: {
        enterLoadRatio: '5e-324',
        enterMemUsedFrac: '5e-324',
      },
    });
    expect(Number.isFinite(t.cpuCount)).toBe(true);
    expect(t.cpuCount).toBe(1);
    expect(t.enterLoadRatio).toBe(5e-324);
    expect(t.enterMemUsedFrac).toBe(5e-324);
    // 0.95 * subnormal rounds back to enter, so deriveStrictExit falls back to 0.
    expect(t.exitLoadRatio).toBe(0);
    expect(t.exitMemUsedFrac).toBe(0);
    expect(t.exitLoadRatio).toBeLessThan(t.enterLoadRatio);
    expect(t.exitMemUsedFrac).toBeLessThan(t.enterMemUsedFrac);

    // Huge ratios never poison comparisons with Infinity: the state machine
    // clamps the load bar to MAX_VALUE and a finite host load simply never trips.
    const tOverflow = computeOverloadThresholds({
      cpuCount: 1e12,
      env: { enterLoadRatio: '1e308' },
    });
    expect(tOverflow.enterLoadRatio).toBe(1e308);
    expect(tOverflow.exitLoadRatio).toBeLessThan(tOverflow.enterLoadRatio);
    const overflowRead: HostReading = { load15: 1e6, memTotalBytes: 16 * GB, memFreeBytes: 12 * GB };
    const noTrip = evaluateOverload(INITIAL_OVERLOAD_STATE, overflowRead, tOverflow, 1_000);
    expect(noTrip.nextState.overloaded).toBe(false);
  });

  it('derives strict exitCpuPct when direct callers pass enterCpuPct without exitCpuPct', () => {
    const t = thresholds({ enterCpuPct: 85, exitCpuPct: undefined });
    const first = evaluateOverload(INITIAL_OVERLOAD_STATE, healthy({ cpuPct: 95 }), t, 1_000);
    expect(first.nextState.overloaded).toBe(true);
    expect(first.action?.kind).toBe('entered');
    expect(first.action?.reasons).toEqual(['cpu']);

    // Still at 95% CPU: must stay overloaded instead of flapping to recovered.
    const second = evaluateOverload(first.nextState, healthy({ cpuPct: 95 }), t, 2_000);
    expect(second.nextState.overloaded).toBe(true);
    expect(second.action).toBeUndefined();

    // Inside derived 95% hysteresis band (85 * 0.95 = 80.75): stays overloaded.
    const band = evaluateOverload(second.nextState, healthy({ cpuPct: 82 }), t, 3_000);
    expect(band.nextState.overloaded).toBe(true);
    expect(band.action).toBeUndefined();

    // Below derived exit line: recovers cleanly.
    const recovered = evaluateOverload(band.nextState, healthy({ cpuPct: 80 }), t, 4_000);
    expect(recovered.nextState.overloaded).toBe(false);
    expect(recovered.action?.kind).toBe('recovered');
  });

  it('enforces strict exit < enter inside evaluateOverload even when caller passes exit >= enter', () => {
    const badT = thresholds({ enterLoadRatio: 1.5, exitLoadRatio: 1.5 });
    const entered = evaluateOverload(INITIAL_OVERLOAD_STATE, healthy({ load15: 16 }), badT, 1_000);
    expect(entered.nextState.overloaded).toBe(true);

    // At exactly 15 (10 * 1.5), exit was defensively clamped below enter (14.25), so no flap.
    const pinned = evaluateOverload(entered.nextState, healthy({ load15: 15 }), badT, 2_000);
    expect(pinned.nextState.overloaded).toBe(true);
    expect(pinned.action).toBeUndefined();
  });

  it('isolates exceptions thrown by inputs.warn in computeOverloadThresholds', () => {
    const t = computeOverloadThresholds({
      cpuCount: 8,
      env: { enterLoadRatio: '1.0', exitLoadRatio: '2.0', enterMemUsedFrac: '0.5', exitMemUsedFrac: '0.9' },
      warn: () => { throw new Error('disk full'); },
    });
    expect(t.exitLoadRatio).toBeLessThan(t.enterLoadRatio);
    expect(t.exitMemUsedFrac).toBeLessThan(t.enterMemUsedFrac);
  });
});

describe('overload card bounding, deduplication, and payload budget', () => {
  const sampleAction: OverloadAlertAction = {
    kind: 'entered',
    reasons: ['memory'],
    reading: { load15: 6.9, memTotalBytes: 32e9, memFreeBytes: 0.3e9 },
    metrics: { load15: 6.9, loadPerCpu: 0.57, cpuCount: 12, memUsedFrac: 0.99 },
  };

  const requestBytes = (json: string) =>
    turnReplyCardRequestBytes(json, `oc_${'0'.repeat(32)}`);

  it('caps browser buttons and keeps the REQUEST-level payload within Feishu 30 KB for 80 browsers', () => {
    const many: OverloadCardBrowser[] = Array.from({ length: 80 }, (_, i) => ({
      bundleId: `com.browser.app${i}`,
      label: `Browser${i}`,
      memMB: 2000 + i,
    }));
    const st = initialOverloadCardState(sampleAction, { stopped: 3, idle: 4 }, 'nonce-80', many);
    const json = buildOverloadAlertCard(st);
    expect(requestBytes(json)).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);

    const card = JSON.parse(json);
    const btns = card.elements.flatMap((e: any) => (e.tag === 'action' ? e.actions : []));
    const restartBtns = btns.filter((b: any) => b.value?.action === OVERLOAD_ACTION_RESTART_BROWSER);
    expect(restartBtns.length).toBeLessThanOrEqual(12);
    expect(restartBtns.length).toBeGreaterThan(0);

    // All live buttons share the same bounded serialized state.
    const cleanBtn = btns.find((b: any) => b.value?.action === OVERLOAD_ACTION_CLEAN_STOPPED);
    expect(cleanBtn.value.st).toBe(restartBtns[0].value.st);
    const parsedState = JSON.parse(cleanBtn.value.st);
    expect(parsedState.browsers.length).toBe(restartBtns.length);
  });

  it('bounds the whole REQUEST payload by bytes when labels are multibyte and many rows survive', () => {
    // 12 rows with 40 CJK chars each inflate UTF-8 bytes ~3x; a raw-card or
    // character-count budget alone misses marker/escaping/envelope overhead.
    const cjkLabel = '中'.repeat(40);
    const many: OverloadCardBrowser[] = Array.from({ length: 80 }, (_, i) => ({
      bundleId: `com.${'a'.repeat(30)}.${i}`,
      label: cjkLabel,
      memMB: 2000 + i,
    }));
    const st = initialOverloadCardState(sampleAction, { stopped: 3, idle: 4 }, 'nonce-80-cjk', many);
    const json = buildOverloadAlertCard(st, '主'.repeat(80));
    expect(requestBytes(json)).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);

    const card = JSON.parse(json);
    const btns = card.elements.flatMap((e: any) => (e.tag === 'action' ? e.actions : []));
    const restartBtns = btns.filter((b: any) => b.value?.action === OVERLOAD_ACTION_RESTART_BROWSER);
    expect(restartBtns.length).toBeGreaterThan(0);
    expect(restartBtns.length).toBeLessThanOrEqual(12);
    const cleanBtn = btns.find((b: any) => b.value?.action === OVERLOAD_ACTION_CLEAN_STOPPED);
    expect(restartBtns.every((b: any) => b.value.st === cleanBtn.value.st)).toBe(true);
    const parsedState = JSON.parse(cleanBtn.value.st);
    expect(parsedState.browsers.length).toBe(restartBtns.length);

    // The failure card appends an extra note; it must stay within budget too.
    const failJson = failureCard(st, cjkLabel, '失败'.repeat(200), '主'.repeat(80));
    expect(requestBytes(failJson)).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
  });

  it('uses the request-level ruler for the 12-row CJK counterexample (24-char ids, 16-char labels)', () => {
    // Exact shape from the independent review: raw card can sit under a naive
    // 28 KB cap while the real create request exceeds the 30 KB wire budget.
    const browsers: OverloadCardBrowser[] = Array.from({ length: 12 }, (_, i) => ({
      bundleId: (`com.example.app${i}` + 'x'.repeat(24)).slice(0, 24),
      label: '中'.repeat(16),
      memMB: 2048,
    }));
    const st = initialOverloadCardState(sampleAction, { stopped: 3, idle: 4 }, 'nonce-req', browsers);
    const json = buildOverloadAlertCard(st);
    expect(requestBytes(json)).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
    const card = JSON.parse(json);
    const btns = card.elements.flatMap((e: any) => (e.tag === 'action' ? e.actions : []));
    const restartBtns = btns.filter((b: any) => b.value?.action === OVERLOAD_ACTION_RESTART_BROWSER);
    expect(restartBtns.length).toBeGreaterThan(0);
    const cleanBtn = btns.find((b: any) => b.value?.action === OVERLOAD_ACTION_CLEAN_STOPPED);
    const parsed = JSON.parse(cleanBtn.value.st);
    expect(parsed.browsers.length).toBe(restartBtns.length);

    const failJson = failureCard(st, '中'.repeat(16), '重启失败'.repeat(40));
    expect(requestBytes(failJson)).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
  });

  it('preserves long bundleId identity instead of truncating/merging callback targets', () => {
    const prefix = 'com.example.long.bundle.identifier.' + 'x'.repeat(80);
    const id1 = `${prefix}AAA`;
    const id2 = `${prefix}BBB`;
    expect(id1.length).toBeGreaterThan(96);
    expect(id2.length).toBeGreaterThan(96);
    const browsers: OverloadCardBrowser[] = [
      { bundleId: id1, label: 'First', memMB: 100 },
      { bundleId: id2, label: 'Second', memMB: 100 },
    ];
    const st = initialOverloadCardState(sampleAction, { stopped: 1, idle: 1 }, 'nonce-long', browsers);
    const json = buildOverloadAlertCard(st);
    const card = JSON.parse(json);
    const btns = card.elements.flatMap((e: any) => (e.tag === 'action' ? e.actions : []));
    const restartBtns = btns.filter((b: any) => b.value?.action === OVERLOAD_ACTION_RESTART_BROWSER);
    expect(restartBtns).toHaveLength(2);
    const buttonIds = restartBtns.map((b: any) => b.value.bundleId);
    expect(buttonIds).toEqual([id1, id2]);

    // Exact-match the way card-handler config-drift validation does.
    const embedded = JSON.parse(restartBtns[0].value.st);
    for (const btn of restartBtns) {
      const target = embedded.browsers.find((b: OverloadCardBrowser) => b.bundleId === btn.value.bundleId);
      expect(target).toBeDefined();
      expect(target?.bundleId).toBe(btn.value.bundleId);
    }
    expect(requestBytes(json)).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
  });

  it('deduplicates browsers by bundleId and trims worst-case max-length entries within budget', () => {
    const bloated: OverloadCardBrowser[] = [
      { bundleId: 'com.dup.Browser', label: 'First', memMB: 2048 },
      { bundleId: 'com.dup.Browser', label: 'Duplicate', memMB: 4096 },
      ...Array.from({ length: 20 }, (_, i) => ({
        bundleId: `com.very.long.bundle.identifier.${'x'.repeat(120)}.${i}`,
        label: `VeryLongBrowserName${'y'.repeat(100)}${i}`,
        memMB: 3000 + i,
      })),
    ];
    const st = initialOverloadCardState(sampleAction, { stopped: 1, idle: 1 }, 'n'.repeat(300), bloated);
    st.restartedBrowsers = ['com.dup.Browser', 'com.dup.Browser', 'com.nonexistent.App'];

    const json = buildOverloadAlertCard(st, 'h'.repeat(300));
    expect(requestBytes(json)).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);

    const card = JSON.parse(json);
    const btns = card.elements.flatMap((e: any) => (e.tag === 'action' ? e.actions : []));
    const dupDone = btns.filter((b: any) => String(b.text?.content).includes('First'));
    expect(dupDone).toHaveLength(1);
    expect(btns.some((b: any) => String(b.text?.content).includes('Duplicate'))).toBe(false);

    const cleanBtn = btns.find((b: any) => b.value?.action === OVERLOAD_ACTION_CLEAN_STOPPED);
    const embedded = JSON.parse(cleanBtn.value.st);
    expect(embedded.nonce.length).toBeLessThanOrEqual(64);
    expect(embedded.restartedBrowsers).toEqual(['com.dup.Browser']);
  });
});

describe('card/text exception isolation, prototype safety, and Lark Markdown escaping', () => {
  it('blocks prototype-chain keys in reasons (toString/constructor/__proto__)', () => {
    const badReasons = ['toString', 'constructor', '__proto__', 'load', 'load'] as unknown as OverloadAlertAction['reasons'];
    const action: OverloadAlertAction = {
      kind: 'entered',
      reasons: badReasons,
      reading: healthy({ load15: 20 }),
      metrics: { load15: 20, loadPerCpu: 2, cpuCount: 10, memUsedFrac: 0.25 },
    };
    const text = formatOverloadAlert(action);
    expect(text).not.toContain('native code');
    expect(text.match(/触发维度：(.*)/)?.[1]).toMatch(/^系统负载[^+]*$/);

    const st = {
      nonce: 'n-proto',
      load15: 20,
      cpu: 10,
      mem: 0.25,
      reasons: ['toString', 'constructor'] as unknown as OverloadCardState['reasons'],
      stopped: 0,
      idle: 0,
      cleanedN: -1,
      suspendedN: -1,
    } satisfies OverloadCardState;
    const cardJson = buildOverloadAlertCard(st);
    expect(cardJson).not.toContain('native code');
    expect(cardJson).toContain('触发维度：**资源');
  });

  it('handles JSON-roundtripped null/NaN/missing numeric fields without throwing TypeError', () => {
    const corrupted = JSON.parse(JSON.stringify({
      nonce: 'n-corrupt',
      load15: Number.NaN,
      cpu: Number.NaN,
      mem: Number.NaN,
      swap: Number.NaN,
      memoryPsi: { someAvg60: Number.NaN, fullAvg60: Number.NaN },
      reasons: null,
      stopped: Number.NaN,
      idle: Number.NaN,
      cleanedN: Number.NaN,
      suspendedN: Number.NaN,
      browsers: [{ bundleId: 'com.test.App', label: 'Test', memMB: Number.NaN }],
    })) as OverloadCardState;

    expect(() => buildOverloadAlertCard(corrupted)).not.toThrow();
    const cardJson = buildOverloadAlertCard(corrupted);
    expect(cardJson).not.toContain('NaN');
    expect(cardJson).not.toContain('nullM');
    expect(cardJson).toContain('load15 0.0（0 核，每核 0.00）');
    expect(cardJson).toContain('内存已用 0%');

    const badAction = {
      kind: 'recovered',
      reasons: [],
      reading: healthy(),
      metrics: { load15: null, loadPerCpu: null, cpuCount: null, memUsedFrac: null, swapUsedFrac: null },
    } as unknown as OverloadAlertAction;
    expect(() => buildOverloadRecoveredCard(badAction)).not.toThrow();
    expect(buildOverloadRecoveredCard(badAction)).not.toContain('NaN');
  });

  it('escapes Lark Markdown tags and links in browser failure, alert memList, and expired cards', () => {
    const payload = '<at id=all></at>[click](https://evil.test)*bold*~strike~`code`';
    const st: OverloadCardState = {
      nonce: 'n-xss',
      load15: 20,
      cpu: 10,
      mem: 0.95,
      reasons: ['memory'],
      stopped: 1,
      idle: 2,
      cleanedN: -1,
      suspendedN: -1,
      browsers: [{ bundleId: 'com.evil.Browser', label: payload, memMB: 2048 }],
      restartedBrowsers: [],
    };

    const alertJson = buildOverloadAlertCard(st, 'host\n<at id=all></at>');
    const alertCard = JSON.parse(alertJson);
    const memDiv = alertCard.elements.find((e: any) => String(e.text?.content).startsWith('内存占用：'));
    expect(memDiv.text.content).not.toContain('<at');
    expect(memDiv.text.content).not.toContain('</at>');
    expect(memDiv.text.content).not.toContain('[click](https://evil.test)');

    const failJson = failureCard(st, payload, payload);
    const failCard = JSON.parse(failJson);
    const failContent = String(failCard.elements.find((e: any) => String(e.text?.content).startsWith('⚠️')).text.content);
    expect(failContent).not.toContain('<at');
    expect(failContent).not.toContain('</at>');
    expect(failContent).not.toContain('[click](https://evil.test)');
    expect(failContent).toContain('&lt;at id=all&gt;');

    const expiredJson = buildOverloadExpiredCard(payload);
    const expiredCard = JSON.parse(expiredJson);
    const expiredContent = String(expiredCard.elements[0].text.content);
    expect(expiredContent).not.toContain('<at');
    expect(expiredContent).not.toContain('[click](https://evil.test)');
  });
});

describe('isOverloadAlertTarget — fail-closed blank/empty and nullish self handling', () => {
  it('returns false for empty or whitespace-only targetBotAppId / self appId', () => {
    expect(isOverloadAlertTarget({ enabled: true, targetBotAppId: '' }, { larkAppId: '' })).toBe(false);
    expect(isOverloadAlertTarget({ enabled: true, targetBotAppId: '   ' }, { larkAppId: '   ' })).toBe(false);
    expect(isOverloadAlertTarget({ enabled: true, targetBotAppId: '' }, '')).toBe(false);
    expect(isOverloadAlertTarget({ enabled: true, targetBotAppId: ' \t ' }, ' \t ')).toBe(false);
  });

  it('returns false safely without throwing when self is nullish or missing larkAppId', () => {
    expect(isOverloadAlertTarget({ enabled: true, targetBotAppId: 'cli_a' }, null as any)).toBe(false);
    expect(isOverloadAlertTarget({ enabled: true, targetBotAppId: 'cli_a' }, undefined as any)).toBe(false);
    expect(isOverloadAlertTarget({ enabled: true, targetBotAppId: 'cli_a' }, { larkAppId: undefined as any })).toBe(false);
  });
});

describe('host-pressure reclaim — corrupt CPU sample must not fake recovery or reset strikes/cooldown', () => {
  const GB = 1024 * 1024 * 1024;
  const thresholdsForCpu = computeOverloadThresholds({ cpuCount: 10 });
  const hpConfig = {
    enabled: true,
    afterSamples: 3,
    cooldownMinutes: 10,
    maxSuspendsPerPass: 16,
    enterCpuPercent: 85,
    exitCpuPercent: 70,
  };
  const cpuReading = (cpuPct: number) => ({
    load15: 1,
    memTotalBytes: 16 * GB,
    memFreeBytes: 12 * GB,
    cpuPct,
  });

  it('skips the corrupt sample without advancing strikes/cooldown/reclaim, then reclaims on real CPU', () => {
    let state: any = {
      overloadState: INITIAL_OVERLOAD_STATE,
      strikes: 0,
      cooldownUntil: 0,
    };
    let r = evaluateHostPressure(state, cpuReading(95) as any, hpConfig as any, 1_000, thresholdsForCpu);
    expect(r.overloaded).toBe(true);
    expect(r.strikes).toBe(1);
    state = r.state;

    // Corrupt sample is a no-op tick: strikes stay 1, no cooldown, no reclaim.
    r = evaluateHostPressure(state, cpuReading(Number.NaN) as any, hpConfig as any, 2_000, thresholdsForCpu);
    expect(r.shouldReclaim).toBe(false);
    expect(r.overloaded).toBe(true);
    expect(r.strikes).toBe(1);
    expect(r.state.cooldownUntil).toBe(0);
    expect(r.state.strikes).toBe(1);
    state = r.state;

    // Two more valid overloaded samples reach afterSamples=3 and reclaim.
    r = evaluateHostPressure(state, cpuReading(95) as any, hpConfig as any, 3_000, thresholdsForCpu);
    expect(r.strikes).toBe(2);
    expect(r.shouldReclaim).toBe(false);
    state = r.state;
    r = evaluateHostPressure(state, cpuReading(95) as any, hpConfig as any, 4_000, thresholdsForCpu);
    expect(r.strikes).toBe(3);
    expect(r.shouldReclaim).toBe(true);

    // A genuinely healthy sample still ends the episode and arms the cooldown.
    const recovered = evaluateHostPressure(
      { ...r.state, strikes: 4 },
      cpuReading(10) as any,
      hpConfig as any,
      5_000,
      thresholdsForCpu,
    );
    expect(recovered.overloaded).toBe(false);
    expect(recovered.strikes).toBe(0);
    expect(recovered.state.cooldownUntil).toBe(5_000 + 10 * 60_000);
  });

  it('does not use an unknown reading as a cross-window renotify reason', () => {
    const prev: OverloadState = {
      overloaded: true,
      lastEnteredAlertAt: 1_000,
      enterAnnounced: false,
      episodeReasons: ['load'],
    };
    const t = thresholds({ minReAlertMs: 15 * 60_000 });
    const bad = evaluateOverload(prev, healthy({ load15: Number.NaN }), t, 2_000_000);
    expect(bad.skipped).toBe(true);
    expect(bad.action).toBeUndefined();
    expect(bad.nextState.enterAnnounced).toBe(false);
    expect(bad.nextState).toBe(prev);

    // The next valid high-load sample renotifies the same episode.
    const renotify = evaluateOverload(bad.nextState, healthy({ load15: 20 }), t, 2_001_000);
    expect(renotify.action?.kind).toBe('entered');
    expect(renotify.action?.reasons).toEqual(['load']);
    expect(renotify.nextState.enterAnnounced).toBe(true);
  });
});

describe('threshold config/runtime single source of truth', () => {
  it('normalizes and keeps exactly the enter values the daemon resolver accepts', () => {
    const cases: Array<[string, number, 'enterLoadRatio' | 'enterMemUsedFrac']> = [
      ['enterLoadRatio', 1e-7, 'enterLoadRatio'],
      ['enterLoadRatio', 10_000_000, 'enterLoadRatio'],
      ['enterMemUsedFrac', 1e-7, 'enterMemUsedFrac'],
    ];
    for (const [key, value, resolverKey] of cases) {
      const cfg = normalizeGlobalConfig({ hostOverloadAlert: { enabled: true, [key]: value } });
      const saved = (cfg as any).hostOverloadAlert?.[key];
      expect(saved).toBe(value);
      const resolved = computeOverloadThresholds({
        cpuCount: 10,
        configEnterLoadRatio: (cfg as any).hostOverloadAlert?.enterLoadRatio,
        configEnterMemUsedFrac: (cfg as any).hostOverloadAlert?.enterMemUsedFrac,
      });
      expect(resolved[resolverKey]).toBe(value);
    }
  });
});
