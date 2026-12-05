import { describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { resolve } from 'node:path';

// 行为护栏：直接让浏览器打包器读取真实 dashboard 入口；共享配置若重新
// 静态引入 Node-only logger/logger-sink，会在 node:fs 等内置模块处咬红。
describe('dashboard browser import boundary', () => {
  it('bundles bot-defaults without reaching Node-only logger sinks', async () => {
    const result = await build({
      entryPoints: [resolve('src/dashboard/web/bot-defaults.ts')],
      bundle: true,
      write: false,
      platform: 'browser',
      format: 'esm',
      target: 'es2022',
      logLevel: 'silent',
    });
    expect(result.outputFiles.length).toBeGreaterThan(0);
  }, 30_000);
});
