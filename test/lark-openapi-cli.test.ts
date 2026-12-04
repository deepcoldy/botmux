import './helpers/require-fenced-data-dir.js';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { runLarkOpenApiCommand } from '../src/cli/lark-openapi.js';
import { clearPlatformBinding } from '../src/platform/binding.js';
import { invalidateGlobalConfigCache } from '../src/global-config.js';

let tempDir: string;
let stdout: string[];
let stderr: string[];
let notifyDaemons: ReturnType<typeof vi.fn>;

beforeEach(() => {
  tempDir = mkdtempSync('/tmp/botmux-openapi-cli-');
  vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(tempDir, 'config.json'));
  vi.stubEnv('BOTMUX_FEISHU_OPEN_API_BASE_URL', '');
  vi.stubEnv('BOTMUX_LARK_OPEN_API_BASE_URL', '');
  clearPlatformBinding();
  invalidateGlobalConfigCache();
  stdout = [];
  stderr = [];
  notifyDaemons = vi.fn(async () => ({ notified: 2, failed: 0 }));
});

afterEach(() => {
  clearPlatformBinding();
  invalidateGlobalConfigCache();
  vi.unstubAllEnvs();
  rmSync(tempDir, { recursive: true, force: true });
});

function run(args: string[]): Promise<number> {
  return runLarkOpenApiCommand(args, {
    stdout: line => stdout.push(line),
    stderr: line => stderr.push(line),
    notifyDaemons,
  });
}

describe('botmux lark-openapi', () => {
  it('sets, reads and clears one brand with live daemon notification', async () => {
    expect(await run(['set', 'feishu', 'https://open-api.example.com/'])).toBe(0);
    expect(notifyDaemons).toHaveBeenCalledOnce();
    expect(JSON.parse(readFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE!, 'utf8')).larkOpenApiBaseUrls).toEqual({
      feishu: 'https://open-api.example.com',
    });

    stdout = [];
    expect(await run(['show', 'feishu'])).toBe(0);
    expect(JSON.parse(stdout.join('\n'))).toEqual({
      configured: 'https://open-api.example.com',
      effective: 'https://open-api.example.com',
    });

    stdout = [];
    expect(await run(['clear', 'feishu'])).toBe(0);
    stdout = [];
    expect(await run(['show', 'feishu'])).toBe(0);
    expect(JSON.parse(stdout.join('\n'))).toEqual({ configured: null, effective: 'https://open.feishu.cn' });
  });

  it('rejects invalid input without writing or notifying', async () => {
    expect(await run(['set', 'lark', 'https://user:pass@open-api.example.com'])).toBe(1);
    expect(stderr.join('\n')).toContain('invalid_larkOpenApiBaseUrls_lark');
    expect(existsSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE!)).toBe(false);
    expect(notifyDaemons).not.toHaveBeenCalled();
  });

  it('does not leak a Lark setting into Feishu', async () => {
    expect(await run(['set', 'lark', 'https://open-api.example.com'])).toBe(0);
    stdout = [];
    await run(['show']);
    const view = JSON.parse(stdout.join('\n'));
    expect(view.lark.effective).toBe('https://open-api.example.com');
    expect(view.feishu.effective).toBe('https://open.feishu.cn');
  });

  it('returns usage errors for malformed command lines', async () => {
    expect(await run(['set', 'feishu'])).toBe(2);
    expect(await run(['clear', 'other'])).toBe(2);
    expect(stderr.join('\n')).toContain('botmux lark-openapi');
  });
});
