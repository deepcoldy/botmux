import { describe, expect, it } from 'vitest';
import { decodeTerminalClipboard } from '../src/dashboard/web/host-terminal-clipboard.js';

describe('host terminal OSC 52 payloads', () => {
  it('decodes UTF-8 for the clipboard, default selection and select target', () => {
    const text = '中文 🦀\nsecond line';
    const encoded = Buffer.from(text).toString('base64');
    for (const selection of ['', 'c', 's', 'cp']) {
      expect(decodeTerminalClipboard(`${selection};${encoded}`)).toBe(text);
    }
    expect(decodeTerminalClipboard('c;YQ')).toBe('a');
    // Treat a leading BOM as an encoding marker rather than clipboard content.
    expect(decodeTerminalClipboard('c;77u/QQ==')).toBe('A');
  });

  it('ignores queries, empty clears and unsupported selections', () => {
    for (const payload of ['c;?', ';?', 'c;', 'YQ==', 'p;YQ==', '0;YQ==', 'x;YQ==']) {
      expect(decodeTerminalClipboard(payload)).toBeNull();
    }
  });

  it('rejects malformed base64, non-UTF-8 and oversized requests', () => {
    for (const payload of ['c;!!!!', 'c;Y', 'c;YQ===', 'c;YQ==;extra', 'c;/w==', `c;${'A'.repeat(2 * 1024 * 1024)}`]) {
      expect(decodeTerminalClipboard(payload)).toBeNull();
    }
  });
});
