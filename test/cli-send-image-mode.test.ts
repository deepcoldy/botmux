import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSyncTsScript } from './helpers/ts-runner.js';
import { parseSendInvocation, validateClientSendInvocation } from '../src/cli/send-invocation.js';
import { buildImageCardElements } from '../src/im/lark/md-card.js';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
function run(args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-image-mode-'));
  try {
    return spawnSyncTsScript(cli, args, {
      env: { PATH: process.env.PATH, HOME: dir, SESSION_DATA_DIR: join(dir, 'data'), BOTS_CONFIG: join(dir, 'bots.json') },
      encoding: 'utf8', timeout: 30_000,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('send --image-mode validation', () => {
  it.each([
    ['--image-mode', 'invalid'], ['--image-mode=SMALL'], ['--image-mode'],
    ['--image-mode='], ['--image-mode', 'large'], ['--image-mode=crop_center'], ['--image-mode', '--images', '/tmp/screenshot.png'],
  ])('rejects invalid or missing mode in parser: %j', (...args) => {
    const res = validateClientSendInvocation(parseSendInvocation(args), { cwd: process.cwd(), statFile: () => 'not-file' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.message).toContain('--image-mode');
  });

  it.each(['fit_horizontal', 'medium', 'small', 'tiny'])('accepts valid mode %s in parser', mode => {
    const res = validateClientSendInvocation(
      parseSendInvocation([`--image-mode=${mode}`, '--no-mention', 'caption']),
      { cwd: process.cwd(), statFile: () => 'not-file' },
    );
    expect(res.ok).toBe(true);
  });

  it('rejects invalid mode and accepts valid mode through the real CLI entrypoint', () => {
    const invalid = run(['send', '--image-mode', 'invalid']);
    expect(invalid.status).toBe(2);
    expect(invalid.stderr).toContain('--image-mode 仅支持');

    // Valid mode passes argv parsing and reaches attachment validation without uploading.
    const valid = run(['send', '--image-mode=medium', '--images', '-']);
    expect(valid.status).toBe(1);
    expect(valid.stderr).toContain('不能把 stdin');
  });
});

describe('cmdSend outbound card JSON for --image-mode', () => {
  it.each([
    ['medium', 2], ['small', 3], ['tiny', 4], ['fit_horizontal', 0],
  ] as const)('builds exact column layout for %s (both uploaded and inline markdown)', (mode, columnCount) => {
    for (const upload of [false, true]) {
      const elements = upload
        ? buildImageCardElements('截图', ['img_v3_test_upload'], process.cwd(), 'filesystem', mode)
        : buildImageCardElements('![截图](img_v3_test_upload)', [], process.cwd(), 'filesystem', mode);
      const row = elements.find((e: any) => e.tag === 'column_set');
      if (columnCount) {
        expect(row).toMatchObject({ flex_mode: 'none', horizontal_spacing: '0px' });
        expect(row.columns).toHaveLength(columnCount);
        for (const column of row.columns) expect(column).toMatchObject({ width: 'weighted', weight: 1 });
        for (const column of row.columns.slice(1)) expect(column.elements).toEqual([]);
        expect(row.columns[0].elements).toEqual([{
          tag: 'img',
          img_key: 'img_v3_test_upload',
          alt: { tag: 'plain_text', content: upload ? '' : '截图' },
          scale_type: 'fit_horizontal',
          preview: true,
        }]);
        expect(row.columns[0].elements[0]).not.toHaveProperty('mode');
        expect(row.columns[0].elements[0]).not.toHaveProperty('size');
      } else {
        expect(row).toBeUndefined();
        expect(elements.some((e: any) => e.tag === 'markdown' && e.content.includes('(img_v3_test_upload)'))).toBe(true);
      }
    }
  });

  it.each([
    { mode: 'medium', upload: true, columnCount: 2 },
    { mode: 'fit_horizontal', upload: false, columnCount: 0 },
  ])('delivers $mode (upload=$upload) through the real CLI capture harness', ({ mode, upload, columnCount }) => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-image-card-'));
    try {
      const path = join(dir, 'screenshot.png');
      writeFileSync(path, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=', 'base64'));
      const result = spawnSyncTsScript(fileURLToPath(new URL('./fixtures/send-image-mode-capture.ts', import.meta.url)), [
        'send', '--image-mode', mode, '--no-mention', '--top-level',
        ...(upload ? ['--images', path, '截图'] : ['![截图](img_v3_test_upload)']),
      ], {
        env: {
          PATH: process.env.PATH, HOME: dir, SESSION_DATA_DIR: join(dir, 'data'), BOTS_CONFIG: join(dir, 'bots.json'),
          BOTMUX_LARK_APP_ID: 'cli_test', BOTMUX_LARK_APP_SECRET: 'test',
          BOTMUX_SESSION_ID: 'test-image-mode', BOTMUX_CHAT_ID: 'oc_test', BOTMUX_SESSION_SCOPE: 'chat',
        },
        encoding: 'utf8', timeout: 30_000,
      });
      expect(result.status, String(result.stderr)).toBe(0);
      const captured = String(result.stdout).split('\n').find(line => line.startsWith('CAPTURE_CARD='));
      expect(captured, String(result.stdout)).toBeTruthy();
      const card = JSON.parse(captured!.slice('CAPTURE_CARD='.length));
      expect(card.schema).toBe('2.0');
      const row = card.body.elements.find((e: any) => e.tag === 'column_set');
      if (columnCount) {
        expect(row).toMatchObject({ flex_mode: 'none', horizontal_spacing: '0px' });
        expect(row.columns).toHaveLength(columnCount);
        expect(row.columns[0].elements).toEqual([{
          tag: 'img',
          img_key: 'img_v3_test_upload',
          alt: { tag: 'plain_text', content: '' },
          scale_type: 'fit_horizontal',
          preview: true,
        }]);
      } else {
        expect(row).toBeUndefined();
        expect(card.body.elements.some((e: any) => e.tag === 'markdown' && e.content.includes('(img_v3_test_upload)'))).toBe(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
