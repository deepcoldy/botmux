import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useSkillsData, type SkillsData } from '../src/dashboard/web/skills/use-skills-data.js';

afterEach(() => vi.unstubAllGlobals());

it.each(['old success', 'old error'])('keeps the latest inventory when a refresh after a job overlaps %s', async old => {
  let settle!: (response: Response) => void;
  let reads = 0;
  vi.stubGlobal('fetch', (path: string) => {
    if (path === '/api/skills') {
      reads += 1;
      if (reads === 1) return new Promise<Response>(resolve => { settle = resolve; });
      return Promise.resolve(Response.json({ skills: [{ name: 'after-install' }] }));
    }
    return Promise.resolve(Response.json(path === '/api/bots' ? { bots: [] } : { packs: [] }));
  });
  let inventory!: SkillsData;
  function Page() {
    inventory = useSkillsData({ apiUnavailableText: 'unavailable' });
    return null;
  }
  let page!: TestRenderer.ReactTestRenderer;
  try {
    await act(async () => { page = TestRenderer.create(React.createElement(Page)); });
    await act(async () => { await inventory.refresh(); });
    await act(async () => {
      settle(old === 'old error' ? new Response('offline', { status: 503 }) : Response.json({ skills: [] }));
    });
    expect(inventory.skills.map(skill => skill.name)).toEqual(['after-install']);
    expect(inventory.loadError).toBeNull();
    expect(inventory.loading).toBe(false);
  } finally { act(() => page?.unmount()); }
});

// The symmetric interleaving: the OLD read's responses arrive first while the
// NEWEST read is still in flight. The stale read must neither commit its list
// nor clear `loading` (the finally generation guard), otherwise the page drops
// the loading state and re-enables refresh before the authoritative read lands.
it('keeps loading until the newest read settles when the old read answers first', async () => {
  let settleOld!: (response: Response) => void;
  let settleNew!: (response: Response) => void;
  let skillsReads = 0;
  vi.stubGlobal('fetch', (path: string) => {
    if (path === '/api/skills') {
      skillsReads += 1;
      if (skillsReads === 1) return new Promise<Response>(resolve => { settleOld = resolve; });
      return new Promise<Response>(resolve => { settleNew = resolve; });
    }
    return Promise.resolve(Response.json(path === '/api/bots' ? { bots: [] } : { packs: [] }));
  });
  let inventory!: SkillsData;
  function Page() {
    inventory = useSkillsData({ apiUnavailableText: 'unavailable' });
    return null;
  }
  let page!: TestRenderer.ReactTestRenderer;
  try {
    await act(async () => { page = TestRenderer.create(React.createElement(Page)); });
    // The mount effect started read #1 (old, held). Start read #2 (new) and
    // hold its skills response too; the call's synchronous prefix bumps the
    // generation before either held response settles.
    await act(async () => {
      void inventory.refresh();
      await Promise.resolve();
    });
    expect(inventory.loading).toBe(true);
    // Old read answers first with a valid but stale list.
    await act(async () => {
      settleOld(Response.json({ skills: [{ name: 'old-list' }] }));
    });
    expect(inventory.skills.map(skill => skill.name)).toEqual([]);
    expect(inventory.loadError).toBeNull();
    expect(inventory.loading).toBe(true);
    // Newest read settles with the authoritative list.
    await act(async () => {
      settleNew(Response.json({ skills: [{ name: 'newest-list' }] }));
    });
    expect(inventory.skills.map(skill => skill.name)).toEqual(['newest-list']);
    expect(inventory.loadError).toBeNull();
    expect(inventory.loading).toBe(false);
  } finally { act(() => page?.unmount()); }
});

describe('roster structure guards for malformed responses', () => {
  afterEach(() => vi.unstubAllGlobals());

  async function mountHook(fetchImpl: (path: string) => Promise<Response> | Response) {
    vi.stubGlobal('fetch', (path: string) => fetchImpl(path));
    let inventory!: SkillsData;
    function Page() {
      inventory = useSkillsData({ apiUnavailableText: 'unavailable' });
      return null;
    }
    let page!: TestRenderer.ReactTestRenderer;
    await act(async () => { page = TestRenderer.create(React.createElement(Page)); });
    // Let the mount-effect refresh (call #1) settle through its promise chain.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    return {
      get inventory() { return inventory; },
      unmount: () => act(() => page.unmount()),
    };
  }

  const json = (body: unknown) => Promise.resolve(Response.json(body));

  it('turns an HTTP error body with error: "" into a non-empty loadError', async () => {
    const h = await mountHook((path) => {
      if (path === '/api/skills') {
        return new Response(JSON.stringify({ error: '' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (path === '/api/bots') return json({ bots: [] });
      return json({ packs: [] });
    });
    try {
      expect(h.inventory.loading).toBe(false);
      expect(h.inventory.loadError).toBeTruthy();
      expect(h.inventory.loadError).not.toBe('');
    } finally { h.unmount(); }
  });

  it('rejects explicit nativeSkillGroups: null on refresh and keeps the previous groups', async () => {
    let skillsCalls = 0;
    const h = await mountHook((path) => {
      if (path === '/api/skills') {
        skillsCalls += 1;
        if (skillsCalls === 1) {
          return json({
            skills: [{ name: 'good-skill' }],
            nativeSkillGroups: [{ cliId: 'claude', rootDir: '/tmp/skills', skills: [{ name: 'native-one' }] }],
          });
        }
        return json({ skills: [], nativeSkillGroups: null });
      }
      if (path === '/api/bots') return json({ bots: [] });
      return json({ packs: [] });
    });
    try {
      expect(h.inventory.loadError).toBeNull();
      expect(h.inventory.nativeSkillGroups.map(group => group.cliId)).toEqual(['claude']);
      await act(async () => { await h.inventory.refresh(); });
      expect(h.inventory.loadError).toBeTruthy();
      expect(h.inventory.nativeSkillGroups).toHaveLength(1);
      expect(h.inventory.nativeSkillGroups[0]?.skills.map(skill => skill.name)).toEqual(['native-one']);
    } finally { h.unmount(); }
  });

  it.each([
    ['a string', 'corrupt'],
    ['an array', ['skill:known']],
  ])('rejects a bot skills policy as %s and keeps the last valid bots', async (_label, badPolicy) => {
    let botsCalls = 0;
    const h = await mountHook((path) => {
      if (path === '/api/skills') return json({ skills: [{ name: 'known' }] });
      if (path === '/api/bots') {
        botsCalls += 1;
        if (botsCalls === 1) {
          return json({ bots: [{ larkAppId: 'known-app', botName: 'Known', skills: { include: ['skill:known'] } }] });
        }
        return json({ bots: [{ larkAppId: 'known-app', botName: 'Known', skills: badPolicy }] });
      }
      return json({ packs: [] });
    });
    try {
      expect(h.inventory.loadError).toBeNull();
      expect(h.inventory.bots[0]?.skills).toEqual({ include: ['skill:known'] });
      await act(async () => { await h.inventory.refresh(); });
      expect(h.inventory.loadError).toBeTruthy();
      expect(h.inventory.bots).toHaveLength(1);
      expect(h.inventory.bots[0]?.skills).toEqual({ include: ['skill:known'] });
    } finally { h.unmount(); }
  });
});
