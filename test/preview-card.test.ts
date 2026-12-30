import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { addPreviewImages, buildPreviewCard, derivePreviewCardPostUuid, parsePreviewActions, parsePreviewCardArgs } from '../src/features/preview-card/card.js';
import { notifySessionClose, runPreviewHook } from '../src/features/preview-card/lifecycle-hook.js';
import {
  createPreviewCardUpsert,
  isPreviewCardUpdateExpiredError,
  previewCardPath,
  readPreviewCard,
  resolvePreviewAction,
  upsertPreviewCard,
} from '../src/features/preview-card/store.js';
import { LARK_CODE_MESSAGE_UPDATE_EXPIRED, LarkApiError } from '../src/im/lark/lark-errors.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'preview-card-')); });
afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

const actions = parsePreviewActions([{ id: 'android', label: '重试', action: 'preview_rerun', target: 'android' }]);

describe('preview card', () => {
  it('serializes concurrent CLI updates on disk and routes current declared buttons only', async () => {
    const path = previewCardPath(dir, 'app', 'session', 'preview:a/b');
    const create = vi.fn(async () => 'om_card');
    const patch = vi.fn(async () => {});
    await Promise.all([1, 2].map(() => upsertPreviewCard(path, actions, create, patch)));
    expect(create).toHaveBeenCalledTimes(1);
    // One reconcile after the initial create, then the second upsert's PATCH.
    expect(patch).toHaveBeenCalledTimes(2);
    expect(patch).toHaveBeenCalledWith('om_card');
    const value = { key: 'android', kind: 'preview_rerun', target: 'android' };
    expect(resolvePreviewAction(path, 'om_card', value)).toEqual(actions[0]);
    expect(resolvePreviewAction(path, 'om_other', value)).toBeUndefined();
    expect(resolvePreviewAction(path, 'om_card', { ...value, command: 'run' })).toBeUndefined();
    expect(resolvePreviewAction(path, 'om_card', { ...value, target: 'ios' })).toBeUndefined();
    await upsertPreviewCard(path, [], create, patch);
    expect(resolvePreviewAction(path, 'om_card', value)).toBeUndefined();
    expect(previewCardPath(dir, 'app', 'other', 'preview:a/b')).not.toBe(path);
  });

  it('re-creates the card after a terminal PATCH failure and keeps transient failures pinned', async () => {
    const path = previewCardPath(dir, 'app', 'session', 'recreate');
    class TerminalPatchError extends Error { constructor() { super('gone'); this.name = 'MessageWithdrawnError'; } }
    class TransientPatchError extends Error { constructor() { super('rate limited'); this.name = 'RateLimited'; } }
    const isTerminal = (error: unknown) => error instanceof TerminalPatchError;
    const create = vi.fn(async () => 'om_first');
    await upsertPreviewCard(path, actions, create, vi.fn(async () => {}));
    expect(create).toHaveBeenCalledTimes(1);
    // First post has no replaced id; its uuid derives from the card path only.
    expect(create).toHaveBeenLastCalledWith(undefined);

    // Transient PATCH failure propagates, creates nothing, and the dead id is
    // not rewritten so a retry still targets the same stored message.
    const transientPatch = vi.fn(async () => { throw new TransientPatchError(); });
    await expect(upsertPreviewCard(path, actions, create, transientPatch, { isTerminalPatchError: isTerminal }))
      .rejects.toBeInstanceOf(TransientPatchError);
    expect(create).toHaveBeenCalledTimes(1);
    expect(readPreviewCard(path)?.messageId).toBe('om_first');

    // Terminal PATCH failure: a fresh card is posted and the store re-pointed.
    // create receives the dead message id so the caller can derive a replacement
    // uuid that escapes Feishu's 1-hour uuid dedupe window.
    create.mockImplementationOnce(async () => 'om_second');
    const terminalPatch = vi.fn(async (id: string) => {
      if (id === 'om_first') throw new TerminalPatchError();
    });
    const recreated = await upsertPreviewCard(path, actions, create, terminalPatch, { isTerminalPatchError: isTerminal });
    expect(recreated).toBe('om_second');
    expect(terminalPatch).toHaveBeenCalledWith('om_first');
    expect(create).toHaveBeenLastCalledWith('om_first');
    expect(readPreviewCard(path)?.messageId).toBe('om_second');

    // Later upserts PATCH the new card; the terminal path never fires again.
    const nextPatch = vi.fn(async () => {});
    await upsertPreviewCard(path, actions, create, nextPatch, { isTerminalPatchError: isTerminal });
    expect(nextPatch).toHaveBeenCalledWith('om_second');
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('derives a replacement uuid that escapes the Feishu uuid dedupe window', async () => {
    const path = previewCardPath(dir, 'app', 'session', 'uuid-window');
    const firstUuid = derivePreviewCardPostUuid(path);
    // First-post uuid is byte-stable against the original on-disk identity
    // (backward compatibility: existing stores keep their first-post uuid).
    expect(firstUuid).toBe(basename(path).slice(0, 32));
    expect(derivePreviewCardPostUuid(path)).toBe(firstUuid);
    const replaceA = derivePreviewCardPostUuid(path, 'om_dead_a');
    expect(replaceA).not.toBe(firstUuid);
    expect(derivePreviewCardPostUuid(path, 'om_dead_a')).toBe(replaceA);
    expect(derivePreviewCardPostUuid(path, 'om_dead_b')).not.toBe(replaceA);
    for (const uuid of [firstUuid, replaceA]) expect(uuid).toMatch(/^[A-Za-z0-9_-]{1,50}$/);

    // End-to-end against a provider that reproduces Feishu uuid dedupe: a
    // repeated uuid returns the original message id instead of creating a card.
    class Withdrawn extends Error { constructor() { super('gone'); this.name = 'MessageWithdrawnError'; } }
    const byUuid = new Map<string, string>();
    let seq = 0;
    const dedupePost = (uuid: string) => {
      let id = byUuid.get(uuid);
      if (!id) { id = `om_${++seq}`; byUuid.set(uuid, id); }
      return id;
    };
    const create = vi.fn(async (replacedMessageId?: string) =>
      dedupePost(derivePreviewCardPostUuid(path, replacedMessageId)));
    const first = await upsertPreviewCard(path, actions, create, vi.fn(async () => {}));
    expect(first).toBe('om_1');
    const deadPatch = vi.fn(async (id: string) => { if (id === 'om_1') throw new Withdrawn(); });
    const recreated = await upsertPreviewCard(path, actions, create, deadPatch,
      { isTerminalPatchError: error => error instanceof Withdrawn });
    // A fixed uuid would make the provider hand back the withdrawn om_1; the
    // replacement uuid must allocate a real new card and the store re-points.
    expect(recreated).toBe('om_2');
    expect(readPreviewCard(path)?.messageId).toBe('om_2');
    // Retry idempotency for the SAME dead id is guaranteed by the pure-function
    // invariant above (same dead id -> same uuid) combined with provider-side
    // uuid dedupe: a re-post that never reached the atomic store write returns
    // the already-created om_2 instead of opening a third card.
  });

  it('owns the uuid decision in the upsert factory so a post sees first vs replacement uuids', async () => {
    const path = previewCardPath(dir, 'app', 'session', 'factory');
    const postedUuids: string[] = [];
    const post = vi.fn(async (uuid: string) => { postedUuids.push(uuid); return `om_${postedUuids.length}`; });
    const callbacks = createPreviewCardUpsert(path, {
      post,
      patch: vi.fn(),
      isTerminalPatchError: error => error instanceof Error,
    });
    // First post: undefined replaced id -> first-post uuid.
    expect(await callbacks.create()).toBe('om_1');
    // Replacement post: dead id threaded into a distinct derived uuid.
    expect(await callbacks.create('om_1')).toBe('om_2');
    expect(postedUuids[0]).toBe(basename(path).slice(0, 32));
    expect(postedUuids[1]).toBe(derivePreviewCardPostUuid(path, 'om_1'));
    expect(postedUuids[1]).not.toBe(postedUuids[0]);
  });

  it('drives the full withdrawn-recreate sequence through the factory without duplicate cards', async () => {
    const path = previewCardPath(dir, 'app', 'session', 'full-sequence');
    class Withdrawn extends Error { constructor(id: string) { super(`withdrawn ${id}`); this.name = 'MessageWithdrawnError'; } }
    // Feishu server-side uuid dedupe: a repeated uuid returns the original id.
    const byUuid = new Map<string, string>();
    let seq = 0;
    const seenUuids: string[] = [];
    const post = vi.fn(async (uuid: string) => {
      seenUuids.push(uuid);
      let id = byUuid.get(uuid);
      if (!id) { id = `om_${++seq}`; byUuid.set(uuid, id); }
      return id;
    });
    const withdrawnIds = new Set<string>();
    const patch = vi.fn(async (id: string) => { if (withdrawnIds.has(id)) throw new Withdrawn(id); });
    const callbacks = createPreviewCardUpsert(path, {
      post,
      patch,
      isTerminalPatchError: error => error instanceof Withdrawn,
    });
    const run = () => upsertPreviewCard(path, actions, callbacks.create, callbacks.patch, callbacks.options);

    // First post allocates om_1 with uuid A.
    expect(await run()).toBe('om_1');
    const uuidA = seenUuids[0];
    expect(uuidA).toBe(basename(path).slice(0, 32));

    // Withdraw om_1 -> recreate om_2 with a distinct uuid B.
    withdrawnIds.add('om_1');
    expect(await run()).toBe('om_2');
    const uuidB = seenUuids.at(-1)!;
    expect(uuidB).not.toBe(uuidA);
    expect(readPreviewCard(path)?.messageId).toBe('om_2');

    // Crash after om_2 was created but before its store write landed: roll the
    // store back to om_1. The same dead id derives the same uuid B, so provider
    // dedupe hands back om_2 instead of opening a third card.
    writeFileSync(path, JSON.stringify({ messageId: 'om_1', actions }), { mode: 0o600 });
    expect(await run()).toBe('om_2');
    expect(seq).toBe(2);
    expect(readPreviewCard(path)?.messageId).toBe('om_2');

    // Withdraw om_2 as well -> forks to uuid C and creates om_3.
    withdrawnIds.add('om_2');
    expect(await run()).toBe('om_3');
    const uuidC = seenUuids.at(-1)!;
    expect(new Set([uuidA, uuidB, uuidC]).size).toBe(3);
    expect(uuidC).not.toBe(uuidA);
    expect(uuidC).not.toBe(uuidB);
    expect(readPreviewCard(path)?.messageId).toBe('om_3');
    // Exactly three real provider cards across the whole sequence.
    expect(seq).toBe(3);
  });

  it('rolls over preview card automatically when PATCH fails with MessageUpdateExpiredError or Lark 230031', async () => {
    const path = previewCardPath(dir, 'app', 'session', 'expired-window');
    class ExpiredError extends Error {
      constructor(id: string) {
        super(`Message ${id} can no longer be updated`);
        this.name = 'MessageUpdateExpiredError';
      }
    }
    class TransientError extends Error {
      constructor() {
        super('temporary 503');
        this.name = 'TransientError';
      }
    }

    const byUuid = new Map<string, string>();
    const seenUuids: string[] = [];
    const patchedIds: string[] = [];
    let seq = 0;
    const post = vi.fn(async (uuid: string) => {
      seenUuids.push(uuid);
      let id = byUuid.get(uuid);
      if (!id) { id = `om_prev_${++seq}`; byUuid.set(uuid, id); }
      return id;
    });

    let nextPatchFailure: (() => unknown) | undefined;
    const patch = vi.fn(async (id: string) => {
      patchedIds.push(id);
      if (nextPatchFailure) {
        const err = nextPatchFailure();
        nextPatchFailure = undefined;
        throw err;
      }
    });

    // Even when a caller's predicate only checks a custom class (or omits it),
    // createPreviewCardUpsert still rolls over on MessageUpdateExpiredError and 230031.
    const callbacks = createPreviewCardUpsert(path, {
      post,
      patch,
      isTerminalPatchError: () => false,
    });
    const run = () => upsertPreviewCard(path, actions, callbacks.create, callbacks.patch, callbacks.options);

    expect(await run()).toBe('om_prev_1');
    expect(isPreviewCardUpdateExpiredError(new ExpiredError('om_prev_1'))).toBe(true);
    expect(isPreviewCardUpdateExpiredError({ response: { data: { code: LARK_CODE_MESSAGE_UPDATE_EXPIRED } } })).toBe(true);
    expect(isPreviewCardUpdateExpiredError(new TransientError())).toBe(false);

    // Transient error propagates and keeps om_prev_1 pinned.
    nextPatchFailure = () => new TransientError();
    await expect(run()).rejects.toBeInstanceOf(TransientError);
    expect(readPreviewCard(path)?.messageId).toBe('om_prev_1');
    expect(seq).toBe(1);

    // 1st expiry via MessageUpdateExpiredError -> posts om_prev_2 with fresh uuid.
    nextPatchFailure = () => new ExpiredError('om_prev_1');
    expect(await run()).toBe('om_prev_2');
    expect(readPreviewCard(path)?.messageId).toBe('om_prev_2');
    expect(seenUuids[1]).toBe(derivePreviewCardPostUuid(path, 'om_prev_1'));
    expect(seenUuids[1]).not.toBe(seenUuids[0]);

    // Subsequent update PATCHes om_prev_2 and routes buttons only for om_prev_2.
    expect(await run()).toBe('om_prev_2');
    expect(patchedIds.at(-1)).toBe('om_prev_2');
    const actionPayload = { key: 'android', kind: 'preview_rerun', target: 'android' };
    expect(resolvePreviewAction(path, 'om_prev_2', actionPayload)).toEqual(actions[0]);
    expect(resolvePreviewAction(path, 'om_prev_1', actionPayload)).toBeUndefined();

    // 2nd expiry via raw LarkApiError(230031) -> posts om_prev_3 with distinct uuid.
    nextPatchFailure = () => new LarkApiError('Failed to update message: expired (code: 230031)', LARK_CODE_MESSAGE_UPDATE_EXPIRED);
    expect(await run()).toBe('om_prev_3');
    expect(readPreviewCard(path)?.messageId).toBe('om_prev_3');
    expect(new Set(seenUuids).size).toBe(3);

    // Direct upsertPreviewCard without opts also defaults to rolling over on 230031.
    const directPath = previewCardPath(dir, 'app', 'session', 'expired-default-opts');
    let directSeq = 0;
    const directCreate = vi.fn(async () => `om_direct_${++directSeq}`);
    await upsertPreviewCard(directPath, actions, directCreate, vi.fn(async () => {}));
    const rolled = await upsertPreviewCard(
      directPath,
      actions,
      directCreate,
      vi.fn(async (id: string) => {
        if (id === 'om_direct_1') throw { response: { data: { code: LARK_CODE_MESSAGE_UPDATE_EXPIRED } } };
      }),
    );
    expect(rolled).toBe('om_direct_2');
    expect(directCreate).toHaveBeenLastCalledWith('om_direct_1');
    expect(readPreviewCard(directPath)?.messageId).toBe('om_direct_2');
  });

  it('reconciles an initial UUID replay when the first response was lost and content changed', async () => {
    const path = previewCardPath(dir, 'app', 'session', 'initial-reconcile');
    const byUuid = new Map<string, string>();
    const bodyByMessageId = new Map<string, string>();
    const postedUuids: string[] = [];
    let body = 'initial-v1';
    let loseFirstResponse = true;
    const post = vi.fn(async (uuid: string) => {
      postedUuids.push(uuid);
      const existing = byUuid.get(uuid);
      if (existing) return existing;
      const id = 'om_initial';
      byUuid.set(uuid, id);
      bodyByMessageId.set(id, body);
      if (loseFirstResponse) {
        loseFirstResponse = false;
        throw new Error('response lost after the initial card committed');
      }
      return id;
    });
    const patch = vi.fn(async (id: string) => { bodyByMessageId.set(id, body); });
    const callbacks = createPreviewCardUpsert(path, { post, patch });
    const run = () => upsertPreviewCard(path, actions, callbacks.create, callbacks.patch, callbacks.options);

    await expect(run()).rejects.toThrow('response lost');
    expect(readPreviewCard(path)).toBeUndefined();
    body = 'initial-v2';
    expect(await run()).toBe('om_initial');
    expect(bodyByMessageId.get('om_initial')).toBe('initial-v2');
    expect(byUuid.size).toBe(1);
    expect(postedUuids).toHaveLength(2);
    expect(postedUuids[1]).toBe(postedUuids[0]);
    expect(readPreviewCard(path)?.messageId).toBe('om_initial');
  });

  it.each(['MessageUpdateExpiredError', 'MessageWithdrawnError'])('reconciles a %s replacement UUID replay after a lost response', async (errorName) => {
    const path = previewCardPath(dir, 'app', 'session', `replacement-reconcile-${errorName}`);
    const byUuid = new Map<string, string>();
    const bodyByMessageId = new Map<string, string>();
    const postedUuids: string[] = [];
    let seq = 0;
    let body = 'replacement-v0';
    let oldCardIsTerminal = false;
    let loseNextCommittedResponse = false;
    const post = vi.fn(async (uuid: string) => {
      postedUuids.push(uuid);
      const existing = byUuid.get(uuid);
      if (existing) return existing;
      const id = `om_prev_${++seq}`;
      byUuid.set(uuid, id);
      bodyByMessageId.set(id, body);
      if (loseNextCommittedResponse) {
        loseNextCommittedResponse = false;
        throw new Error('response lost after the replacement committed');
      }
      return id;
    });
    const patch = vi.fn(async (id: string) => {
      if (oldCardIsTerminal && id === 'om_prev_1') {
        throw Object.assign(new Error(`dead card: ${errorName}`), { name: errorName });
      }
      bodyByMessageId.set(id, body);
    });
    const callbacks = createPreviewCardUpsert(path, { post, patch });
    const run = () => upsertPreviewCard(path, actions, callbacks.create, callbacks.patch, callbacks.options);

    expect(await run()).toBe('om_prev_1');
    body = 'replacement-v1';
    oldCardIsTerminal = true;
    loseNextCommittedResponse = true;
    await expect(run()).rejects.toThrow('response lost');
    expect(readPreviewCard(path)?.messageId).toBe('om_prev_1');

    body = 'replacement-v2';
    expect(await run()).toBe('om_prev_2');
    expect(bodyByMessageId.get('om_prev_2')).toBe('replacement-v2');
    expect(readPreviewCard(path)?.messageId).toBe('om_prev_2');
    expect(byUuid.size).toBe(2);
    expect(postedUuids.at(-1)).toBe(postedUuids.at(-2));
  });

  it('advances the replacement UUID when the new card is withdrawn during reconcile', async () => {
    const path = previewCardPath(dir, 'app', 'session', 'withdrawn-during-reconcile');
    const byUuid = new Map<string, string>();
    const postedUuids: string[] = [];
    const withdrawnIds = new Set<string>();
    let seq = 0;
    const post = vi.fn(async (uuid: string) => {
      postedUuids.push(uuid);
      const existing = byUuid.get(uuid);
      if (existing) return existing;
      const id = `om_live_${++seq}`;
      byUuid.set(uuid, id);
      return id;
    });
    const patch = vi.fn(async (id: string) => {
      if (withdrawnIds.has(id)) {
        throw Object.assign(new Error(`withdrawn ${id}`), { name: 'MessageWithdrawnError' });
      }
    });
    const callbacks = createPreviewCardUpsert(path, { post, patch });
    const run = () => upsertPreviewCard(path, actions, callbacks.create, callbacks.patch, callbacks.options);

    expect(await run()).toBe('om_live_1');
    withdrawnIds.add('om_live_1');
    withdrawnIds.add('om_live_2');
    await expect(run()).rejects.toThrow('withdrawn om_live_2');
    expect(readPreviewCard(path)?.messageId).toBe('om_live_2');

    expect(await run()).toBe('om_live_3');
    expect(readPreviewCard(path)?.messageId).toBe('om_live_3');
    expect(byUuid.size).toBe(3);
    expect(postedUuids.at(-1)).not.toBe(postedUuids.at(-2));
  });

  it('renders Markdown, ordered images in a panel and a declarative callback', () => {
    const opts = parsePreviewCardArgs(['--key', 'demo', '--title', '预览', '--images', 'img_a,img_b', '--actions', JSON.stringify(actions)]);
    const card = buildPreviewCard({ ...opts, body: '**Android** ready' }, 'session', opts.key);
    addPreviewImages(card, opts.images);
    const { body, header } = card;
    expect(header.title.content).toBe('预览');
    expect(body.elements).toMatchObject([
      { tag: 'markdown', content: '**Android** ready' },
      { tag: 'collapsible_panel', expanded: true, elements: [{ img_key: 'img_a' }, { img_key: 'img_b' }] },
      { tag: 'button', behaviors: [{ value: { session_id: 'session', card_key: 'demo', key: 'android', kind: 'preview_rerun' } }] },
    ]);
  });

  it('accepts exactly the four supported actions and rejects executable data', () => {
    for (const action of ['preview_rerun', 'preview_keep_lease', 'preview_release', 'preview_toggle_mock']) {
      expect(parsePreviewActions([{ ...actions[0], action }])[0].action).toBe(action);
    }
    for (const invalid of [{ action: 'exec' }, { target: 'x; touch /tmp/x' }, { id: '--shell' },
      { label: '$(id)' }, { target: ['android'] }, { command: 'pwd' }]) {
      expect(() => parsePreviewActions([{ ...actions[0], ...invalid }])).toThrow();
    }
  });

  it('runs cleanup only when configured with an executable, passing literal arguments', async () => {
    const executable = join(dir, 'cleanup');
    const out = join(dir, 'observed');
    writeFileSync(executable, '#!' + process.execPath + '\nrequire("node:fs").writeFileSync(' + JSON.stringify(out)
      + ', JSON.stringify(process.argv.slice(2)))', { mode: 0o700 });
    vi.stubEnv('BOTMUX_ON_SESSION_CLOSE_HOOK', '');
    notifySessionClose('session', 'closed');
    expect(existsSync(out)).toBe(false);
    vi.stubEnv('BOTMUX_ON_SESSION_CLOSE_HOOK', executable);
    notifySessionClose('session', 'suspended');
    await vi.waitFor(() => expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual(['session', 'suspended']));
    await expect(runPreviewHook('relative-hook', [])).rejects.toThrow('absolute');
  });
});
