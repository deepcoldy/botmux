import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDispatchTaskTreeCards, DISPATCH_TASK_TREE_CARDS_FILE, isTaskTreeCardGone, TASK_TREE_CARD_REPOST_COOLDOWN_MS, TASK_TREE_CARD_VERIFY_MS, THREAD_ID_RETRY_MS } from '../src/services/dispatch-task-tree-card.js';
import { TASK_TREE_CARD_STALE_MS } from '../src/core/dispatch-task-tree.js';
import { MessageUpdateExpiredError, MessageWithdrawnError } from '../src/im/lark/client.js';
import { TopicSendError } from '../src/cli/topic-send-guard.js';

class Gone extends Error {}

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const ORCH = { sessionId: 'orch', larkAppId: 'cli_local', chatId: 'oc_chat', rootMessageId: 'om_orch', title: '主任务' };

function setup(registry: Record<string, unknown> = {
  om_a: { orchSessionId: 'orch', targetAppIds: ['cli_local'], targetChatId: 'oc_x', title: 'A', status: 'accepted', createdAt: '1' },
}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'task-tree-'));
  roots.push(dataDir);
  writeFileSync(join(dataDir, 'orchestrate-dispatch.json'), JSON.stringify(registry));
  const posts: string[] = [];
  let lookups = 0;
  let now = Date.parse('2026-11-03T00:00:00Z');
  const updates: string[] = [];
  const updatePayloads: string[] = [];
  let gone = new Set<string>();
  let n = 0;
  const deps = {
    dataDir,
    listSessions: () => [],
    localAppIds: () => new Set(['cli_local']),
    resolveThreadId: async (_app: string, root: string) => { lookups += 1; return root === 'om_a' ? 'omt_a' : null; },
    now: () => new Date(now),
    post: async () => { await new Promise(r => setTimeout(r, 5)); const id = `om_card_${++n}`; posts.push(id); return id; },
    update: async (_app: string, id: string, cardJson: string) => {
      if (gone.has(id)) throw new Gone();
      updates.push(id);
      updatePayloads.push(cardJson);
    },
    isMessageGone: (e: unknown) => e instanceof Gone,
    brand: () => 'feishu' as const,
    log: () => {},
  };
  return {
    dataDir, deps, posts, updates, updatePayloads, lookups: () => lookups,
    advance: (ms: number) => { now += ms; },
    nowIso: () => new Date(now).toISOString(),
    markGone: (id: string) => { gone = new Set([...gone, id]); },
    patchRegistry: (root: string, patch: Record<string, unknown>) => {
      registry[root] = { ...(registry[root] as Record<string, unknown>), ...patch };
      writeFileSync(join(dataDir, 'orchestrate-dispatch.json'), JSON.stringify(registry));
    },
  };
}

describe('task-tree card service', () => {
  it('posts once, then skips a patch when only the refresh clock changed', async () => {
    const s = setup();
    const cards = createDispatchTaskTreeCards(s.deps);
    const first = await cards.refresh(ORCH);
    s.advance(60_000);
    const second = await cards.refresh(ORCH);
    expect(first).toMatchObject({ posted: true, messageId: 'om_card_1' });
    expect(second).toMatchObject({ posted: false, messageId: 'om_card_1' });
    expect(s.posts).toEqual(['om_card_1']);
    expect(s.updates).toEqual([]);
  });

  it('two concurrent first refreshes post a single card', async () => {
    const s = setup();
    const cards = createDispatchTaskTreeCards(s.deps);
    await Promise.all([cards.refresh(ORCH), cards.refresh(ORCH), cards.refresh(ORCH)]);
    expect(s.posts).toHaveLength(1);
  });

  it('the card survives a daemon restart (state on disk)', async () => {
    const s = setup();
    await createDispatchTaskTreeCards(s.deps).refresh(ORCH);
    await createDispatchTaskTreeCards(s.deps).refresh(ORCH);
    expect(s.posts).toEqual(['om_card_1']);
  });

  it('reposts an unchanged card found withdrawn by a bounded validity check, then resumes normal patches', async () => {
    const s = setup();
    const cards = createDispatchTaskTreeCards(s.deps);
    await cards.refresh(ORCH);
    s.markGone('om_card_1');
    s.advance(TASK_TREE_CARD_VERIFY_MS);
    expect(await cards.refresh(ORCH)).toMatchObject({ posted: true, messageId: 'om_card_2' });
    s.patchRegistry('om_a', { lastReport: { status: 'in_progress', line: '新的进展', at: s.nowIso() } });
    await cards.refresh(ORCH);
    expect(s.updates).toEqual(['om_card_2']);
  });

  it('does not post for a session with no dispatches, nor when posting is not allowed', async () => {
    const empty = setup({});
    expect(await createDispatchTaskTreeCards(empty.deps).refresh(ORCH)).toMatchObject({ posted: false });
    const s = setup();
    expect(await createDispatchTaskTreeCards(s.deps).refresh(ORCH, { allowPost: false })).toMatchObject({ posted: false });
    expect([...empty.posts, ...s.posts]).toEqual([]);
  });

  it('reposts an unchanged terminal card after 14 days with allowPost:false and persists cooldown across restart', async () => {
    const s = setup({
      om_a: {
        orchSessionId: 'orch', targetAppIds: ['cli_local'], targetChatId: 'oc_x', title: 'A',
        status: 'accepted', createdAt: '1',
        lastReport: { status: 'completed', line: '已经完成', at: '2026-11-03T00:00:00.000Z' },
      },
    });
    let cards = createDispatchTaskTreeCards(s.deps);
    await cards.refresh(ORCH);
    s.advance(14 * 24 * 60 * 60_000);
    s.markGone('om_card_1');
    // No report, timestamp or status changes: a terminal tree must still recover.
    expect(await cards.refresh(ORCH, { allowPost: false }))
      .toMatchObject({ posted: true, messageId: 'om_card_2' });

    s.markGone('om_card_2');
    s.patchRegistry('om_a', { lastReport: { status: 'completed', line: '补充结论', at: s.nowIso() } });
    cards = createDispatchTaskTreeCards(s.deps); // simulated daemon restart
    expect(await cards.refresh(ORCH, { allowPost: false })).toMatchObject({ posted: false });
    expect(s.posts).toEqual(['om_card_1', 'om_card_2']);

    s.advance(TASK_TREE_CARD_REPOST_COOLDOWN_MS);
    s.patchRegistry('om_a', { lastReport: { status: 'completed', line: '冷却结束', at: s.nowIso() } });
    expect(await cards.refresh(ORCH, { allowPost: false }))
      .toMatchObject({ posted: true, messageId: 'om_card_3' });
    expect(s.posts).toEqual(['om_card_1', 'om_card_2', 'om_card_3']);
  });

  it('does not let equal-value requirement objects reset the bounded verify clock', async () => {
    // Review P2 regression: the IPC/CLI layer rebuilds the requirement object
    // on every `botmux dispatch tree --task-id/--task-url` call. An identity
    // comparison treated equal values as a change, bumped the record render
    // clock on a refresh that rendered nothing, and postponed the 10-minute
    // liveness PATCH forever — a withdrawn card was never rediscovered.
    const s = setup();
    const cards = createDispatchTaskTreeCards(s.deps);
    const requirement = () => ({ id: 'R-1', url: 'https://example.com/r' }); // fresh identity, equal values
    await cards.refresh(ORCH, { requirement: requirement() });
    expect(s.posts).toEqual(['om_card_1']);
    s.markGone('om_card_1');

    // One equal-requirement refresh per minute; tree content/digest stays fixed.
    for (let minute = 1; minute <= 9; minute += 1) {
      s.advance(60_000);
      await cards.refresh(ORCH, { requirement: requirement() });
    }
    // Before the 10-minute render clock elapses, no verify PATCH or repost.
    expect(s.posts).toEqual(['om_card_1']);
    expect(s.updates).toEqual([]);

    // At t0+10m the bounded verify (measured from the last REAL render) fires,
    // hits the gone card, and reposts exactly once.
    s.advance(60_000);
    await cards.refresh(ORCH, { requirement: requirement() });
    expect(s.posts).toEqual(['om_card_1', 'om_card_2']);

    // Further equal refreshes must not reset the new render clock or repost again.
    for (let minute = 11; minute <= 12; minute += 1) {
      s.advance(60_000);
      await cards.refresh(ORCH, { requirement: requirement() });
    }
    expect(s.posts).toEqual(['om_card_1', 'om_card_2']);
  });

  it('persists the content digest across service instances and patches only changed content', async () => {
    const s = setup();
    await createDispatchTaskTreeCards(s.deps).refresh(ORCH);
    const recordPath = join(s.dataDir, DISPATCH_TASK_TREE_CARDS_FILE);
    const firstRecord = JSON.parse(readFileSync(recordPath, 'utf8')).orch as { lastDigest?: string };
    expect(firstRecord.lastDigest).toMatch(/^[a-f0-9]{64}$/);

    s.advance(60_000);
    const cards = createDispatchTaskTreeCards(s.deps);
    await cards.refresh(ORCH);
    expect(s.updates).toEqual([]);

    s.patchRegistry('om_a', { lastReport: { status: 'blocked', line: '需要确认', at: s.nowIso() } });
    await cards.refresh(ORCH);
    await cards.refresh(ORCH);
    expect(s.updates).toEqual(['om_card_1']);
    const secondRecord = JSON.parse(readFileSync(recordPath, 'utf8')).orch as { lastDigest?: string };
    expect(secondRecord.lastDigest).not.toBe(firstRecord.lastDigest);
  });

  it('publishes the stale footer at its transition even when a periodic check is not due', async () => {
    const initialIso = '2026-11-03T00:00:00.000Z';
    const s = setup({
      om_a: {
        orchSessionId: 'orch', targetAppIds: ['cli_local'], targetChatId: 'oc_x', title: 'A',
        status: 'dispatched', createdAt: '1', updatedAt: initialIso,
      },
    });
    const cards = createDispatchTaskTreeCards(s.deps);
    await cards.refresh(ORCH);

    // A routine validity check shortly before the threshold updates the record.
    // The next refresh is therefore NOT due for a periodic check.
    s.advance(TASK_TREE_CARD_STALE_MS - 60_000);
    await cards.refresh(ORCH);
    expect(s.updates).toEqual(['om_card_1']);
    expect(s.updatePayloads[0]).not.toContain('久未更新');

    s.advance(120_000);
    await cards.refresh(ORCH);
    expect(s.updates).toEqual(['om_card_1', 'om_card_1']);
    expect(s.updatePayloads[1]).toContain('久未更新');
    await cards.refresh(ORCH);
    expect(s.updates).toHaveLength(2);
  });

  it('keeps the requirement for later refreshes', async () => {
    const s = setup();
    const cards = createDispatchTaskTreeCards(s.deps);
    await cards.refresh(ORCH, { requirement: { id: 'REQ-9', url: 'https://example.com/9' } });
    const later = await cards.refresh(ORCH);
    expect(later.tree.requirement).toEqual({ id: 'REQ-9', url: 'https://example.com/9' });
    expect(later.tree.nodes[0]!.threadId).toBe('omt_a');
  });

  it('a failing update that is not "gone" surfaces and does not repost', async () => {
    const s = setup();
    const cards = createDispatchTaskTreeCards({ ...s.deps, update: async () => { throw new Error('rate limited'); } });
    await cards.refresh(ORCH);
    s.patchRegistry('om_a', { lastReport: { status: 'in_progress', line: '需要更新', at: s.nowIso() } });
    await expect(cards.refresh(ORCH)).rejects.toThrow('rate limited');
    expect(s.posts).toHaveLength(1);
  });

  it('an unreadable card store blocks posting instead of posting a new card every time', async () => {
    const s = setup();
    writeFileSync(join(s.dataDir, DISPATCH_TASK_TREE_CARDS_FILE), '{not json');
    const cards = createDispatchTaskTreeCards(s.deps);
    for (let i = 0; i < 3; i += 1) await expect(cards.refresh(ORCH)).rejects.toThrow();
    expect(s.posts).toEqual([]);
  });

  it('does not look up an unresolvable thread again until the retry window passes', async () => {
    const s = setup({
      om_a: { orchSessionId: 'orch', targetAppIds: ['cli_local'], title: 'A', status: 'accepted', createdAt: '1' },
      om_b: { orchSessionId: 'orch', targetAppIds: ['cli_local'], title: 'B', status: 'accepted', createdAt: '2' },
      om_f: { orchSessionId: 'orch', targetAppIds: ['cli_local'], title: 'F', status: 'failed', transportState: 'failed', createdAt: '3' },
    });
    const cards = createDispatchTaskTreeCards(s.deps);
    await cards.refresh(ORCH);
    expect(s.lookups()).toBe(2);
    await cards.refresh(ORCH);
    expect(s.lookups()).toBe(2);
    s.advance(THREAD_ID_RETRY_MS);
    await cards.refresh(ORCH);
    expect(s.lookups()).toBe(3);
  });

  it('retries saving a just-posted card id once instead of posting again next time', async () => {
    const s = setup();
    const real = await import('../src/core/dispatch-registry.js');
    let failures = 1;
    const cards = createDispatchTaskTreeCards({ ...s.deps });
    const spy = vi.spyOn(real, 'updateDispatchRegistry');
    spy.mockImplementationOnce(async () => { failures -= 1; throw new Error('lock timeout'); });
    await cards.refresh(ORCH);
    spy.mockRestore();
    await cards.refresh(ORCH);
    expect(failures).toBe(0);
    expect(s.posts).toEqual(['om_card_1']);
  });

  it('narrows the session lookup to this orchestrator\'s own dispatch roots', async () => {
    const s = setup({
      om_a: { orchSessionId: 'orch', targetAppIds: ['cli_local'], title: 'A', status: 'accepted', createdAt: '1' },
      om_other: { orchSessionId: 'someone-else', targetAppIds: ['cli_local'], title: 'B', status: 'accepted', createdAt: '2' },
    });
    const queried: string[] = [];
    const cards = createDispatchTaskTreeCards({
      ...s.deps,
      listSessions: (roots: ReadonlySet<string>) => { queried.push(...roots); return []; },
    });
    await cards.refresh(ORCH);
    expect(queried).toEqual(['om_a']);
  });

  it('reads a getter dataDir lazily on refresh, not at construction', async () => {
    const s = setup();
    let dataDir: string | undefined;
    const cards = createDispatchTaskTreeCards({ ...s.deps, dataDir: () => {
      if (!dataDir) throw new Error('data dir bound later');
      return dataDir;
    } });
    dataDir = s.dataDir;
    expect(await cards.refresh(ORCH)).toMatchObject({ posted: true, messageId: 'om_card_1' });
  });

  it('treats withdrawn, expired and stop-policy-blocked cards as gone; other errors as transient', () => {
    expect(isTaskTreeCardGone(new MessageWithdrawnError('om_x'))).toBe(true);
    expect(isTaskTreeCardGone(new MessageUpdateExpiredError('om_x'))).toBe(true);
    expect(isTaskTreeCardGone(new TopicSendError('TOPIC_SEND_BLOCKED', 'x'))).toBe(true);
    expect(isTaskTreeCardGone(new TopicSendError('TOPIC_SEND_CHECK_FAILED', 'x'))).toBe(false);
    expect(isTaskTreeCardGone(new Error('rate limited'))).toBe(false);
  });

  it('read builds the same tree without posting, updating or writing card state', async () => {
    const s = setup();
    const cards = createDispatchTaskTreeCards(s.deps);
    const read = await cards.read(ORCH);
    expect(read.tree.nodes[0]).toMatchObject({ dispatchRoot: 'om_a', state: 'running', threadId: 'omt_a' });
    expect(read.text).toContain('om_a');
    expect(s.posts).toEqual([]);
    expect(s.updates).toEqual([]);
    expect(existsSync(join(s.dataDir, DISPATCH_TASK_TREE_CARDS_FILE))).toBe(false);
    // The read-only view leaves the normal refresh path intact.
    expect(await cards.refresh(ORCH)).toMatchObject({ posted: true, messageId: 'om_card_1' });
  });

  it('read tolerates an unreadable card store and keeps a stored requirement', async () => {
    const s = setup();
    writeFileSync(join(s.dataDir, DISPATCH_TASK_TREE_CARDS_FILE), '{not json');
    const read = await createDispatchTaskTreeCards(s.deps).read(ORCH);
    expect(read.tree.nodes).toHaveLength(1);

    const withRequirement = setup();
    writeFileSync(join(withRequirement.dataDir, DISPATCH_TASK_TREE_CARDS_FILE), JSON.stringify({
      orch: { requirement: { id: 'REQ-7', url: 'https://example.com/7' } },
    }));
    const required = await createDispatchTaskTreeCards(withRequirement.deps).read(ORCH);
    expect(required.tree.requirement).toEqual({ id: 'REQ-7', url: 'https://example.com/7' });
    expect(withRequirement.posts).toEqual([]);
  });
});
