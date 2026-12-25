import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderReplyMermaid } from '../src/im/lark/reply-mermaid.js';
import { buildCanonicalFinalReplyCard, buildContextualReplyCard } from '../src/im/lark/md-card.js';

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
