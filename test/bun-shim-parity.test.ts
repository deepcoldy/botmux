import { describe, expect, it, vi } from 'vitest';
import osDefault from 'node:os';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fenceHomeRootedEnv } from './helpers/fence-home-env.js';
import { homedir, userInfo } from 'node:os';

/**
 * Guards the `vi.*` / `it.*` helpers that `test/bun-test-shim.ts` fills in under
 * `bun test`.
 *
 * WHY THIS FILE EXISTS: the shim's whole risk is *semantic drift* — a fill that
 * returns without reproducing the real effect turns a loud failure into a silent
 * false green. This repo already paid for that once (an ad-hoc `vi.stubEnv` shim
 * made the suite green while it kept writing to the developer's real
 * `~/.botmux`). So each shimmed behaviour is asserted here rather than assumed.
 *
 * Deliberately runs under BOTH runners: under vitest these assertions describe
 * the reference semantics, and under `bun test` they check the shim reproduces
 * them. A change that makes the two diverge fails on one side.
 */

describe('vi shim parity (vitest reference / bun shim)', () => {
  it('stubEnv sets, stubEnv(undefined) deletes, unstubAllEnvs restores', () => {
    process.env.BOTMUX_SHIM_PARITY_PRESET = 'orig';
    delete process.env.BOTMUX_SHIM_PARITY_ABSENT;

    vi.stubEnv('BOTMUX_SHIM_PARITY_PRESET', 'changed');
    vi.stubEnv('BOTMUX_SHIM_PARITY_ABSENT', 'added');
    expect(process.env.BOTMUX_SHIM_PARITY_PRESET).toBe('changed');
    expect(process.env.BOTMUX_SHIM_PARITY_ABSENT).toBe('added');

    // Passing undefined REMOVES the key rather than setting the string
    // "undefined" — measured against vitest, and the reason the shim branches.
    vi.stubEnv('BOTMUX_SHIM_PARITY_PRESET', undefined as unknown as string);
    expect('BOTMUX_SHIM_PARITY_PRESET' in process.env).toBe(false);

    vi.unstubAllEnvs();
    expect(process.env.BOTMUX_SHIM_PARITY_PRESET).toBe('orig');
    // A key that did not exist before stubbing is removed again, not left set.
    expect('BOTMUX_SHIM_PARITY_ABSENT' in process.env).toBe(false);

    delete process.env.BOTMUX_SHIM_PARITY_PRESET;
  });

  it('stubGlobal replaces and unstubAllGlobals restores or deletes', () => {
    const g = globalThis as Record<string, unknown>;
    g.botmuxShimParityExisting = 'before';
    delete g.botmuxShimParityFresh;

    vi.stubGlobal('botmuxShimParityExisting', 'after');
    vi.stubGlobal('botmuxShimParityFresh', 'new');
    expect(g.botmuxShimParityExisting).toBe('after');
    expect(g.botmuxShimParityFresh).toBe('new');

    vi.unstubAllGlobals();
    expect(g.botmuxShimParityExisting).toBe('before');
    expect('botmuxShimParityFresh' in g).toBe(false);

    delete g.botmuxShimParityExisting;
  });

  it('waitFor resolves with the callback value once it stops throwing', async () => {
    let ticks = 0;
    const timer = setInterval(() => { ticks += 1; }, 5);
    try {
      const got = await vi.waitFor(
        () => { if (ticks < 3) throw new Error('not yet'); return ticks; },
        { timeout: 2_000, interval: 5 },
      );
      expect(got).toBeGreaterThanOrEqual(3);
    } finally {
      clearInterval(timer);
    }
  });

  it('waitFor surfaces the LAST failure on timeout, not a generic message', async () => {
    await expect(
      vi.waitFor(() => { throw new Error('distinctive-shim-parity-failure'); }, { timeout: 60, interval: 10 }),
    ).rejects.toThrow('distinctive-shim-parity-failure');
  });

  // Real timers have their own deadline boundary, and it broke independently of
  // the fake one: the sleep must be clamped to the REMAINING timeout, or the loop
  // oversleeps and then accepts a condition that only became true afterwards
  // (measured: interval 50 / timeout 30, condition at 40ms — vitest rejected at
  // ~33ms while an unclamped shim resolved).
  it('waitFor under real timers REJECTS a condition that arrives after the timeout', async () => {
    let ready = false;
    const timer = setTimeout(() => { ready = true; }, 40);
    try {
      await expect(
        vi.waitFor(
          () => { if (!ready) throw new Error('real-late-marker'); return 'too-late'; },
          { interval: 50, timeout: 30 },
        ),
      ).rejects.toThrow('real-late-marker');
    } finally {
      clearTimeout(timer);
    }
  });

  // Regression for #4866: under runner CPU load, a real-timer sleep clamped to
  // `remaining` can wake up PAST `deadline` after a late condition has already
  // become true. Vitest rejects via its timeout timer without re-probing past
  // the deadline; the bun shim must match and never probe once Date.now() >= deadline.
  it('waitFor under real timers does NOT probe after the deadline when the event loop stalls past it', async () => {
    let ready = false;
    let calls = 0;
    const stall = setTimeout(() => {
      const end = Date.now() + 45;
      while (Date.now() < end) {
        // Hold the event loop past the 30ms timeout so Date.now() >= deadline
        // when the clamped sleep resumes.
      }
      ready = true;
    }, 10);
    try {
      await expect(
        vi.waitFor(
          () => {
            calls += 1;
            if (!ready) throw new Error('real-stall-marker');
            return 'too-late';
          },
          { interval: 50, timeout: 30 },
        ),
      ).rejects.toThrow('real-stall-marker');
      expect(calls).toBe(1);
    } finally {
      clearTimeout(stall);
    }
  });

  // Regression for P2 on #4916: under real timers, slow synchronous callbacks
  // must not drift the polling cadence past the deadline. Vitest anchors probes
  // to a fixed `setInterval(interval)` cadence from start (0/50/100/150ms) rather
  // than sleeping a full `interval` after each callback returns.
  it('waitFor under real timers keeps a fixed polling cadence when synchronous callbacks are slow', async () => {
    const start = Date.now();
    let calls = 0;
    const got = await vi.waitFor(
      () => {
        calls += 1;
        if (Date.now() - start >= 140) return 'fixed-cadence-ok';
        if (calls === 2 || calls === 3) {
          const end = Date.now() + 30;
          while (Date.now() < end) { /* slow synchronous callback */ }
        }
        throw new Error('fixed-cadence-not-ready');
      },
      { interval: 50, timeout: 180 },
    );
    expect(got).toBe('fixed-cadence-ok');
  });

  // Regression for the CI red on #4916 (ipc-platform-lark-renewal /
  // ipc-current-execution-route hit the 180s per-test timeout): a suite that
  // freezes Date.now via a spy while keeping REAL timers must still get waitFor
  // to re-poll. Dating the real-timer deadline/cadence off the spied Date.now
  // pinned the inner sleep loop (`now` never reached `nextPollAt`), so it never
  // returned to the callback. The shim uses preload-captured safe timers instead
  // of reading live clock properties.
  it('waitFor under real timers re-polls when Date.now is frozen by a spy', async () => {
    const frozen = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => frozen);
    let ready = false;
    let calls = 0;
    const flip = setTimeout(() => { ready = true; }, 60);
    try {
      const got = await vi.waitFor(
        () => {
          calls += 1;
          if (!ready) throw new Error('frozen-clock-not-ready');
          return 'frozen-ok';
        },
        { interval: 20, timeout: 1000 },
      );
      expect(got).toBe('frozen-ok');
      // Resolution after a later real-timer flip proves the first failed probe
      // was followed by another poll rather than the sleep loop stalling.
      expect(calls).toBeGreaterThanOrEqual(2);
    } finally {
      clearTimeout(flip);
      nowSpy.mockRestore();
    }
  });

  // Regression for P2-1 on #4916: performance.now() can also be frozen by a spy
  // under real timers. Real-timer waitFor scheduling must not depend on live
  // global clock properties (Date.now or performance.now); matching vitest's
  // preload-captured safe timers keeps polling unaffected by either spy.
  it('waitFor under real timers re-polls when performance.now is frozen by a spy', async () => {
    const perfSpy = vi.spyOn(performance, 'now').mockImplementation(() => 0);
    let ready = false;
    let calls = 0;
    const flip = setTimeout(() => { ready = true; }, 60);
    try {
      const got = await vi.waitFor(
        () => {
          calls += 1;
          if (!ready) throw new Error('frozen-perf-not-ready');
          return 'frozen-perf-ok';
        },
        { interval: 20, timeout: 1000 },
      );
      expect(got).toBe('frozen-perf-ok');
      expect(calls).toBeGreaterThanOrEqual(2);
    } finally {
      clearTimeout(flip);
      perfSpy.mockRestore();
    }
  }, 5_000);

  // Regression for P2-2 on #4916: while an async callback's returned Promise is
  // pending, vitest skips intervening interval ticks and does NOT immediately
  // re-probe when that Promise rejects — it waits for the next interval tick.
  it('waitFor under real timers waits for the next interval tick after a slow async rejection', async () => {
    let calls = 0;
    let transientReady = false;
    let expire: ReturnType<typeof setTimeout> | undefined;
    try {
      await expect(
        vi.waitFor(
          () => {
            calls += 1;
            if (calls === 1) {
              return new Promise<string>((_, reject) => {
                setTimeout(() => {
                  transientReady = true;
                  expire = setTimeout(() => { transientReady = false; }, 20);
                  reject(new Error('async-pending-not-ready'));
                }, 130);
              });
            }
            if (transientReady) return 'unexpected-catchup-probe';
            throw new Error('async-pending-not-ready');
          },
          { interval: 100, timeout: 300 },
        ),
      ).rejects.toThrow('async-pending-not-ready');
    } finally {
      if (expire) clearTimeout(expire);
    }
  });

  // Regression for P2-3 on #4916: vitest installs the polling interval AFTER
  // the first synchronous callback returns, so a slow initial callback must not
  // trigger an immediate catch-up probe.
  it('waitFor under real timers anchors interval polling after the first synchronous callback returns', async () => {
    let calls = 0;
    let transientReady = true;
    let expire: ReturnType<typeof setTimeout> | undefined;
    try {
      await expect(
        vi.waitFor(
          () => {
            calls += 1;
            if (calls === 1) {
              const end = Date.now() + 120;
              while (Date.now() < end) { /* slow initial synchronous callback */ }
              expire = setTimeout(() => { transientReady = false; }, 25);
              throw new Error('slow-first-sync-not-ready');
            }
            if (transientReady) return 'unexpected-first-catchup-probe';
            throw new Error('slow-first-sync-not-ready');
          },
          { interval: 100, timeout: 250 },
        ),
      ).rejects.toThrow('slow-first-sync-not-ready');
    } finally {
      if (expire) clearTimeout(expire);
    }
  });

  // R4 P2 on #4916: the fake/real branch must be re-evaluated while polling, not
  // chosen once at entry. A callback that switches timer mode mid-wait has to be
  // followed in the new mode exactly as Vitest does (which checks isFakeTimers on
  // every tick). Both directions are pinned; each resolves on the second probe.
  it('waitFor continues real polling when the callback switches fake -> real', async () => {
    vi.useFakeTimers();
    let calls = 0;
    try {
      const got = await vi.waitFor(
        () => {
          calls += 1;
          if (calls === 1) {
            vi.useRealTimers();
            throw new Error('switched-to-real');
          }
          return 'real-ok';
        },
        { interval: 20, timeout: 200 },
      );
      expect(got).toBe('real-ok');
      expect(calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('waitFor continues fake pumping when the callback switches real -> fake', async () => {
    // R5 P2-2 on #4916: waitFor itself must advance the fake clock BEFORE the
    // next probe (no manual advance inside the callback), so with a 50ms fake
    // timer and 20ms interval the probes run at 0/20/40/60ms -> calls === 4.
    let calls = 0;
    let ready = false;
    try {
      const got = await vi.waitFor(
        () => {
          calls += 1;
          if (calls === 1) {
            vi.useFakeTimers();
            setTimeout(() => { ready = true; }, 50);
            throw new Error('switched-to-fake');
          }
          if (ready) return 'fake-ok';
          throw new Error('fake-not-ready');
        },
        { interval: 20, timeout: 500 },
      );
      expect(got).toBe('fake-ok');
      expect(calls).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });

  // R5 P2-1 on #4916: switching timer mode inside a callback that SUCCEEDS
  // (synchronously or asynchronously) must resolve immediately with that value
  // rather than discarding it and re-invoking the callback in the new mode.
  it('waitFor preserves the returned value when a callback switches real -> fake and succeeds', async () => {
    let syncCalls = 0;
    try {
      const syncGot = await vi.waitFor(
        () => {
          syncCalls += 1;
          if (syncCalls === 1) {
            vi.useFakeTimers();
            return 'first-ok';
          }
          return 'later-ok';
        },
        { interval: 20, timeout: 200 },
      );
      expect(syncGot).toBe('first-ok');
      expect(syncCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }

    let asyncCalls = 0;
    try {
      const asyncGot = await vi.waitFor(
        async () => {
          asyncCalls += 1;
          if (asyncCalls === 1) {
            vi.useFakeTimers();
            return 'async-first-ok';
          }
          return 'async-later-ok';
        },
        { interval: 20, timeout: 200 },
      );
      expect(asyncGot).toBe('async-first-ok');
      expect(asyncCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // Fake timers are a separate code path in the shim: vitest's waitFor pumps the
  // faked clock itself, so a naive real `setTimeout` sleep deadlocks there. These
  // four pin the boundary behaviour in both directions — the shim must neither
  // hang nor accept a condition that only becomes true after the deadline.
  it('waitFor under fake timers resolves when the condition arrives in time', async () => {
    vi.useFakeTimers();
    try {
      let ready = false;
      setTimeout(() => { ready = true; }, 50);
      const got = await vi.waitFor(
        () => { if (!ready) throw new Error('not yet'); return 'arrived'; },
        { interval: 10, timeout: 500 },
      );
      expect(got).toBe('arrived');
    } finally {
      vi.useRealTimers();
    }
  });

  it('waitFor under fake timers REJECTS a condition that only arrives after the timeout', async () => {
    vi.useFakeTimers();
    try {
      let ready = false;
      setTimeout(() => { ready = true; }, 120);
      await expect(
        vi.waitFor(
          () => { if (!ready) throw new Error('late-arrival-marker'); return 'too-late'; },
          { interval: 10, timeout: 100 },
        ),
      ).rejects.toThrow('late-arrival-marker');
    } finally {
      vi.useRealTimers();
    }
  });

  // ⚠️ `interval` MUST equal `timeout` here. Not style — the alternative is a race
  // that the REFERENCE implementation loses, and it is worth spelling out because
  // the obvious "tighten the interval" edit silently reintroduces it.
  //
  // vitest's waitFor mixes the two clocks: the deadline is a REAL
  // `setTimeout(handleTimeout, timeout)` taken from `getSafeTimers()`, while the
  // faked clock only moves by `interval` per REAL interval tick. Reaching fake
  // time T therefore burns about `T - interval` of REAL time, so the margin
  // before the real deadline fires is one interval — minus the per-tick
  // scheduling overhead, paid `T / interval` times. It fails once
  //
  //     overhead >= interval² / timeout
  //
  // which for the original `interval: 10, timeout: 100` is 1ms per tick: ordinary
  // scheduling jitter, so this assertion failed on the reference side in every run
  // on a loaded machine, with no bug anywhere in this repo. Measured with the old
  // parameters: `bun test` (the shim, bounded purely by pumped fake time) 0 fail,
  // `vitest` (the reference) 1 fail — the flaky side was vitest, not the shim.
  //
  // With `interval === timeout` the condition is reached by the single advance
  // inside waitFor's synchronous pre-check, so it resolves before any real timer
  // is installed at all: no wall-clock dependency remains, rather than a wider
  // window. The multi-tick polling loop stays covered by the "arrives in time"
  // case above, whose margin is 460ms by the same arithmetic.
  it('waitFor under fake timers still observes a condition arriving exactly at the timeout', async () => {
    vi.useFakeTimers();
    try {
      let ready = false;
      setTimeout(() => { ready = true; }, 100);
      const got = await vi.waitFor(
        () => { if (!ready) throw new Error('not yet'); return 'boundary'; },
        { interval: 100, timeout: 100 },
      );
      expect(got).toBe('boundary');
    } finally {
      vi.useRealTimers();
    }
  });

  it('waitFor under fake timers surfaces the last failure when never ready', async () => {
    vi.useFakeTimers();
    try {
      await expect(
        vi.waitFor(() => { throw new Error('fake-never-ready-marker'); }, { interval: 10, timeout: 60 }),
      ).rejects.toThrow('fake-never-ready-marker');
    } finally {
      vi.useRealTimers();
    }
  });

  it('runAllTimersAsync settles a timer callback that awaits', async () => {
    vi.useFakeTimers();
    try {
      const seen: string[] = [];
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      setTimeout(async () => { await gate; seen.push('fired'); }, 10);
      void Promise.resolve().then(release);
      await vi.runAllTimersAsync();
      expect(seen).toEqual(['fired']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('advanceTimersByTimeAsync settles a timer callback that awaits', async () => {
    vi.useFakeTimers();
    try {
      const seen: string[] = [];
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      setTimeout(async () => { await gate; seen.push('fired'); }, 10);
      void Promise.resolve().then(release);
      await vi.advanceTimersByTimeAsync(20);
      expect(seen).toEqual(['fired']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('advanceTimersToNextTimerAsync advances one timer and settles its async callback', async () => {
    vi.useFakeTimers();
    try {
      const seen: string[] = [];
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      setTimeout(async () => { await gate; seen.push('first'); }, 10);
      setTimeout(() => { seen.push('second'); }, 20);
      void Promise.resolve().then(release);
      await vi.advanceTimersToNextTimerAsync();
      expect(seen).toEqual(['first']);
      expect(vi.getTimerCount()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clearAllTimers is a NO-OP when fake timers were never installed', () => {
    // REGRESSION for the single largest cause of the bun-test leg being red.
    // Bun's `vi.clearAllTimers` THROWS `Fake timers are not active. Call
    // useFakeTimers() first.` when no fake timers are installed; vitest treats
    // the same call as a no-op. An unconditional `vi.clearAllTimers()` in an
    // `afterEach` is an extremely common teardown, so under bun the test BODY
    // passed and only the teardown threw — MEASURED on
    // test/recall-frozen-cards.test.ts: 10 pass / 50 fail before, 60 pass / 0
    // fail after, and the whole-leg failing-file count went 39 → 38 with nothing
    // newly failing (same machine, same command, only the shim swapped).
    //
    // This case runs under BOTH runners, so it pins the shim to vitest's real
    // behaviour rather than to what we believe it to be.
    expect(() => vi.clearAllTimers()).not.toThrow();
  });

  it('clearAllTimers is also a no-op AFTER useRealTimers, and still works while faking', () => {
    // The other two positions around the flag we track. Installing then
    // uninstalling must return to the no-op state (otherwise a file that fakes
    // timers in one test and clears in a later teardown starts throwing again),
    // and while fake timers ARE installed the call must still reach through and
    // actually clear — a shim that always swallowed would silently leak timers
    // into the next test, which is worse than the throw it replaced.
    vi.useFakeTimers();
    vi.useRealTimers();
    expect(() => vi.clearAllTimers()).not.toThrow();

    vi.useFakeTimers();
    try {
      const seen: string[] = [];
      setTimeout(() => seen.push('should-not-fire'), 10);
      vi.clearAllTimers();
      vi.advanceTimersByTime(50);
      expect(seen).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  // NOTE: the hoisting helper is intentionally NOT asserted here, for two
  // reasons. (1) vitest's transform physically lifts that call to the top of the
  // module, above the imports — so merely writing it inside a test body makes the
  // file unparseable under vitest ("Expected a semicolon … after a statement").
  // (2) scripts/run-bun-tests.mjs matches the bare identifier to decide which
  // files the bun leg must skip, so even naming it in prose here would exclude
  // THIS file from the very leg it is meant to guard. It is unsupported under
  // bun, not shimmed — see the "DELIBERATELY NOT SHIMMED" list in
  // test/bun-test-shim.ts.
});

// The home fence has TWO override targets and TWO import forms; all four
// combinations must land inside the fenced home. `userInfo().homedir` does not go
// through `homedir()` (it leaked to the real `/root` before it was overridden),
// and the default export is a separate binding from the namespace — an earlier
// shape of the bun fence pointed `default` at the UNFENCED module. Assert the
// cross-product so neither route can regress silently on either runner.
describe('home fence parity (both override targets, both import forms)', () => {
  // Assert equality with the CURRENT fenced env, not inequality with one
  // machine's home path. `not.toBe('/root')` would pass on a GitHub runner
  // (`/home/runner`) or macOS (`/Users/...`) even if the fence were leaking
  // entirely — a false green wherever this repo's CI actually runs.
  const expectedHome = () => (process.platform === 'win32'
    ? process.env.USERPROFILE
    : process.env.HOME);

  it('homedir() and userInfo().homedir both equal the fenced HOME', () => {
    expect(expectedHome()).toBeTruthy();
    expect(homedir()).toBe(expectedHome());
    expect(userInfo().homedir).toBe(expectedHome());
  });

  // The assertion above only proves CONSISTENCY: both fences set `process.env.HOME`
  // AND redirect `homedir()`, so comparing the two to each other still passes if
  // the fence is removed entirely (measured — that mutation stayed green). Anchor
  // containment on something the fence cannot move: the OS temp root. Both fences
  // mint their disposable home under `tmpdir()`, and a leak to a real home
  // (`/root`, `/home/runner`, `/Users/...`) is not under it — on any platform,
  // which `not.toBe('/root')` could not claim.
  it('the fenced home lives under the OS temp root, not a real user home', () => {
    const home = homedir();
    const tmpRoot = realpathSync(tmpdir());
    expect(realpathSync(home).startsWith(tmpRoot)).toBe(true);
  });

  it('the default import sees the same fenced values as the named import', () => {
    expect(osDefault.homedir()).toBe(expectedHome());
    expect(osDefault.userInfo().homedir).toBe(expectedHome());
  });

  // The fence substitutes `homedir`, and must keep that field's ORIGINAL type:
  // `userInfo({ encoding: 'buffer' })` returns Buffers under Node (Bun 1.4 returns
  // strings for both overloads), so a hardcoded string produced a mixed
  // `username: Buffer, homedir: string` object no runtime ever returns. Compare the
  // two fields rather than asserting one concrete type, so this passes on either
  // runtime and still fails if the substitution changes the shape.
  it('userInfo({encoding:"buffer"}) keeps homedir the same type as username', () => {
    const info = userInfo({ encoding: 'buffer' }) as unknown as { homedir: unknown; username: unknown };
    expect(Buffer.isBuffer(info.homedir)).toBe(Buffer.isBuffer(info.username));
    // …and whatever the type, it still points at the fenced home.
    const asString = Buffer.isBuffer(info.homedir) ? info.homedir.toString() : String(info.homedir);
    expect(asString).toBe(expectedHome());
  });

  it('non-home fields of userInfo are left real', () => {
    expect(typeof userInfo().uid).toBe('number');
    expect(typeof userInfo().username).toBe('string');
  });
});

// `.sequential` is shimmed under bun as an IDENTITY, which is only correct because
// `bun test` runs tests sequentially by default. Assert that default directly, so
// a future Bun release that makes concurrency the default turns this red instead
// of letting the identity silently stop meaning what the caller asked for.
describe.sequential('sequential parity', () => {
  const order: string[] = [];

  it.sequential('first test yields, then finishes', async () => {
    order.push('first-start');
    await new Promise(resolve => setTimeout(resolve, 30));
    order.push('first-end');
    expect(order).toEqual(['first-start', 'first-end']);
  });

  it.sequential('second test starts only after the first fully finished', () => {
    order.push('second');
    // Interleaving would give ['first-start', 'second', …] instead.
    expect(order).toEqual(['first-start', 'first-end', 'second']);
  });
});

// Exact-path env overrides that bypass `homedir()`/`userInfo()` and lead to real
// writes (usage ledger, dashboard control audit, miramcp config + pidfile, the
// core-only state dir). A value inherited from the caller's shell would have the
// suite mutate live state, so both fences DELETE them. Asserting absence — rather
// than "points somewhere safe" — matches the chosen contract: `resolveBotConfigPath`
// fails closed on a set-but-missing path, so redirecting would change behaviour for
// every test that never set the variable.
//
// ⚠️ The test SEEDS the variables itself and calls the shared helper directly.
// Merely asserting they are unset after setup is a zero-input guard: in CI (and any
// clean shell) most of these are unset anyway, so deleting every `delete` from the
// helper still passed — measured: fence fully disabled + clean env = 21/21 green.
// Seeding is what gives the guard teeth on the machines that actually run it.
describe('exact-path env overrides are cleared by the shared fence', () => {
  const cleared = [
    'BOTS_CONFIG',
    'PM2_HOME',
    'PLUGIN_PM2_HOME',
    'BOTMUX_USAGE_DIR',
    'BOTMUX_DASHBOARD_CONTROL_AUDIT_PATH',
    'BOTMUX_CORE_STATE_DIR',
    'BOTMUX_GLOBAL_CONFIG_FILE',
    'BOTMUX_WRAPPER_BIN',
    'BOTMUX_BIN',
    'BOTMUX_DATA_DIR',
    'MIRAMCP_CONFIG_PATH',
    'MIRA_CONFIG_PATH',
    'MIRAMCP_PID_FILE',
  ] as const;

  it('deletes every one of them even when the caller had them set', () => {
    // Drive the helper against a THROWAWAY env object, not `process.env`. The
    // helper also rewrites the CLI homes (`CODEX_HOME`, `GROK_HOME`, …) and the
    // `XDG_*`/Windows profile dirs, so snapshotting only the ten keys asserted
    // here would leave any of those the caller had set pointing at the temp dir
    // this test then deletes — a dangling path for every later test in the
    // process. An isolated object sidesteps the whole restore problem.
    const env: NodeJS.ProcessEnv = {};
    for (const name of cleared) env[name] = `/root/.botmux/sentinel-${name}`;
    // A CLI home too, to prove the isolation covers the keys this test does not
    // assert on: it must be rewritten inside `env` and never touch process.env.
    env.CODEX_HOME = '/root/.codex';
    const before = process.env.CODEX_HOME;

    const fencedHome = mkdtempSync(join(tmpdir(), 'fence-env-parity-'));
    try {
      fenceHomeRootedEnv(fencedHome, env);
      expect(cleared.filter(name => env[name] !== undefined)).toEqual([]);
      // Redirected, not deleted — and inside the fence.
      expect(env.CODEX_HOME).toBe(join(fencedHome, '.codex'));
      // The live environment was not touched at all.
      expect(process.env.CODEX_HOME).toBe(before);
    } finally {
      rmSync(fencedHome, { recursive: true, force: true });
    }
  });

  it('drops a session identity wrapper from PATH and the shell hooks that restore it', () => {
    const bin = '/root/.botmux/data/cli-identity/session.bin';
    const env: NodeJS.ProcessEnv = {
      BOTMUX_IDENTITY_BIN: bin, BOTMUX_IDENTITY_ORIG_SHELL: '/usr/bin/bash',
      PATH: [bin, '/usr/bin', '/bin'].join(delimiter),
      BASH_ENV: join(bin, 'shell', 'bash_env.sh'), ZDOTDIR: join(bin, 'shell'), SHELL: join(bin, 'shell', 'bash'),
    };
    const fencedHome = mkdtempSync(join(tmpdir(), 'fence-env-identity-'));
    try {
      fenceHomeRootedEnv(fencedHome, env);
      expect(env).toEqual({ PATH: ['/usr/bin', '/bin'].join(delimiter), SHELL: '/usr/bin/bash' });
    } finally {
      rmSync(fencedHome, { recursive: true, force: true });
    }
  });

  it('and none of them is set inside the fenced run itself', () => {
    const stillSet = cleared.filter(name => process.env[name] !== undefined);
    expect(stillSet).toEqual([]);
  });
});

// `toHaveBeenCalledExactlyOnceWith` is shimmed under bun (vitest has it natively).
// Its meaning is a CONJUNCTION — called exactly once, AND with these arguments — so
// the guard has to cover the failing quadrants too: a shim that only compared
// arguments would pass for a mock called three times whose first call matched, and
// one that only counted calls would pass for a single wrong-argument call. The
// repository's two production users only exercise the passing case, so without these
// the count check could be deleted and CI would stay green.
describe('toHaveBeenCalledExactlyOnceWith parity', () => {
  it('passes when called exactly once with those arguments', () => {
    const fn = vi.fn();
    fn('a', 1);
    expect(fn).toHaveBeenCalledExactlyOnceWith('a', 1);
  });

  it('FAILS when called twice, even though the first call matches', () => {
    const fn = vi.fn();
    fn('a', 1);
    fn('a', 1);
    expect(() => expect(fn).toHaveBeenCalledExactlyOnceWith('a', 1)).toThrow();
  });

  it('FAILS when called once with different arguments', () => {
    const fn = vi.fn();
    fn('b', 2);
    expect(() => expect(fn).toHaveBeenCalledExactlyOnceWith('a', 1)).toThrow();
  });

  it('FAILS when never called at all', () => {
    const fn = vi.fn();
    expect(() => expect(fn).toHaveBeenCalledExactlyOnceWith('a', 1)).toThrow();
  });
});

// `it.runIf(cond)` must behave exactly like `skipIf(!cond)`: Bun ships skipIf but
// not runIf, and the shim inverts it. Asserting the ran/skipped split (rather
// than just "did not crash") is what makes the equivalence testable.
const runIfRan: string[] = [];

describe('it.runIf parity', () => {
  it.runIf(true)('runs when the condition is true', () => {
    runIfRan.push('true-branch');
    expect(true).toBe(true);
  });

  it.runIf(false)('is skipped when the condition is false', () => {
    runIfRan.push('false-branch');
    expect(true).toBe(true);
  });

  it('observes exactly the true branch having run', () => {
    expect(runIfRan).toEqual(['true-branch']);
  });
});

describe.runIf(false)('describe.runIf(false) skips the whole block', () => {
  it('must never run', () => {
    runIfRan.push('block-branch');
    expect(true).toBe(true);
  });
});

// A tuple-wrapped `it.each` row must deliver its value on BOTH runners, including when
// the value is an empty array.
//
// WHY THIS IS HERE: a BARE `[]` row (`it.each([null, [], 'x'])`) spreads to zero
// arguments under `bun test`, so a callback declaring a parameter reads as wanting a
// `done` callback — the runner waits for one and the case dies at the timeout. Three
// real files hit it (`bot-description-schema`, `budget-tracker`, `model-pricing`) and
// each burned the full 180s ceiling on a synchronous body, which presents as a hang
// rather than as bad data.
//
// This guard pins the DELIVERY SEMANTICS for the rows below; it cannot see a new
// offender in another file (its rows are its own). Repo-wide recurrence is caught by
// the AST scan in `test/bun-runner-selectors.test.ts`.
//
// The guard asserts the SUPPORTED form rather than the broken one: a test that expects
// a timeout would take the timeout to pass. `[[]]` is unambiguous under both runners,
// so this stays green while pinning the value that must arrive.
const eachRowsSeen: unknown[] = [];
describe('it.each row delivery', () => {
  it.each([[null], [[]], ['text'], [{ a: 1 }]])('delivers row %j as one argument', value => {
    eachRowsSeen.push(value);
    // `undefined` is what a zero-argument spread produces — the failure mode itself.
    expect(wasDelivered(value)).toBe(true);
  });

  it('saw every row, with the empty array intact', () => {
    expect(eachRowsSeen).toHaveLength(4);
    expect(eachRowsSeen[0]).toBeNull();
    // The empty array must arrive AS an empty array, not as `undefined` or a spread.
    expect(Array.isArray(eachRowsSeen[1])).toBe(true);
    expect(eachRowsSeen[1]).toEqual([]);
    expect(eachRowsSeen[2]).toBe('text');
    expect(eachRowsSeen[3]).toEqual({ a: 1 });
  });
});

/** True when the row reached the callback at all; `undefined` means it did not. */
function wasDelivered(value: unknown): boolean {
  return value !== undefined;
}
