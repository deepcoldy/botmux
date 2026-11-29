import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addPreviewImages, buildPreviewCard, parsePreviewActions, parsePreviewCardArgs } from '../src/features/preview-card/card.js';
import { notifySessionClose, runPreviewHook } from '../src/features/preview-card/lifecycle-hook.js';
import { previewCardPath, resolvePreviewAction, upsertPreviewCard } from '../src/features/preview-card/store.js';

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
    expect(patch).toHaveBeenCalledExactlyOnceWith('om_card');
    const value = { key: 'android', kind: 'preview_rerun', target: 'android' };
    expect(resolvePreviewAction(path, 'om_card', value)).toEqual(actions[0]);
    expect(resolvePreviewAction(path, 'om_other', value)).toBeUndefined();
    expect(resolvePreviewAction(path, 'om_card', { ...value, command: 'run' })).toBeUndefined();
    expect(resolvePreviewAction(path, 'om_card', { ...value, target: 'ios' })).toBeUndefined();
    await upsertPreviewCard(path, [], create, patch);
    expect(resolvePreviewAction(path, 'om_card', value)).toBeUndefined();
    expect(previewCardPath(dir, 'app', 'other', 'preview:a/b')).not.toBe(path);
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
