import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { OutputDeliveryCoordinator } from '../src/services/output-delivery-coordinator.js';
import { outputSnapshot } from '../src/services/universal-output-handoff.js';
import { outputDeliveryJournal, type OutputDeliveryJournal } from '../src/services/output-delivery-journal.js';

const directories: string[] = [];
const journals = new Set<OutputDeliveryJournal>();

function directory(): string {
  const value = mkdtempSync(join(tmpdir(), 'output-journal-lifecycle-'));
  directories.push(value);
  return value;
}

function journal(dataDir: string, appId = 'cli_lifecycle'): OutputDeliveryJournal {
  const value = outputDeliveryJournal(dataDir, appId);
  journals.add(value);
  return value;
}

afterEach(() => {
  for (const value of journals) {
    try { value.close(); } catch {}
  }
  journals.clear();
  for (const value of directories.splice(0)) rmSync(value, { recursive: true, force: true });
});

describe('output delivery journal cache lifecycle', () => {
  it('reuses an open journal and reopens a closed journal with persisted data', () => {
    const dataDir = directory();
    const original = journal(dataDir);
    const sink = { kind: 'suppressed' as const, reason: 'lifecycle' };
    original.rememberSink('session', 'turn', sink);
    expect(journal(dataDir)).toBe(original);
    original.close();
    const reopened = journal(dataDir);
    expect(reopened).not.toBe(original);
    expect(reopened.sink('session', 'turn')).toEqual(sink);
    expect(() => original.sink('session', 'turn')).toThrow();
    expect(journal(dataDir)).toBe(reopened);
  });

  it('does not invalidate a replacement when an old owner closes again', () => {
    const dataDir = directory();
    const original = journal(dataDir);
    original.close();
    const replacement = journal(dataDir);
    expect(() => original.close()).not.toThrow();
    expect(journal(dataDir)).toBe(replacement);
    expect(replacement.sink('session', 'turn')).toBeUndefined();
    replacement.close();
    const next = journal(dataDir);
    expect(next).not.toBe(replacement);
    expect(next.sink('session', 'turn')).toBeUndefined();
  });

  it('keeps other app and directory caches open when one journal closes', () => {
    const dataDir = directory();
    const otherDir = directory();
    const original = journal(dataDir);
    const otherApp = journal(dataDir, 'cli_other');
    const otherDirectory = journal(otherDir);
    original.close();
    expect(journal(dataDir)).not.toBe(original);
    expect(journal(dataDir, 'cli_other')).toBe(otherApp);
    expect(journal(otherDir)).toBe(otherDirectory);
    expect(otherApp.sink('session', 'turn')).toBeUndefined();
    expect(otherDirectory.sink('session', 'turn')).toBeUndefined();
  });
});

it('resumes native settlement without resending when another holder fails between read and claim', async () => {
  vi.useFakeTimers();
  try {
    const dir = directory();
    const store = journal(dir);
    const record = store.accept(outputSnapshot('cli_lifecycle', {
      type: 'final_output', sessionId: 'session', turnId: 'turn', lastUuid: 'uuid', content: 'answer',
    }), { kind: 'im', chatId: 'oc_chat', chatType: 'group', context: { target: { mode: 'thread', rootMessageId: 'om_root' } } });
    const send = vi.fn();
    const settled = vi.fn();
    const error = vi.fn();
    const owns = vi.fn(() => true).mockImplementationOnce(() => {
      const owner = store.newOwner();
      expect(store.claim(record.id, owner)).toBe(true);
      store.recordOwnerSendFailure(record.id, owner, 'owner_not_authorized');
      store.block(record.id, owner, 'interrupted');
      vi.advanceTimersByTime(65_000);
      return true;
    });
    await new OutputDeliveryCoordinator(store).deliver(record, {
      owns, settled, error, process: async (_, control) => {
        if (!control.record.ownerSendFailure) send();
        return { status: 'suppressed' };
      },
    });
    expect(error).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(settled).toHaveBeenCalledOnce();
    store.close();
    expect(journal(dir).read(record.id)?.ownerSendFailure).toBe('owner_not_authorized');
  } finally { vi.useRealTimers(); }
});
