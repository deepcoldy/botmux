import './helpers/require-fenced-data-dir.js';
import { describe, expect, it, vi } from 'vitest';
import { savePageVideoArtifact } from './e2e-browser/e2e-video.js';

describe('Feishu video artifacts', () => {
  it('publishes a remote Playwright video without asking for a local path', async () => {
    const calls: string[] = [];
    const video = {
      path: vi.fn(() => { throw new Error('Path is not available when connecting remotely'); }),
      saveAs: vi.fn(async (target: string) => { calls.push(`save:${target}`); }),
      delete: vi.fn(async () => { calls.push('delete'); }),
    };

    await savePageVideoArtifact(video, '/tmp/case.webm');

    expect(video.path).not.toHaveBeenCalled();
    expect(calls).toEqual(['save:/tmp/case.webm', 'delete']);
  });

  it('keeps the source artifact when publication fails', async () => {
    const failure = new Error('disk full');
    const video = {
      saveAs: vi.fn(async () => { throw failure; }),
      delete: vi.fn(async () => {}),
    };

    await expect(savePageVideoArtifact(video, '/tmp/case.webm')).rejects.toBe(failure);
    expect(video.delete).not.toHaveBeenCalled();
  });
});
