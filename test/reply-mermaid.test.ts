import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderReplyMermaid } from '../src/im/lark/reply-mermaid.js';
import { buildCanonicalFinalReplyCard, buildContextualReplyCard, buildImageCardElements, omitReplyCardImages } from '../src/im/lark/md-card.js';

const diagram = '~~~mermaid\nflowchart LR\nA --> B\n~~~';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=', 'base64');
let dataDir: string;
function fixture() {
  const render = vi.fn(async (_source: string, _signal: AbortSignal) => png);
  const upload = vi.fn(async (_png: Buffer, _signal: AbortSignal) => 'img_v3_example');
  return { appId: 'app_a', dataDir, owns: () => true, render, upload };
}

describe.skipIf(process.platform !== 'linux')('Mermaid in a final Lark reply', () => {
  beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), 'mermaid-test-')); });
  afterEach(() => { rmSync(dataDir, { recursive: true, force: true }); vi.restoreAllMocks(); });

  it('sizes only generated diagrams, reusing the PNG for new widths and the original layout for zero', async () => {
    const io = fixture();
    for (const width of [undefined, 278, 580, 0]) {
      const mermaidWidths = new Map<string, number>();
      const markdown = await renderReplyMermaid(['before', diagram, 'after', '![Mermaid](img_v3_other)',
        '![](img_v3_example)', diagram].join('\n\n'), {
        ...io, mermaidWidths, settings: { replyCardMermaidMaxWidth: width },
      });
      const card = buildCanonicalFinalReplyCard({ markdown, mermaidWidths });
      const elements = JSON.parse(card).body.elements;
      const images = elements.filter((e: any) => e.tag === 'column_set');
      expect(card).not.toContain('custom_width');
      if (width === 0) {
        expect(card).toBe(buildCanonicalFinalReplyCard({ markdown }));
        expect(images).toHaveLength(0);
        expect(markdown.match(/!\[\]\(img_v3_example\)/g)).toHaveLength(3);
        continue;
      }
      expect(images).toHaveLength(2);
      for (const image of images) {
        expect(image).toMatchObject({ flex_mode: 'none', horizontal_align: 'center',
          columns: [{ tag: 'column', width: `${width ?? 360}px`,
            elements: [{ tag: 'markdown', content: '![](img_v3_example)' }] }] });
      }
      expect(elements[0].content).toContain('before');
      expect(elements[1]).toEqual(images[0]);
      expect(elements[2].content).toContain('after');
      expect(elements[2].content).toContain('![Mermaid](img_v3_other)');
      expect(elements[2].content).toContain('![](img_v3_example)');
      expect(new Set(images.map((e: any) => e.element_id)).size).toBe(2);
      expect(omitReplyCardImages(card)).not.toContain('![](img_v3_example)');
    }
    expect(io.render).toHaveBeenCalledTimes(1);
    expect(io.upload).toHaveBeenCalledTimes(1);
  });

  it('retains a recipient prefix, mixed image layout, and literal fenced examples', async () => {
    const mermaidWidths = new Map<string, number>();
    const image = await renderReplyMermaid(diagram, { ...fixture(), mermaidWidths });
    const body = ['<at id=ou_demo></at> ' + image, '![photo](img:0)', '~~~md\n' + image + '\n~~~'].join('\n\n');
    const parts = buildImageCardElements(body, ['img_v3_photo'], undefined, undefined, 'medium', undefined, mermaidWidths);
    expect(parts[0].content).toContain('<at id=ou_demo></at>');
    expect(parts[1].columns[0]).toMatchObject({ width: '360px', elements: [{ content: '![](img_v3_example)' }] });
    expect(parts[2].columns[0].elements[0]).toMatchObject({ img_key: 'img_v3_photo' });
    expect(parts[2].columns[0].elements[0]).not.toHaveProperty('custom_width');
    expect(parts[3].content).toContain(image);
  });

  it('preserves order, deduplicates, and leaves the user quote alone', async () => {
    const io = fixture();
    const other = diagram.replace('A --> B', 'B --> C');
    io.upload.mockResolvedValueOnce('img_v3_first').mockResolvedValueOnce('img_v3_second');
    const original = ['before', diagram, 'middle', other, 'after', diagram].join('\n');
    const body = await renderReplyMermaid(original, io);
    expect(io.render).toHaveBeenCalledTimes(2);
    const images = body.match(/img_v3_\w+/g)!;
    expect(images[0]).not.toBe(images[1]);
    expect(images[0]).toBe(images[2]);
    expect(body.split(/!\[\]\(img_v3_\w+\)/)).toEqual(['before\n', '\nmiddle\n', '\nafter\n', '']);
    const shared = buildContextualReplyCard({ title: 'App', userText: diagram, assistantText: body, assistantLabel: 'Codex' });
    expect(shared.match(/A --> B/g)).toHaveLength(1);
    expect(shared).toContain(images[0]);
    expect(buildCanonicalFinalReplyCard({ markdown: body })).toContain(images[1]);
  });

  it('uses CommonMark boundaries and ignores quoted, nested, open and unsafe fences', async () => {
    const io = fixture();
    const text = ['~~~~markdown\n' + diagram + '\n~~~~', diagram.replace(/^/gm, '> '),
      '- item\n' + diagram.replace(/^/gm, '  '), diagram.replace(/^/gm, '    '), diagram.replace('mermaid', 'js'),
      diagram.replace('A --> B', '%%{init: {}}%%'), diagram.replace('A --> B', 'file:///secret'),
      diagram.replace('A --> B', 'https://example.org'), diagram.slice(0, -3)].join('\n\n');
    expect(await renderReplyMermaid(text, io)).toBe(text);
    const mixed = 'sample\rtext\n' + diagram + '\n~~~\nmore';
    expect(await renderReplyMermaid(mixed, io)).toBe(mixed);
    expect(io.render).not.toHaveBeenCalled();
  });

  it('only replaces successful diagrams and never uploads malformed output', async () => {
    const io = fixture();
    io.render.mockImplementation(async source => source.includes('invalid') ? Buffer.from('not png') : png);
    const invalid = diagram.replace('A --> B', 'invalid');
    expect(await renderReplyMermaid(diagram + '\n' + invalid, io)).toBe('![](img_v3_example)\n' + invalid);
    expect(io.upload).toHaveBeenCalledOnce();
    io.render.mockRejectedValue(new Error('missing renderer'));
    expect(await renderReplyMermaid(invalid, io)).toBe(invalid);
  });

  it('falls back on rejected or stalled uploads and does not cache failure', async () => {
    const io = fixture();
    io.upload.mockRejectedValueOnce(new Error('upload failed')).mockResolvedValueOnce('invalid')
      .mockImplementationOnce(() => new Promise(() => {}));
    expect(await renderReplyMermaid(diagram, io)).toBe(diagram);
    expect(await renderReplyMermaid(diagram, io)).toBe(diagram);
    expect(await renderReplyMermaid(diagram, { ...io, timeoutMs: 100 })).toBe(diagram);
    expect(io.upload.mock.calls[2][1].aborted).toBe(true);
    expect(await renderReplyMermaid(diagram, io)).toContain('img_v3_example');
    expect(io.upload).toHaveBeenCalledTimes(4);
  });

  it('aborts rendering on timeout, and stops before upload on a lost turn', async () => {
    const io = fixture();
    const aborted = vi.fn();
    io.render.mockImplementationOnce(async (_, signal) => new Promise(resolve => {
      signal.addEventListener('abort', () => { aborted(); resolve(png); });
    }));
    expect(await renderReplyMermaid(diagram, { ...io, timeoutMs: 100 })).toBe(diagram);
    expect(aborted).toHaveBeenCalledOnce();
    let owned = true;
    io.render.mockImplementationOnce(async () => { owned = false; return png; });
    expect(await renderReplyMermaid(diagram, { ...io, owns: () => owned })).toBe(diagram);
    expect(io.upload).not.toHaveBeenCalled();
  });

  it('bounds concurrency and bypasses further diagrams when the budget is exhausted', async () => {
    const io = fixture();
    let active = 0, peak = 0;
    let release!: () => void;
    const bothRunning = new Promise<void>(resolve => { release = resolve; });
    io.render.mockImplementation(async () => {
      peak = Math.max(peak, ++active);
      if (active === 2) release();
      await bothRunning;
      active--;
      return png;
    });
    const input = Array.from({ length: 5 }, (_, n) => diagram.replace('A', 'A' + n)).join('\n');
    const body = await renderReplyMermaid(input, io);
    expect(peak).toBe(2);
    expect(body.match(/img_v3_example/g)).toHaveLength(4);
    expect(body).toContain('A4 --> B');
  });

  it('counts distinct diagrams, including earlier duplicates beyond a custom limit', async () => {
    const io = fixture();
    const input = [diagram, diagram.replace('A', 'Other'), diagram].join('\n');
    const body = await renderReplyMermaid(input, { ...io, settings: { replyCardMermaidMaxDiagrams: 1 } });
    expect(body.match(/img_v3_example/g)).toHaveLength(2);
    expect(body).toContain('Other --> B');
    expect(io.upload).toHaveBeenCalledOnce();
    const many = Array.from({ length: 6 }, (_, n) => diagram.replace('A', 'A' + n)).join('\n');
    const extended = await renderReplyMermaid(many, { ...io, settings: { replyCardMermaidMaxDiagrams: 6 } });
    expect(extended.match(/img_v3_example/g)).toHaveLength(6);
  });

  it('applies a deadline in seconds to the whole reply including an upload', async () => {
    const io = fixture();
    let resolve!: () => void;
    const uploading = new Promise<void>(r => { resolve = r; });
    io.upload.mockImplementationOnce(() => { resolve(); return new Promise(() => {}); });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const pending = renderReplyMermaid(diagram, { ...io, settings: { replyCardMermaidTimeoutSeconds: 3 } });
      await uploading;
      await vi.advanceTimersByTimeAsync(2999);
      expect(io.upload.mock.calls[0][1].aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(io.upload.mock.calls[0][1].aborted).toBe(true);
      expect(await pending).toBe(diagram);
    } finally { vi.useRealTimers(); }
  });

  it('does not persist a key when caching is switched off during the upload', async () => {
    const io = fixture();
    const settings = { replyCardMermaidCacheHours: 24 };
    io.upload.mockImplementationOnce(async () => {
      settings.replyCardMermaidCacheHours = 0;
      return 'img_v3_late';
    });
    expect(await renderReplyMermaid(diagram, { ...io, settings })).toContain('img_v3_late');
    expect(await renderReplyMermaid(diagram, io)).toContain('img_v3_example');
    expect(io.upload).toHaveBeenCalledTimes(2);
  });

  it('honors a shorter TTL for existing keys and skips both reads and writes at zero', async () => {
    const io = fixture();
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const start = now();
    const run = (replyCardMermaidCacheHours: number) =>
      renderReplyMermaid(diagram, { ...io, settings: { replyCardMermaidCacheHours } });
    await run(24);
    now.mockReturnValue(start + 3_599_999);
    await run(1);
    expect(io.upload).toHaveBeenCalledOnce();
    io.upload.mockResolvedValueOnce('img_v3_renewed');
    now.mockReturnValue(start + 3_600_000);
    expect(await run(1)).toContain('img_v3_renewed');
    expect(await run(0)).toContain('img_v3_example');
    expect(await run(1)).toContain('img_v3_renewed');
    expect(io.upload).toHaveBeenCalledTimes(3);
    now.mockReturnValue(start + 7_200_000);
    expect(await run(168)).toContain('img_v3_example');
  });

  it('reuses keys only for the same bot during the TTL, without persisting diagram text', async () => {
    const io = fixture();
    await renderReplyMermaid(diagram, io);
    await renderReplyMermaid(diagram, io);
    expect(io.upload).toHaveBeenCalledOnce();
    const dir = join(dataDir, 'mermaid-images');
    for (const file of readdirSync(dir)) expect(readFileSync(join(dir, file), 'utf8')).not.toContain('flowchart');
    await renderReplyMermaid(diagram, { ...io, appId: 'app_b' });
    expect(io.upload).toHaveBeenCalledTimes(2);
    const later = Date.now() + 8 * 86_400_000;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    await renderReplyMermaid(diagram, io);
    expect(io.upload).toHaveBeenCalledTimes(3);
  });
});
