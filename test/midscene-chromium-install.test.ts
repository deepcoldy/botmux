import { describe, expect, it, vi } from 'vitest';
import {
  CHROMIUM_CORE_PACKAGES,
  installMidsceneChromium,
} from '../scripts/install-midscene-chromium.mjs';

describe('Midscene Chromium installation', () => {
  it('updates apt and runs every install command through the retry runner', async () => {
    const run = vi.fn(async () => 0);
    await expect(installMidsceneChromium({ run })).resolves.toBe(0);
    expect(run.mock.calls.map(([command, args]) => [command, ...args].join(' '))).toEqual([
      'sudo apt-get update -qq',
      'bun x playwright install chromium',
      'bun x playwright install-deps chromium',
      'sudo apt-get install -y --no-install-recommends fonts-noto-cjk fonts-noto-color-emoji',
    ]);
  });

  it('recovers from the deprecated font failure without fonts-freefont-ttf', async () => {
    const run = vi.fn(async (command: string, args: string[]) =>
      command === 'bun' && args.includes('install-deps') ? 100 : 0);
    await expect(installMidsceneChromium({ run })).resolves.toBe(0);
    const fallback = run.mock.calls.find(([command, args]) =>
      command === 'sudo' && args.includes('libnss3'));
    expect(fallback).toBeDefined();
    expect(fallback![1]).toEqual(expect.arrayContaining(CHROMIUM_CORE_PACKAGES));
    expect(fallback![1]).not.toContain('fonts-freefont-ttf');
  });

  it('stops on a browser download failure and surfaces a failed dependency fallback', async () => {
    const downloadFails = vi.fn(async (command: string, args: string[]) =>
      command === 'bun' && args.includes('install') ? 1 : 0);
    await expect(installMidsceneChromium({ run: downloadFails })).resolves.toBe(1);
    expect(downloadFails).toHaveBeenCalledTimes(2);

    const fallbackFails = vi.fn(async (command: string, args: string[]) => {
      if (command === 'bun' && args.includes('install-deps')) return 100;
      if (command === 'sudo' && args.includes('libnss3')) return 100;
      return 0;
    });
    await expect(installMidsceneChromium({ run: fallbackFails })).resolves.toBe(100);
    expect(fallbackFails.mock.calls.at(-1)?.[1]).not.toContain('fonts-noto-cjk');
  });
});
