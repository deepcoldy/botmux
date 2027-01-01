import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { addedMemoryLines, matchMemoryRejections, readMemoryRejections, writeMemoryRejections } from '../src/services/bot-memory-rejections.js';

describe('memory rejection list', () => {
  const rejection = { id: 'fictional-rejection', category: 'decision', title: '虚构标题', summary: '虚构摘要',
    body: '默认使用虚构方案 A', createdAt: '2026-01-01T00:00:00Z', sourceSessions: ['fictional-session'] };

  it('persists independently per bot and reads it back', () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-rejection-fictional-'));
    try {
      writeMemoryRejections(dir, 'fictional-bot', [rejection]);
      expect(readMemoryRejections(dir, 'fictional-bot')).toEqual([rejection]);
      expect(readMemoryRejections(dir, 'other-fictional-bot')).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('extracts new lines only, counting repeated lines individually', () => {
    expect(addedMemoryLines('旧行\n好\n好', '旧行\n好\n好\n好\n新行')).toBe('好\n新行');
    expect(addedMemoryLines('原有内容。', '原有内容。新增内容。')).toBe('新增内容。');
  });

  it('retains complete changed sentences and only appended sentences', () => {
    expect(addedMemoryLines('虚构超时改为 15 秒。', '虚构超时改为 30 秒。')).toBe('虚构超时改为 30 秒。');
    expect(addedMemoryLines('原有内容。', '原有内容。新增内容。')).toBe('新增内容。');
    expect(addedMemoryLines('第一句。第二句。', '第一句。第二句。第三句。')).toBe('第三句。');
  });

  it('accepts a single fenced JSON response from the semantic checker', async () => {
    const candidate = { category: 'decision', title: '虚构标题', summary: '', body: '虚构', sources: ['trace:fictional'] };
    const matches = await matchMemoryRejections([candidate], [rejection], {
      analyze: async () => '```json\n{"matches":[{"candidateIndex":0,"rejectionId":"fictional-rejection"}]}\n```',
    }, new AbortController().signal);
    expect(matches.get(0)).toEqual(['fictional-rejection']);
  });

  it('compares the whole list in chunks and exempts owner-written inbox candidates', async () => {
    const rejections = [rejection, { ...rejection, id: 'fictional-second', body: 'x'.repeat(25_000) }];
    const candidates = [
      { category: 'decision', title: '虚构标题', summary: '', body: '选 A 作为默认', sources: ['trace:fictional'] },
      { category: 'topic', title: '虚构便签', summary: '', body: '便签', sources: ['inbox:fictional'], ownerWrittenInboxOnly: true },
    ];
    const analyze = vi.fn(async (_system: string, input: string) => {
      const data = JSON.parse(input) as { candidates: Array<{ index: number }>; rejections: Array<{ id: string }> };
      expect(data.candidates.map(item => item.index)).toEqual([0]);
      return JSON.stringify({ matches: data.rejections.map(item => ({ candidateIndex: 0, rejectionId: item.id })) });
    });
    const matches = await matchMemoryRejections(candidates, rejections, { analyze }, new AbortController().signal);
    expect(analyze).toHaveBeenCalledTimes(2);
    expect(matches.get(0)).toEqual(['fictional-rejection', 'fictional-second']);
    expect(matches.has(1)).toBe(false);
  });

  it('round4 compares an update without unrelated page titles or unchanged summaries', async () => {
    const candidate = { category: 'topic', scope: 'update' as const, title: '虚构整页标题', summary: '', body: '虚构新增句。', sources: ['trace:fictional'] };
    const denied = { ...rejection, scope: 'update' as const, title: '虚构被否定页名', summary: '虚构新增摘要。', body: '虚构新增句。' };
    const analyze = vi.fn(async (_system: string, input: string) => {
      expect(input).not.toContain('虚构整页标题');
      expect(input).not.toContain('虚构被否定页名');
      expect(input).toContain('虚构新增句。');
      return '{"matches":[]}';
    });
    await matchMemoryRejections([candidate], [denied], { analyze }, new AbortController().signal);
    expect(analyze).toHaveBeenCalledTimes(1);
  });

  it('fails closed on malformed or invented model references', async () => {
    const candidate = { category: 'decision', title: '虚构标题', summary: '', body: '虚构', sources: ['trace:fictional'] };
    for (const output of ['invalid', '```json\n{"matches":[]}\n```\n```json\n{"matches":[]}\n```',
      JSON.stringify({ matches: [{ candidateIndex: 1, rejectionId: rejection.id }] })]) {
      await expect(matchMemoryRejections([candidate], [rejection], { analyze: async () => output }, new AbortController().signal))
        .rejects.toThrow('invalid_rejection_check');
    }
  });
});
