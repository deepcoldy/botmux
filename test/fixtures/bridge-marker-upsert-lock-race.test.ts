import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  dataDir: process.env.BOTMUX_TEST_MARKER_DATA_DIR!,
  barrier: process.env.BOTMUX_TEST_MARKER_BARRIER!,
  gated: false,
}));
vi.mock('../../src/utils/atomic-write.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/utils/atomic-write.js')>();
  return {
    ...actual,
    atomicWriteFileSync: (filePath: string, data: string, options: Parameters<typeof actual.atomicWriteFileSync>[2]) => {
      if (!h.gated) {
        h.gated = true;
        writeFileSync(join(h.barrier, 'upsert-ready'), '1');
        const deadline = Date.now() + 15_000;
        while (!existsSync(join(h.barrier, 'release'))) {
          if (Date.now() > deadline) throw new Error('timed out waiting for rename release');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
        }
      }
      const result = actual.atomicWriteFileSync(filePath, data, options);
      writeFileSync(join(h.barrier, 'rename-finished'), '1');
      return result;
    },
  };
});
import { upsertBridgeReplyMarker } from '../../src/services/bridge-reply-marker.js';

describe.skipIf(process.env.BOTMUX_TEST_MARKER_MODE !== 'upsert')('upsert lock child fixture', () => {
  it('pauses before the atomic rename until the parent releases it', () => {
    upsertBridgeReplyMarker({
      dataDir: h.dataDir, sessionId: 'sid', sentAtMs: 100, messageId: 'om_A', turnId: 'om_A',
      deliveryKind: 'current_session_send', content: 'answer', responseKind: 'final', attachmentsExpected: 1,
      deliveryReceipt: { status: 'delivered', messages: [
        { messageId: 'om_A', kind: 'primary' }, { messageId: 'om_file', kind: 'attachment' },
      ] },
    });
    writeFileSync(join(h.barrier, 'upsert-done'), '1');
    expect(h.gated).toBe(true);
  }, 20_000);
});
