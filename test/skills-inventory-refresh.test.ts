import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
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
