import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import type { DingtalkConfig } from '../../src/im/dingtalk/config/config.js';
import type { DingtalkSocket } from '../../src/im/dingtalk/protocol/transport.js';

export const testDingtalkConfig = (): DingtalkConfig => ({
  version: 1, clientId: 'client-test', robotCode: 'robot-test', corpId: 'corp-test',
  allowedUsers: ['alice', 'bob'], admins: ['alice'], groupSessionMode: 'per_user',
  secretEnv: 'DINGTALK_TEST_SECRET',
});
export function dingtalkMessage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    msgId: 'm1', senderStaffId: 'alice', chatbotCorpId: 'corp-test', senderCorpId: 'corp-test',
    conversationId: 'conversation-test', robotCode: 'robot-test', conversationType: '1',
    isInAtList: true, msgtype: 'text', text: { content: 'hello' },
    ...overrides,
  };
}
export function dingtalkTemp() {
  // Test fences may shorten TMPDIR through a user-owned symlink. Production
  // private configuration correctly rejects such ancestors; use the real path.
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'dingtalk-test-')));
  return { directory, file: join(directory, 'state.json'), cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}
export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
export class FakeDingtalkSocket extends EventEmitter {
  readyState = 0;
  sent: string[] = [];
  terminated = false;
  send(text: string) { this.sent.push(text); }
  terminate() { if (!this.terminated) { this.terminated = true; this.readyState = 3; this.emit('close'); } }
  open() { this.readyState = 1; this.emit('open'); }
  frame(frame: unknown) { this.emit('message', Buffer.from(JSON.stringify(frame))); }
  asSocket(): DingtalkSocket { return this as unknown as DingtalkSocket; }
}
export async function flushDingtalk() { for (let i = 0; i < 25; i++) await Promise.resolve(); }
