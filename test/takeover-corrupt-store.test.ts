import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TakeoverIngress } from '../src/services/takeover-ingress.js';

// P2-1 safety contract: a queue database that exists but is unreadable is an
// UNKNOWN admission state. It must never be interpreted as "no takeover record"
// (which would release a possibly-held message to ordinary handling). The
// fail-closed throw keeps the durable claim retryable/visible; recovery is an
// explicit operator quarantine documented in docs/takeover-shadow-queue.md.
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function makeIngress(root: string) {
  const appRoot = join(root, 'takeover', 'abc');
  return new TakeoverIngress({
    appId: 'cli_corrupt', root: appRoot, configPath: join(root, 'takeover.json'),
    authorize: () => true, committed: () => false,
    send: async () => 'om_receipt', download: async () => {}, observe: () => {},
  });
}

const data = {
  sender: { sender_type: 'user', sender_id: { open_id: 'ou_sender' } },
  message: { message_id: 'om_held', chat_id: 'oc_chat', message_type: 'text', content: '{"text":"hello"}' },
};
const ctx: any = { larkAppId: 'cli_corrupt', chatId: 'oc_chat', messageId: 'om_held', anchor: 'om_root', scope: 'chat' };

describe('takeover unreadable queue store (P2-1)', () => {
  it('throws on a corrupt database even when the gate is disabled, never passing through', () => {
    const root = mkdtempSync(join(tmpdir(), 'takeover-corrupt-'));
    roots.push(root);
    const ingress = makeIngress(root);
    ingress.store.enqueue({
      appId: 'cli_corrupt', sessionKey: JSON.stringify(['chat', 'om_root']), messageId: 'om_held',
      chatId: 'oc_chat', senderId: 'ou_sender', replyInThread: false, receivedAtMs: 1_800_000_000_000,
      rawEventJson: '{}', attachments: [],
    });
    ingress.close();
    writeFileSync(join(root, 'takeover', 'abc', 'queue.sqlite'), 'not a database'.repeat(40));
    writeFileSync(join(root, 'takeover.json'), JSON.stringify({ version: 1, enabled: false }));

    const reopened = makeIngress(root);
    expect(() => reopened.tryHandle(data, ctx)).toThrow();
    reopened.close();
  });

  it('stays a clean pass-through when no database file ever existed (default off)', () => {
    const root = mkdtempSync(join(tmpdir(), 'takeover-absent-'));
    roots.push(root);
    writeFileSync(join(root, 'takeover.json'), JSON.stringify({ version: 1, enabled: false }));
    const ingress = makeIngress(root);
    // Absent DB + disabled gate => undefined means the ordinary entry proceeds.
    expect(ingress.tryHandle(data, ctx)).toBeUndefined();
    ingress.close();
  });
});
