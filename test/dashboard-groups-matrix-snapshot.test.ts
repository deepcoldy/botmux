import { describe, expect, it, vi } from "vitest";

import {
  compactGroupsMatrix,
  createGroupsMatrixSnapshot,
  enrichSessionsWithGroupNames,
  roleWriteShouldInvalidate,
  type GroupsMatrix,
} from "../src/dashboard/groups-matrix-snapshot.js";

function matrix(name = "Release room"): GroupsMatrix {
  return {
    chats: [
      {
        chatId: "oc_release",
        name,
        avatar: "https://example.com/release.png",
        ownerId: "ou_owner",
        memberBots: [{ larkAppId: "cli_a", inChat: true }],
      },
    ],
    bots: [{ larkAppId: "cli_a", botName: "Codex" }],
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function controlledBuild() {
  const builds: Deferred<GroupsMatrix>[] = [];
  const build = vi.fn(() => {
    const next = deferred<GroupsMatrix>();
    builds.push(next);
    return next.promise;
  });
  return { build, builds };
}

describe("groups matrix snapshot", () => {
  it("coalesces concurrent cold builds and reuses the value within the TTL", async () => {
    const { build, builds } = controlledBuild();
    const snapshot = createGroupsMatrixSnapshot(build);

    const first = snapshot.get();
    const second = snapshot.get();
    expect(build).toHaveBeenCalledTimes(1);
    builds[0]!.resolve(matrix());
    await expect(Promise.all([first, second])).resolves.toEqual([matrix(), matrix()]);
    await snapshot.get();
    expect(build).toHaveBeenCalledTimes(1);
  });

  it("returns warm stale values immediately and shares one background refresh with force", async () => {
    let time = 0;
    const { build, builds } = controlledBuild();
    const snapshot = createGroupsMatrixSnapshot(build, { ttlMs: 30, now: () => time });

    const cold = snapshot.get();
    builds[0]!.resolve(matrix("Initial"));
    await cold;

    time = 31;
    const staleA = snapshot.get();
    const staleB = snapshot.get();
    await expect(Promise.all([staleA, staleB])).resolves.toEqual([
      matrix("Initial"),
      matrix("Initial"),
    ]);
    expect(build).toHaveBeenCalledTimes(2);

    const forced = snapshot.get({ force: true });
    let forcedSettled = false;
    void forced.then(() => {
      forcedSettled = true;
    });
    await Promise.resolve();
    expect(forcedSettled).toBe(false);
    expect(build).toHaveBeenCalledTimes(2);

    builds[1]!.resolve(matrix("Refreshed"));
    await expect(forced).resolves.toEqual(matrix("Refreshed"));
    await expect(snapshot.get()).resolves.toEqual(matrix("Refreshed"));
    expect(build).toHaveBeenCalledTimes(2);
  });

  it("force refreshes even when the cached value is still fresh", async () => {
    const build = vi.fn().mockResolvedValueOnce(matrix("First")).mockResolvedValueOnce(matrix("Second"));
    const snapshot = createGroupsMatrixSnapshot(build);

    await snapshot.get();
    await expect(snapshot.get({ force: true })).resolves.toEqual(matrix("Second"));
    expect(build).toHaveBeenCalledTimes(2);
  });

  it("coalesces post-invalidation reads into one trailing build and never accepts the old generation", async () => {
    const { build, builds } = controlledBuild();
    const snapshot = createGroupsMatrixSnapshot(build);

    const cold = snapshot.get();
    builds[0]!.resolve(matrix("Initial"));
    await cold;

    const oldForced = snapshot.get({ force: true });
    snapshot.invalidate();

    // A write-driven invalidation is a read-your-writes barrier: plain reads
    // await the current-generation build instead of the pre-write value, and
    // concurrent readers share one trailing build.
    const readA = snapshot.get();
    const readB = snapshot.get();
    const forcedA = snapshot.get({ force: true });
    const forcedB = snapshot.get({ force: true });
    expect(build).toHaveBeenCalledTimes(2);

    builds[1]!.resolve(matrix("Old generation"));
    await expect(oldForced).resolves.toEqual(matrix("Old generation"));
    // The obsolete success cannot satisfy the barriers; the trailing current
    // generation build has started.
    expect(build).toHaveBeenCalledTimes(3);
    const readC = snapshot.get();

    builds[2]!.resolve(matrix("Post invalidation"));
    await expect(Promise.all([readA, readB, forcedA, forcedB, readC])).resolves.toEqual([
      matrix("Post invalidation"),
      matrix("Post invalidation"),
      matrix("Post invalidation"),
      matrix("Post invalidation"),
      matrix("Post invalidation"),
    ]);
    await expect(snapshot.get()).resolves.toEqual(matrix("Post invalidation"));
    expect(build).toHaveBeenCalledTimes(3);
  });

  it("runs a queued trailing refresh even when the obsolete build rejects", async () => {
    const onRefreshError = vi.fn();
    const { build, builds } = controlledBuild();
    const snapshot = createGroupsMatrixSnapshot(build, { onRefreshError });

    const cold = snapshot.get();
    builds[0]!.resolve(matrix("Initial"));
    await cold;

    const oldForced = snapshot.get({ force: true });
    snapshot.invalidate();
    const barrier = snapshot.get();
    const currentForced = snapshot.get({ force: true });

    const error = new Error("obsolete failure");
    builds[1]!.reject(error);
    await expect(oldForced).resolves.toEqual(matrix("Initial"));
    expect(onRefreshError).toHaveBeenCalledWith(error);
    expect(build).toHaveBeenCalledTimes(3);

    builds[2]!.resolve(matrix("Current generation"));
    await expect(barrier).resolves.toEqual(matrix("Current generation"));
    await expect(currentForced).resolves.toEqual(matrix("Current generation"));
  });

  it("does not let an obsolete rejection extend retry validity", async () => {
    let time = 0;
    const { build, builds } = controlledBuild();
    const snapshot = createGroupsMatrixSnapshot(build, {
      retryMs: 5_000,
      now: () => time,
    });

    const cold = snapshot.get();
    builds[0]!.resolve(matrix("Initial"));
    await cold;

    const oldForced = snapshot.get({ force: true });
    snapshot.invalidate();
    const barrier = snapshot.get();
    builds[1]!.reject(new Error("obsolete failure"));
    await expect(oldForced).resolves.toEqual(matrix("Initial"));
    expect(build).toHaveBeenCalledTimes(3);

    // The obsolete rejection must not arm the retry throttle: the trailing
    // current-generation build already runs and is satisfied by its result.
    time = 10;
    builds[2]!.resolve(matrix("Current generation"));
    await expect(barrier).resolves.toEqual(matrix("Current generation"));
    await expect(snapshot.get()).resolves.toEqual(matrix("Current generation"));
    expect(build).toHaveBeenCalledTimes(3);
  });

  it("serves the last successful snapshot when a current refresh fails", async () => {
    const onRefreshError = vi.fn();
    const build = vi
      .fn()
      .mockResolvedValueOnce(matrix())
      .mockRejectedValueOnce(new Error("daemon unavailable"));
    const snapshot = createGroupsMatrixSnapshot(build, { onRefreshError });

    await snapshot.get();
    snapshot.invalidate();
    await expect(snapshot.get({ force: true })).resolves.toEqual(matrix());
    expect(onRefreshError).toHaveBeenCalledOnce();
  });

  it("does not renew freshness after a current-generation failure and retries after invalidation", async () => {
    let time = 0;
    const onRefreshError = vi.fn();
    const { build, builds } = controlledBuild();
    const snapshot = createGroupsMatrixSnapshot(build, {
      ttlMs: 30,
      retryMs: 5_000,
      now: () => time,
      onRefreshError,
    });
    const cold = snapshot.get();
    builds[0]!.resolve(matrix("Initial"));
    await cold;

    time = 31;
    await expect(snapshot.get()).resolves.toEqual(matrix("Initial"));
    builds[1]!.reject(new Error("current failure"));
    await vi.waitFor(() => expect(onRefreshError).toHaveBeenCalledOnce());
    time = 32;
    await expect(snapshot.get()).resolves.toEqual(matrix("Initial"));
    expect(build).toHaveBeenCalledTimes(2);

    snapshot.invalidate();
    const afterInvalidate = snapshot.get();
    expect(build).toHaveBeenCalledTimes(3);
    const forced = snapshot.get({ force: true });
    builds[2]!.resolve(matrix("Recovered"));
    await expect(Promise.all([afterInvalidate, forced])).resolves.toEqual([
      matrix("Recovered"),
      matrix("Recovered"),
    ]);
  });

  it("keeps the original fresh TTL when a forced refresh fails before expiry", async () => {
    let time = 0;
    const { build, builds } = controlledBuild();
    const snapshot = createGroupsMatrixSnapshot(build, {
      ttlMs: 100,
      retryMs: 5,
      now: () => time,
    });
    const cold = snapshot.get();
    builds[0]!.resolve(matrix("Initial"));
    await cold;

    time = 1;
    const forced = snapshot.get({ force: true });
    builds[1]!.reject(new Error("forced failure"));
    await expect(forced).resolves.toEqual(matrix("Initial"));

    time = 6;
    await expect(snapshot.get()).resolves.toEqual(matrix("Initial"));
    expect(build).toHaveBeenCalledTimes(2);

    time = 100;
    await expect(snapshot.get()).resolves.toEqual(matrix("Initial"));
    expect(build).toHaveBeenCalledTimes(3);
    const refreshed = snapshot.get({ force: true });
    builds[2]!.resolve(matrix("Recovered"));
    await expect(refreshed).resolves.toEqual(matrix("Recovered"));
  });

  it("does not let a synchronously throwing background loader reject a warm stale read", async () => {
    const build = vi.fn()
      .mockResolvedValueOnce(matrix("Initial"))
      .mockImplementationOnce(() => { throw new Error("synchronous fanout failure"); });
    const snapshot = createGroupsMatrixSnapshot(build);
    await snapshot.get();
    snapshot.invalidate();

    await expect(snapshot.get()).resolves.toEqual(matrix("Initial"));
    await Promise.resolve();
    expect(build).toHaveBeenCalledTimes(2);
  });

  it("rejects cold readers together and permits an immediate retry", async () => {
    let time = 0;
    const onRefreshError = vi.fn();
    const { build, builds } = controlledBuild();
    const snapshot = createGroupsMatrixSnapshot(build, {
      retryMs: 5_000,
      now: () => time,
      onRefreshError,
    });

    const first = snapshot.get();
    const second = snapshot.get();
    const error = new Error("cold failure");
    builds[0]!.reject(error);
    await expect(Promise.all([first, second])).rejects.toThrow("cold failure");
    expect(onRefreshError).toHaveBeenCalledWith(error);

    const retry = snapshot.get();
    expect(build).toHaveBeenCalledTimes(2);
    builds[1]!.resolve(matrix("Recovered"));
    await expect(retry).resolves.toEqual(matrix("Recovered"));
  });
});

describe("groups presentation projection", () => {
  it("returns only the chat presentation allowlist", () => {
    expect(compactGroupsMatrix(matrix())).toEqual({
      chats: [
        {
          chatId: "oc_release",
          name: "Release room",
          avatar: "https://example.com/release.png",
        },
      ],
    });
  });

  it("fills missing group names without changing p2p or existing names", () => {
    const presentation = new Map([
      ["oc_release", { chatId: "oc_release", name: "Release room" }],
      ["oc_dm", { chatId: "oc_dm", name: "Wrong p2p name" }],
    ]);
    const sessions = enrichSessionsWithGroupNames(
      [
        { sessionId: "g1", chatId: "oc_release", chatType: "group" },
        {
          sessionId: "g2",
          chatId: "oc_release",
          chatType: "group",
          chatDisplayName: "Pinned name",
        },
        { sessionId: "p1", chatId: "oc_dm", chatType: "p2p", chatDisplayName: "Alice" },
      ],
      presentation,
    );

    expect(sessions).toEqual([
      { sessionId: "g1", chatId: "oc_release", chatType: "group", chatDisplayName: "Release room" },
      { sessionId: "g2", chatId: "oc_release", chatType: "group", chatDisplayName: "Pinned name" },
      { sessionId: "p1", chatId: "oc_dm", chatType: "p2p", chatDisplayName: "Alice" },
    ]);
  });
});

describe("roleWriteShouldInvalidate", () => {
  // ── invalidate: a role file was actually written / deleted ──────────────
  it("invalidates when the daemon reports a real role-file write (changed:true)", () => {
    // PUT with content → {ok:true,changed:true}; DELETE that removed a file →
    // {ok:true,existed:true,changed:true}; apply real write → {ok:true,changed:true}.
    expect(roleWriteShouldInvalidate(true, { ok: true, changed: true })).toBe(true);
    expect(roleWriteShouldInvalidate(true, { ok: true, existed: true, changed: true })).toBe(true);
    expect(roleWriteShouldInvalidate(true, { ok: true, changed: true, byteLength: 42 })).toBe(true);
  });

  it("invalidates a success that omits `changed` (fail-safe: refresh when unsure)", () => {
    // A proxied text body we can't introspect, or any writer that doesn't emit
    // `changed`, should still refresh the badge rather than leave it stale.
    expect(roleWriteShouldInvalidate(true, { ok: true })).toBe(true);
    expect(roleWriteShouldInvalidate(true, "OK")).toBe(true);
    expect(roleWriteShouldInvalidate(true, null)).toBe(true);
  });

  // ── do NOT invalidate: nothing changed → busting the cache would just
  //    punch through the 30s snapshot on a common no-op ─────────────────────
  it("does not invalidate an injectMode-only PUT (changed:false, hasRole untouched)", () => {
    // saveInjectMode() sends {injectMode} with no content → daemon writes only
    // the .meta.json sidecar and reports changed:false.
    expect(roleWriteShouldInvalidate(true, { ok: true, changed: false })).toBe(false);
  });

  it("does not invalidate a DELETE that removed nothing (existed/changed:false)", () => {
    expect(roleWriteShouldInvalidate(true, { ok: true, existed: false, changed: false })).toBe(false);
  });

  it("does not invalidate on apply preview (ok:true but changed:false)", () => {
    expect(
      roleWriteShouldInvalidate(true, { ok: true, preview: true, changed: false, wouldOverwrite: true }),
    ).toBe(false);
  });

  it("does not invalidate when apply is a no-op / missing entry (changed:false)", () => {
    expect(roleWriteShouldInvalidate(true, { ok: false, error: "missing_entry", changed: false })).toBe(false);
  });

  it("does not invalidate on an application-level failure (ok:false)", () => {
    expect(roleWriteShouldInvalidate(true, { ok: false, error: "content_required" })).toBe(false);
  });

  it("does not invalidate when the HTTP call failed (e.g. 409 chat_role_exists / 500)", () => {
    // upstream.ok is false for 4xx/5xx — never invalidate regardless of body.
    expect(roleWriteShouldInvalidate(false, { ok: false, error: "chat_role_exists" })).toBe(false);
    expect(roleWriteShouldInvalidate(false, { ok: true, changed: true })).toBe(false);
  });
});
