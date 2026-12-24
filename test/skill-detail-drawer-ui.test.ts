import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SkillsPage } from '../src/dashboard/web/skills-page.js';
import { renderSkillMarkdownHtml, splitSkillMarkdown } from '../src/dashboard/web/skills/skill-markdown.js';
import type { SkillRow } from '../src/dashboard/web/skills/types.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function jsonRes(status: number, body: any) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

async function flush() {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
}

describe('skill markdown renderer', () => {
  it('separates YAML frontmatter from the body and renders GFM headings, tables, and code blocks', () => {
    const raw = [
      '---',
      'name: deploy-api',
      'description: Ship backend builds',
      'version: 2.1.0',
      'tags: [release, ops]',
      '---',
      '',
      '# Deploy Guide',
      '',
      '| Step | Action |',
      '| --- | --- |',
      '| 1 | Run `bun test` |',
      '',
      '```bash',
      'bun run build',
      '```',
    ].join('\n');

    const split = splitSkillMarkdown(raw);
    expect(split.hasFrontmatter).toBe(true);
    expect(split.frontmatter).toEqual({
      name: 'deploy-api',
      description: 'Ship backend builds',
      version: '2.1.0',
      tags: ['release', 'ops'],
    });
    expect(split.body.startsWith('# Deploy Guide')).toBe(true);

    const html = renderSkillMarkdownHtml(split.body);
    expect(html).toContain('<h1>Deploy Guide</h1>');
    expect(html).toContain('<table>');
    expect(html).toContain('<code>bun test</code>');
    expect(html).toContain('<pre><code class="language-bash">bun run build');
  });

  it('blocks raw HTML, unsafe link schemes, and auto-loading image tags', () => {
    const html = renderSkillMarkdownHtml([
      '<script>alert(1)</script>',
      '[evil](javascript:alert(1))',
      '[docs](https://example.com/docs)',
      '![tracking](https://tracker.example/pixel.png)',
    ].join('\n\n'));

    expect(html).not.toContain('<script>');
    expect(html).not.toContain('href="javascript:');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('href="https://example.com/docs"');
    expect(html).toContain('rel="noopener noreferrer nofollow"');
    expect(html).toContain('skills-md-img-placeholder');
  });
});

describe('skills detail side drawer UI', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function setupPage(opts: {
    skills?: SkillRow[];
    contentDoc?: Record<string, any>;
    putHandler?: (body: any) => ReturnType<typeof jsonRes>;
  } = {}) {
    const skills: SkillRow[] = opts.skills ?? [
      {
        name: 'deploy-api',
        displayName: 'Deploy API',
        description: 'Initial description',
        tags: ['release'],
        source: { type: 'github', owner: 'acme', repo: 'skills', path: 'deploy-api' },
      },
    ];
    let currentDoc = {
      ok: true,
      skill: skills[0],
      entrypoint: 'SKILL.md',
      content: '---\nname: deploy-api\ndisplayName: Deploy API\ndescription: Initial description\ntags: [release]\n---\n\n# Deploy API\n\nFollow the checklist.\n',
      revision: 'rev-1',
      sizeBytes: 120,
      updatedAt: '2026-12-24T00:00:00.000Z',
      editable: true,
      sourceType: 'github',
      overwriteWarning: 'remote',
      ...opts.contentDoc,
    };
    const putCalls: any[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u === '/api/skills/deploy-api/content' && (!init?.method || init.method === 'GET')) {
        return jsonRes(200, currentDoc);
      }
      if (u === '/api/skills/deploy-api/content' && init?.method === 'PUT') {
        const parsed = JSON.parse(String(init.body ?? '{}'));
        putCalls.push(parsed);
        if (opts.putHandler) return opts.putHandler(parsed);
        currentDoc = {
          ...currentDoc,
          content: parsed.content,
          revision: 'rev-2',
          skill: {
            ...currentDoc.skill,
            description: 'Updated via drawer',
          },
        };
        return jsonRes(200, currentDoc);
      }
      if (u === '/api/skills') {
        return jsonRes(200, { skills, nativeSkillGroups: [], trustProjectSkills: 'off', delivery: 'auto' });
      }
      if (u === '/api/bots') return jsonRes(200, { bots: [] });
      if (u === '/api/skill-packs') return jsonRes(200, { packs: [] });
      return jsonRes(404, { error: 'not_found' });
    });
    vi.stubGlobal('fetch', fetchMock);
    return { fetchMock, putCalls };
  }

  it('opens the side drawer on click, renders Markdown preview, edits, previews live draft, and saves with metadata sync', async () => {
    const { putCalls } = setupPage();
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(React.createElement(SkillsPage)); });
    await flush();

    const root = renderer.root;
    // Open drawer via the card's View button.
    await act(async () => {
      root.findByProps({ 'data-action': 'inspect-skill' }).props.onClick({ stopPropagation: () => {} });
    });
    await flush();

    const drawer = root.findByProps({ 'data-skill-detail-drawer': true });
    expect(drawer.props.open).toBe(true);
    expect(root.findAllByProps({ 'data-skill-frontmatter': true })).toHaveLength(1);
    const mdNode = root.findByProps({ 'data-skill-markdown-html': true });
    expect(mdNode.props.dangerouslySetInnerHTML.__html).toContain('<h1>Deploy API</h1>');
    expect(mdNode.props.dangerouslySetInnerHTML.__html).toContain('Follow the checklist.');

    // Switch to Edit mode and inspect source overwrite notice.
    await act(async () => {
      root.findByProps({ 'data-action': 'skill-drawer-mode-edit' }).props.onClick();
    });
    expect(root.findAllByProps({ 'data-skill-overwrite-note': true })).toHaveLength(1);

    const nextContent = '---\nname: deploy-api\ndisplayName: Deploy API\ndescription: Updated via drawer\n---\n\n## Updated Heading\n\nNew instructions.\n';
    await act(async () => {
      root.findByProps({ 'data-skill-content-input': true }).props.onChange({ currentTarget: { value: nextContent } });
    });
    expect(root.findAllByProps({ 'data-skill-dirty': true })).toHaveLength(1);

    // Switching back to Preview renders the live unsaved draft.
    await act(async () => {
      root.findByProps({ 'data-action': 'skill-drawer-mode-preview' }).props.onClick();
    });
    expect(root.findByProps({ 'data-skill-markdown-html': true }).props.dangerouslySetInnerHTML.__html)
      .toContain('<h2>Updated Heading</h2>');

    // Attempting to close while dirty triggers inline discard confirmation instead of closing.
    await act(async () => {
      root.findByProps({ 'data-action': 'close-skill-drawer' }).props.onClick();
    });
    expect(root.findAllByProps({ 'data-skill-discard-confirm': true })).toHaveLength(1);
    expect(root.findByProps({ 'data-skill-detail-drawer': true }).props.open).toBe(true);
    await act(async () => {
      root.findByProps({ 'data-action': 'skill-drawer-keep-editing' }).props.onClick();
    });
    expect(root.findAllByProps({ 'data-skill-discard-confirm': true })).toHaveLength(0);

    // Save sends expectedRevision and syncs the updated description back to the library card.
    await act(async () => {
      await root.findByProps({ 'data-action': 'skill-drawer-save' }).props.onClick();
    });
    await flush();

    expect(putCalls).toEqual([{ content: nextContent, expectedRevision: 'rev-1' }]);
    expect(root.findAllByProps({ 'data-skill-dirty': true })).toHaveLength(0);
    const card = root.findByProps({ 'data-skill': 'deploy-api' });
    expect(JSON.stringify(card.findByType('p').props.children)).toContain('Updated via drawer');
  });

  it('surfaces 409 conflict and lets the user reload the latest server version', async () => {
    setupPage({
      putHandler: () => jsonRes(409, {
        ok: false,
        error: 'skill_content_conflict',
        currentRevision: 'rev-disk-9',
        content: '---\nname: deploy-api\n---\n\n# External Disk Change\n',
        skill: { name: 'deploy-api', displayName: 'Deploy API', description: 'From disk' },
      }),
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(React.createElement(SkillsPage)); });
    await flush();
    const root = renderer.root;

    await act(async () => {
      root.findByProps({ 'data-skill': 'deploy-api' }).props.onClick();
    });
    await flush();
    await act(async () => {
      root.findByProps({ 'data-action': 'skill-drawer-start-edit' }).props.onClick();
    });
    await act(async () => {
      root.findByProps({ 'data-skill-content-input': true }).props.onChange({
        currentTarget: { value: '---\nname: deploy-api\n---\n\n# Stale edit\n' },
      });
    });
    await act(async () => {
      await root.findByProps({ 'data-action': 'skill-drawer-save' }).props.onClick();
    });
    await flush();

    expect(root.findAllByProps({ 'data-skill-save-error': true })).toHaveLength(1);
    await act(async () => {
      root.findByProps({ 'data-action': 'skill-drawer-reload-latest' }).props.onClick();
    });

    expect(root.findAllByProps({ 'data-skill-save-error': true })).toHaveLength(0);
    expect(root.findByProps({ 'data-skill-content-input': true }).props.value).toContain('# External Disk Change');
  });

  it('confirms before reloading a dirty draft, keeps it on cancel, and reloads on confirm', async () => {
    setupPage();
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(React.createElement(SkillsPage)); });
    await flush();
    const root = renderer.root;

    await act(async () => {
      root.findByProps({ 'data-action': 'inspect-skill' }).props.onClick({ stopPropagation: () => {} });
    });
    await flush();
    await act(async () => { root.findByProps({ 'data-action': 'skill-drawer-mode-edit' }).props.onClick(); });
    await act(async () => {
      root.findByProps({ 'data-skill-content-input': true }).props.onChange({
        currentTarget: { value: '# UNSAVED DRAFT MARKER' },
      });
    });
    expect(root.findAllByProps({ 'data-skill-dirty': true })).toHaveLength(1);

    // Reload with unsaved edits must ask first and must not touch the draft.
    await act(async () => {
      root.findByProps({ 'data-action': 'skill-drawer-reload' }).props.onClick();
    });
    await flush();
    const discardBanner = root.findAllByProps({ 'data-skill-discard-confirm': true });
    expect(discardBanner).toHaveLength(1);
    expect(discardBanner[0]!.props['data-skill-discard-intent']).toBe('reload');
    expect(root.findByProps({ 'data-skill-content-input': true }).props.value)
      .toContain('UNSAVED DRAFT MARKER');

    // Cancelling keeps editing.
    await act(async () => {
      root.findByProps({ 'data-action': 'skill-drawer-keep-editing' }).props.onClick();
    });
    expect(root.findAllByProps({ 'data-skill-discard-confirm': true })).toHaveLength(0);
    expect(root.findByProps({ 'data-skill-content-input': true }).props.value)
      .toContain('UNSAVED DRAFT MARKER');

    // Confirming the reload re-fetches and restores server content.
    await act(async () => {
      root.findByProps({ 'data-action': 'skill-drawer-reload' }).props.onClick();
    });
    await flush();
    await act(async () => {
      root.findByProps({ 'data-action': 'skill-drawer-confirm-discard' }).props.onClick();
    });
    await flush();
    await flush();
    const textarea = root.findByProps({ 'data-skill-content-input': true });
    expect(textarea.props.value).not.toContain('UNSAVED DRAFT MARKER');
    expect(textarea.props.value).toContain('Follow the checklist.');
  });

  it('rejects save while a reload GET is in flight so a late GET cannot overwrite the editor state', async () => {
    const skill = {
      name: 'deploy-api',
      displayName: 'Deploy API',
      description: 'd',
      tags: ['release'],
      source: { type: 'github', owner: 'acme', repo: 's', path: 'p' },
    };
    const revOne = '---\nname: deploy-api\n---\n\n# Server Rev One\n';
    let contentGets = 0;
    let resolveReloadGet: (response: any) => void = () => {};
    const reloadGate = new Promise<any>(resolve => { resolveReloadGet = resolve; });
    const putBodies: any[] = [];
    const doc = (content: string, revision: string) => jsonRes(200, {
      ok: true, skill, entrypoint: 'SKILL.md', content, revision,
      sizeBytes: content.length, updatedAt: '2026-12-20T00:00:00.000Z',
      editable: true, sourceType: 'github', overwriteWarning: 'remote',
    });
    const fetchMock = vi.fn(async (url: any, init?: any) => {
      const u = String(url);
      if (u === '/api/skills') return jsonRes(200, { skills: [skill], nativeSkillGroups: [], trustProjectSkills: 'off', delivery: 'auto' });
      if (u === '/api/bots') return jsonRes(200, { bots: [] });
      if (u === '/api/skill-packs') return jsonRes(200, { packs: [] });
      if (u === '/api/skills/deploy-api/content') {
        if (init?.method === 'PUT') {
          putBodies.push(JSON.parse(String(init.body)));
          return doc(revOne, 'rev-put');
        }
        contentGets += 1;
        if (contentGets === 1) return doc(revOne, 'rev-1');
        return reloadGate;
      }
      return jsonRes(404, { error: 'not_found' });
    });
    vi.stubGlobal('fetch', fetchMock);

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(React.createElement(SkillsPage)); });
    await flush();
    const root = renderer.root;

    await act(async () => {
      root.findByProps({ 'data-action': 'inspect-skill' }).props.onClick({ stopPropagation: () => {} });
    });
    await flush();
    expect(root.findByProps({ 'data-skill-markdown-html': true }).props.dangerouslySetInnerHTML.__html)
      .toContain('Server Rev One');

    await act(async () => { root.findByProps({ 'data-action': 'skill-drawer-mode-edit' }).props.onClick(); });
    await act(async () => {
      root.findByProps({ 'data-skill-content-input': true }).props.onChange({
        currentTarget: { value: '# Unsaved Rev Two' },
      });
    });

    // Confirm reload; the second GET is held pending.
    await act(async () => { root.findByProps({ 'data-action': 'skill-drawer-reload' }).props.onClick(); });
    await flush();
    await act(async () => {
      root.findByProps({ 'data-action': 'skill-drawer-confirm-discard' }).props.onClick();
    });
    await flush();
    await flush();

    const saveButton = root.findByProps({ 'data-action': 'skill-drawer-save' });
    expect(saveButton.props.disabled).toBe(true);

    // A direct handler invocation (e.g. a probe bypassing the disabled attr)
    // must still be rejected at the entry guard while a load is in flight.
    await act(async () => { await saveButton.props.onClick(); });
    await flush();
    expect(putBodies).toHaveLength(0);

    // Release the late GET; it must settle to the reloaded server content.
    await act(async () => { resolveReloadGet(doc(revOne, 'rev-1')); });
    await flush();
    await flush();
    const textarea = root.findByProps({ 'data-skill-content-input': true });
    expect(textarea.props.value).toContain('Server Rev One');
    expect(textarea.props.value).not.toContain('Unsaved Rev Two');
    expect(putBodies).toHaveLength(0);
  });

  it('disables edit mode for read-only skills', async () => {
    setupPage({
      contentDoc: {
        editable: false,
        readOnlyReason: 'file_not_writable',
        overwriteWarning: null,
      },
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(React.createElement(SkillsPage)); });
    await flush();
    const root = renderer.root;

    await act(async () => {
      root.findByProps({ 'data-action': 'inspect-skill' }).props.onClick({ stopPropagation: () => {} });
    });
    await flush();

    expect(root.findAllByProps({ 'data-skill-readonly': true })).toHaveLength(1);
    expect(root.findByProps({ 'data-action': 'skill-drawer-mode-edit' }).props.disabled).toBe(true);
    expect(root.findAllByProps({ 'data-action': 'skill-drawer-start-edit' })).toHaveLength(0);
  });

  it('displays skill_name_immutable error when frontmatter name is altered and allows discard-and-close', async () => {
    setupPage({
      putHandler: () => jsonRes(400, {
        ok: false,
        error: 'skill_name_immutable',
        expectedName: 'deploy-api',
        actualName: 'renamed-api',
      }),
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(React.createElement(SkillsPage)); });
    await flush();
    const root = renderer.root;

    await act(async () => {
      root.findByProps({ 'data-action': 'inspect-skill' }).props.onClick({ stopPropagation: () => {} });
    });
    await flush();
    await act(async () => {
      root.findByProps({ 'data-action': 'skill-drawer-mode-edit' }).props.onClick();
    });
    await act(async () => {
      root.findByProps({ 'data-skill-content-input': true }).props.onChange({
        currentTarget: { value: '---\nname: renamed-api\n---\n\n# Renamed\n' },
      });
    });
    await act(async () => {
      await root.findByProps({ 'data-action': 'skill-drawer-save' }).props.onClick();
    });
    await flush();

    const errBanner = root.findByProps({ 'data-skill-save-error': true });
    const errText = errBanner.findByType('span').children.join('');
    expect(errText).toContain('deploy-api');
    expect(errText).toContain('renamed-api');

    // Confirming discard closes the drawer cleanly.
    await act(async () => {
      root.findByProps({ 'data-action': 'close-skill-drawer' }).props.onClick();
    });
    await act(async () => {
      root.findByProps({ 'data-action': 'skill-drawer-confirm-discard' }).props.onClick();
    });
    expect(root.findByProps({ 'data-skill-detail-drawer': true }).props.open).toBe(false);
  });
});
