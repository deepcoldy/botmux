import { chmodSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseDingtalkConfig, readDingtalkSecret } from '../src/im/dingtalk/config/config.js';
import { normalizeDingtalkMessage, safeSessionWebhook, dingtalkCommandText } from '../src/im/dingtalk/protocol/messages.js';
import { dingtalkTextParts, sanitizeDingtalkText } from '../src/im/dingtalk/protocol/outbound.js';
import { dingtalkSocketUrl } from '../src/im/dingtalk/protocol/transport.js';
import { dingtalkTemp, testDingtalkConfig, dingtalkMessage } from './helpers/dingtalk.js';
import { isNativeGatewayReservedEnvKey } from '../src/core/native-gateway-contract.js';

describe('DingTalk protocol boundaries', () => {
  it('requires bound tenant, app, internal user and group mention', () => {
    const config = testDingtalkConfig();
    expect(normalizeDingtalkMessage(dingtalkMessage(), config)?.userId).toBe('alice');
    for (const changed of [
      { chatbotCorpId: 'elsewhere' }, { senderCorpId: 'elsewhere' }, { senderStaffId: '' },
      { robotCode: 'other-app' }, { conversationType: '3' }, { conversationType: '2', isInAtList: false },
    ]) expect(normalizeDingtalkMessage(dingtalkMessage(changed), config)).toBeUndefined();
    const media = normalizeDingtalkMessage(dingtalkMessage({ msgtype: 'image', downloadCode: 'never-render' }), config)!;
    expect(media.msgType).toBe('unsupported');
    expect(JSON.stringify(media)).not.toContain('never-render');
  });
  it('uses exact URL hosts and drops hostile reply credentials without preventing proactive delivery', () => {
    const valid = 'https://oapi.dingtalk.com/robot/sendBySession?session=fake';
    expect(safeSessionWebhook(valid)).toBe(valid);
    for (const url of [
      'http://oapi.dingtalk.com/a', 'https://oapi.dingtalk.com.attacker.invalid/a',
      'https://oapi.dingtalk.com@attacker.invalid/a', 'https://api.dingtalk.com:444/a',
      'https://u:p@api.dingtalk.com/a', 'https://api.dingtalk.com/a#secret',
      'https://127.0.0.1/a',
    ]) expect(safeSessionWebhook(url)).toBeUndefined();
    const message = normalizeDingtalkMessage(dingtalkMessage({ sessionWebhook: 'https://attacker.invalid' }), testDingtalkConfig())!;
    expect(message.target.sessionWebhook).toBeUndefined();
    expect(message.target.robotCode).toBe('robot-test');
    expect(message.target.conversationId).toBe('conversation-test');
  });
  it('cleans only known gateway commands, in both platform mention shapes', () => {
    const handles = (head: string) => ['/stop', '/status'].includes(head);
    for (const text of [' /stop', '@Bot /stop', ' @Bot\u200b /stop']) {
      const message = normalizeDingtalkMessage(dingtalkMessage({ conversationType: '2', text: { content: text } }), testDingtalkConfig())!;
      expect(dingtalkCommandText(message, handles)).toBe('/stop');
    }
    for (const text of ['@Bot /tmp/foo', '@Bot /custom', '@Bot hello']) {
      const message = normalizeDingtalkMessage(dingtalkMessage({ conversationType: '2', text: { content: text } }), testDingtalkConfig())!;
      expect(dingtalkCommandText(message, handles)).toBe(text);
    }
  });
  it('chunks UTF-8 and does not split emoji or disclose loopback terminal URLs', () => {
    expect(dingtalkTextParts('\n \t')).toEqual([]);
    expect(dingtalkTextParts('a'.repeat(3000) + '\n  ')).toEqual(['a'.repeat(3000)]);
    expect(dingtalkTextParts('    indented code\n ')).toEqual(['    indented code']);
    const text = '中文😀'.repeat(1000);
    const parts = dingtalkTextParts(text);
    expect(parts.join('')).toBe(text);
    expect(parts.every(part => Buffer.byteLength(part) <= 3000 && !part.includes('\ufffd'))).toBe(true);
    expect(sanitizeDingtalkText('see http://127.1:456/t and https://[::1]:44/a')).not.toMatch(/127\.1|\[::1\]/);
    expect(sanitizeDingtalkText('https://example.com')).toBe('https://example.com');
  });
  it('drops whitespace-only fragments split off at a chunk boundary', () => {
    // A trailing newline after an exact-budget chunk must not become a blank message.
    const trailingNewline = dingtalkTextParts('a'.repeat(3000) + '\n');
    expect(trailingNewline).toHaveLength(1);
    expect(trailingNewline[0]).toBe('a'.repeat(3000));
    // The author-noted shape: a long trailing whitespace run crossing the boundary.
    const whitespaceTail = dingtalkTextParts('a' + ' '.repeat(3000));
    expect(whitespaceTail).toHaveLength(1);
    expect(whitespaceTail[0].trim()).toBe('a');
    // Positive control: real content after a boundary still produces multiple parts.
    const withTailContent = dingtalkTextParts('a'.repeat(3000) + 'b');
    expect(withTailContent).toHaveLength(2);
    expect(withTailContent[1]).toBe('b');
  });
  it('allows only the trusted WSS endpoint family and encodes one-use tickets', () => {
    expect(new URL(dingtalkSocketUrl('wss://wss-open-connection-cn.dingtalk.com/connect?x=y', 'a&b')).searchParams.get('ticket')).toBe('a&b');
    for (const url of ['ws://wss-open-connection.dingtalk.com/connect',
      'wss://wss-open-connection.dingtalk.com.attacker.invalid/connect',
      'wss://u:p@wss-open-connection.dingtalk.com/connect',
      'wss://wss-open-connection.dingtalk.com:123/connect',
    ]) expect(() => dingtalkSocketUrl(url, 'fake-ticket')).toThrow();
  });
  it('rejects unsafe config and reserves platform env without changing ordinary keys', () => {
    for (const override of [
      { corpId: '' }, { allowedUsers: ['*'] }, { admins: ['stranger'] },
      { secretEnv: 'HOME' }, { clientSecret: 'must-not-live-in-config' },
      { secretFile: '/tmp/secret' },
    ]) expect(() => parseDingtalkConfig({ ...testDingtalkConfig(), ...override })).toThrow();
    expect(isNativeGatewayReservedEnvKey('DINGTALK_CLIENT_SECRET')).toBe(true);
    expect(isNativeGatewayReservedEnvKey('WECOM_SECRET')).toBe(true);
    expect(isNativeGatewayReservedEnvKey('ORDINARY_ENV')).toBe(false);
  });
  it('reads a private credential descriptor, rejects modes and symlinks, never writes config', () => {
    const temp = dingtalkTemp();
    try {
      const file = join(temp.directory, 'secret');
      writeFileSync(file, 'fake-secret\n', { mode: 0o600 });
      const { secretEnv: _, ...rest } = testDingtalkConfig();
      const config = parseDingtalkConfig({ ...rest, secretFile: file });
      expect(readDingtalkSecret(config)).toBe('fake-secret');
      chmodSync(file, 0o644);
      expect(() => readDingtalkSecret(config)).toThrow('credential_unavailable');
      chmodSync(file, 0o600);
      const link = join(temp.directory, 'link'); symlinkSync(file, link);
      expect(() => readDingtalkSecret({ ...config, secretFile: link })).toThrow('credential_unavailable');
      expect(readFileSync(file, 'utf8')).toBe('fake-secret\n');
    } finally { temp.cleanup(); }
  });
});
